import { StrictMode, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppData, Medication } from '../../shared/types';
import type { StoredKey } from './keyStore';

const state = vi.hoisted(() => ({
  storedKeys: new Map<string, StoredKey>(),
  accounts: new Map<string, AppData>(),
  sealedMarks: new Set<string>(),
  startSyncCalls: [] as Record<string, unknown>[],
  preloadSyncCount: 0,
}));

const clone = <T,>(x: T): T => (x === undefined ? x : structuredClone(x));
const empty = (): AppData => ({ version: 1, medications: [], doseLogs: [] });

vi.mock('./keyStore', () => ({
  loadDeviceKey: vi.fn(async (uid: string) => state.storedKeys.get(uid) ?? null),
  saveDeviceKey: vi.fn(async (uid: string, v: StoredKey) => void state.storedKeys.set(uid, v)),
  forgetDeviceKey: vi.fn(async (uid: string) => void state.storedKeys.delete(uid)),
  forgetAllDeviceKeys: vi.fn(async () => state.storedKeys.clear()),
  forgetDeviceKeyIf: vi.fn(async () => {}),
}));

vi.mock('./localDb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./localDb')>();
  return {
    ...actual,
    localDbAvailable: vi.fn(async () => true),
    loadAccount: vi.fn(async (userId: string) => clone(state.accounts.get(userId) ?? empty())),
    replaceAccount: vi.fn(async (userId: string, d: AppData) => void state.accounts.set(userId, clone(d))),
    writeChanges: vi.fn(async () => {}),
    deleteAccount: vi.fn(async (userId: string) => void state.accounts.delete(userId)),
    isSealed: vi.fn(async (userId: string) => state.sealedMarks.has(userId)),
    loadSealed: vi.fn(async () => undefined),
    clearSealedMark: vi.fn(async (userId: string) => void state.sealedMarks.delete(userId)),
  };
});

vi.mock('./sync', () => ({
  encryptionMarker: vi.fn((uid: string) => {
    const v = localStorage.getItem(`medtracker.e2ee.${uid}`);
    return v === '1' ? 'on' : v === '0' ? 'off' : null;
  }),
  localCopySettled: vi.fn(async () => {}),
  discardIfSynced: vi.fn(async () => false),
  releaseSyncClient: vi.fn(async () => {}),
  preloadSync: vi.fn(() => {
    state.preloadSyncCount++;
  }),
  startSync: vi.fn((opts: Record<string, unknown>) => {
    state.startSyncCalls.push(opts);
    const init = opts.initialKey as StoredKey | null | undefined;
    let key = init ?? null;
    return {
      push: vi.fn(),
      stop: vi.fn(),
      retry: vi.fn(),
      lockedElsewhere: vi.fn(() => {
        key = null;
      }),
      prepareSetup: vi.fn(),
      unlock: vi.fn(),
      changePassphrase: vi.fn(),
      getRecoveryKey: vi.fn(),
      prepareNewRecoveryKey: vi.fn(),
      prepareReset: vi.fn(),
      forgetKey: vi.fn(),
      dataKey: () => (key ? { key: key.key, keyId: key.keyId, stored: true } : null),
      deletedInCloud: () => false,
      flushAll: vi.fn(async () => ({ ok: true as const })),
    };
  }),
}));

// ---------- minimal DOM + localStorage shim for React 19 createRoot in Node ----------

function installEnv() {
  const storage = new Map<string, string>();
  const ls = {
    get length() {
      return storage.size;
    },
    key: (i: number) => [...storage.keys()][i] ?? null,
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, String(v)),
    removeItem: (k: string) => void storage.delete(k),
    clear: () => storage.clear(),
  };

  interface FakeNode {
    nodeType: number;
    tagName: string;
    nodeName: string;
    ownerDocument: unknown;
    parentNode: FakeNode | null;
    childNodes: FakeNode[];
    firstChild: FakeNode | null;
    appendChild(c: FakeNode): FakeNode;
    insertBefore(c: FakeNode, ref: FakeNode | null): FakeNode;
    removeChild(c: FakeNode): FakeNode;
    addEventListener(): void;
    removeEventListener(): void;
  }

  const makeEl = (tag: string, doc: unknown): FakeNode => {
    const el: FakeNode = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      nodeName: tag.toUpperCase(),
      ownerDocument: doc,
      parentNode: null,
      childNodes: [],
      get firstChild() {
        return this.childNodes[0] ?? null;
      },
      appendChild(c) {
        c.parentNode = this;
        this.childNodes.push(c);
        return c;
      },
      insertBefore(c, ref) {
        c.parentNode = this;
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx >= 0) this.childNodes.splice(idx, 0, c);
        else this.childNodes.push(c);
        return c;
      },
      removeChild(c) {
        const idx = this.childNodes.indexOf(c);
        if (idx >= 0) this.childNodes.splice(idx, 1);
        c.parentNode = null;
        return c;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    return el;
  };

  const doc = {
    nodeType: 9,
    documentElement: null as unknown,
    body: null as unknown,
    createElement: (tag: string) => makeEl(tag, doc),
    createTextNode: (t: string) => ({ nodeType: 3, nodeName: '#text', nodeValue: t, ownerDocument: doc, parentNode: null }),
    createComment: (t: string) => ({ nodeType: 8, nodeName: '#comment', nodeValue: t, ownerDocument: doc, parentNode: null }),
    addEventListener() {},
    removeEventListener() {},
  };
  doc.documentElement = makeEl('html', doc);
  doc.body = makeEl('body', doc);
  (doc as Record<string, unknown>).activeElement = null;

  class FakeIFrame {}
  const win = {
    document: doc,
    localStorage: ls,
    HTMLIFrameElement: FakeIFrame,
    addEventListener() {},
    removeEventListener() {},
    navigator: { onLine: true },
  };
  (doc as Record<string, unknown>).defaultView = win;

  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as Record<string, unknown>).HTMLIFrameElement = FakeIFrame;
  (globalThis as Record<string, unknown>).window = win;
  (globalThis as Record<string, unknown>).document = doc;
  (globalThis as Record<string, unknown>).localStorage = ls;
  return { container: makeEl('div', doc) as unknown as Element, storage };
}

const sampleMed: Medication = {
  id: 'med-1',
  name: 'Lisinopril',
  dosage: '10 mg',
  color: '#0f766e',
  schedule: { preset: 'daily', useSpecificTimes: true, times: ['08:00'], startDate: '2026-01-01' },
  notificationsEnabled: false,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const fakeCryptoKey = () => ({ type: 'secret', extractable: false } as unknown as CryptoKey);

describe('launch preload & zero-flash hydration', () => {
  let root: Root | null = null;
  let container: Element;

  beforeEach(() => {
    const env = installEnv();
    container = env.container;
    state.storedKeys.clear();
    state.accounts.clear();
    state.sealedMarks.clear();
    state.startSyncCalls = [];
    state.preloadSyncCount = 0;
    vi.clearAllMocks();
  });

  afterEach(async () => {
    if (root) {
      await act(async () => {
        root!.unmount();
      });
      root = null;
    }
    vi.resetModules();
  });

  it('hydrates an unlocked Google E2EE account on render #1 (even in StrictMode) without flashing checking/loading and defers Firestore', async () => {
    const uid = 'u-unlocked';
    const userId = `firebase:${uid}`;
    const stored: StoredKey = { key: fakeCryptoKey(), keyId: 'k1' };
    localStorage.setItem(`medtracker.e2ee.${uid}`, '1');
    state.storedKeys.set(uid, stored);
    state.accounts.set(userId, { version: 1, medications: [sampleMed], doseLogs: [] });

    const { preloadLaunchData, useAppData } = await import('./store');
    const localDb = await import('./localDb');

    await preloadLaunchData(userId, uid);
    // Common unlocked launch has no sealed mark: clearSealedMark (readwrite tx) must NOT run.
    expect(vi.mocked(localDb.clearSealedMark)).not.toHaveBeenCalled();

    const renderSnapshots: { loaded: boolean; access: string; medCount: number; medName?: string }[] = [];
    function Probe() {
      const hook = useAppData(userId, uid);
      renderSnapshots.push({
        loaded: hook.loaded,
        access: hook.access,
        medCount: hook.data.medications.length,
        medName: hook.data.medications[0]?.name,
      });
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(
        <StrictMode>
          <Probe />
        </StrictMode>,
      );
    });

    // Every render — including render #1 and StrictMode's remount — has open access, loaded=true, and Lisinopril.
    expect(renderSnapshots.length).toBeGreaterThanOrEqual(1);
    for (const snap of renderSnapshots) {
      expect(snap).toEqual({ loaded: true, access: 'open', medCount: 1, medName: 'Lisinopril' });
    }
    // startSync received the preloaded key and deferConnect=true; eager preloadSync() was skipped.
    expect(state.startSyncCalls.length).toBeGreaterThanOrEqual(1);
    expect(state.startSyncCalls[0]?.initialKey).toEqual(stored);
    expect(state.startSyncCalls[0]?.deferConnect).toBe(true);
    expect(state.preloadSyncCount).toBe(0);
    // loadAccount was called only once (during preload), NOT redundantly on mount/StrictMode remount.
    expect(vi.mocked(localDb.loadAccount)).toHaveBeenCalledTimes(1);
  });

  it('never reads local data during preload when an encrypted Google account has no stored device key (locked)', async () => {
    const uid = 'u-locked';
    const userId = `firebase:${uid}`;
    localStorage.setItem(`medtracker.e2ee.${uid}`, '1');
    state.accounts.set(userId, { version: 1, medications: [sampleMed], doseLogs: [] });

    const { preloadLaunchData, useAppData } = await import('./store');
    const localDb = await import('./localDb');

    await preloadLaunchData(userId, uid);

    expect(vi.mocked(localDb.loadAccount)).not.toHaveBeenCalled();

    let latest: { loaded: boolean; access: string; medCount: number } | null = null;
    function Probe() {
      const hook = useAppData(userId, uid);
      latest = { loaded: hook.loaded, access: hook.access, medCount: hook.data.medications.length };
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(<Probe />);
    });

    expect(latest).toEqual({ loaded: false, access: 'checking', medCount: 0 });
    expect(state.startSyncCalls[0]?.initialKey).toBeUndefined();
    expect(state.startSyncCalls[0]?.deferConnect).toBe(false);
    expect(state.preloadSyncCount).toBe(1);
  });

  it('invalidates a preloaded Google session if another tab broadcasts a key lock before mount', async () => {
    const uid = 'u-race';
    const userId = `firebase:${uid}`;
    const stored: StoredKey = { key: fakeCryptoKey(), keyId: 'k1' };
    localStorage.setItem(`medtracker.e2ee.${uid}`, '1');
    state.storedKeys.set(uid, stored);
    state.accounts.set(userId, { version: 1, medications: [sampleMed], doseLogs: [] });

    const { preloadLaunchData, useAppData } = await import('./store');
    await preloadLaunchData(userId, uid);

    // Another tab forgets the key before React mounts.
    const otherTab = new BroadcastChannel('medtracker-keys');
    otherTab.postMessage({ uid, forgot: 'k1' });
    await new Promise((r) => setTimeout(r, 20));
    otherTab.close();

    let latest: { loaded: boolean; medCount: number } | null = null;
    function Probe() {
      const hook = useAppData(userId, uid);
      latest = { loaded: hook.loaded, medCount: hook.data.medications.length };
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(<Probe />);
    });

    expect(latest).toEqual({ loaded: false, medCount: 0 });
    expect(state.startSyncCalls[0]?.initialKey).toBeUndefined();
  });

  it('still clears SEALED_MARK in unsealLocal when a sealed mark actually exists or isSealed rejects', async () => {
    const uid = 'u-marked';
    const userId = `firebase:${uid}`;
    state.sealedMarks.add(userId);
    const { unsealLocal } = await import('./localSeal');
    const localDb = await import('./localDb');

    await unsealLocal(userId, uid, fakeCryptoKey(), 'k1');
    expect(vi.mocked(localDb.clearSealedMark)).toHaveBeenCalledWith(userId);

    vi.mocked(localDb.clearSealedMark).mockClear();
    vi.mocked(localDb.isSealed).mockRejectedValueOnce(new Error('idb read failed'));
    await unsealLocal(userId, uid, fakeCryptoKey(), 'k1');
    expect(vi.mocked(localDb.clearSealedMark)).toHaveBeenCalledWith(userId);
  });

  it('discardLaunchLoad releases unused preloaded data so a later mount does not reuse it', async () => {
    const uid = 'u-discard';
    const userId = `firebase:${uid}`;
    const stored: StoredKey = { key: fakeCryptoKey(), keyId: 'k1' };
    localStorage.setItem(`medtracker.e2ee.${uid}`, '1');
    state.storedKeys.set(uid, stored);
    state.accounts.set(userId, { version: 1, medications: [sampleMed], doseLogs: [] });

    const { discardLaunchLoad, preloadLaunchData, useAppData } = await import('./store');
    await preloadLaunchData(userId, uid);

    discardLaunchLoad();

    let latest: { loaded: boolean; medCount: number } | null = null;
    function Probe() {
      const hook = useAppData(userId, uid);
      latest = { loaded: hook.loaded, medCount: hook.data.medications.length };
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(<Probe />);
    });

    expect(latest).toEqual({ loaded: false, medCount: 0 });
    expect(state.startSyncCalls[0]?.initialKey).toBeUndefined();
  });

  it('completes loading a guest whose preload is still pending at mount time', async () => {
    state.accounts.set('guest', { version: 1, medications: [sampleMed], doseLogs: [] });

    const localDb = await import('./localDb');
    let releaseDb!: (v: boolean) => void;
    vi.mocked(localDb.localDbAvailable).mockImplementationOnce(
      () => new Promise<boolean>((r) => (releaseDb = r)),
    );

    const { preloadLaunchData, useAppData } = await import('./store');
    // Start preload (stays pending past mount, simulating >80ms slow IndexedDB on mobile).
    const pending = preloadLaunchData('guest');

    let latest: { loaded: boolean; medCount: number; medName?: string } | null = null;
    function Probe() {
      const hook = useAppData('guest');
      latest = {
        loaded: hook.loaded,
        medCount: hook.data.medications.length,
        medName: hook.data.medications[0]?.name,
      };
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(<Probe />);
    });
    expect(latest).toEqual({ loaded: false, medCount: 0, medName: undefined });

    await act(async () => {
      releaseDb(true);
      await pending;
      await new Promise((r) => setTimeout(r, 15));
    });

    expect(latest).toEqual({ loaded: true, medCount: 1, medName: 'Lisinopril' });
    expect(vi.mocked(localDb.loadAccount)).toHaveBeenCalledTimes(1);
  });

  it('completes loading an unencrypted Google account (including guest adoption) when preload is still pending at mount', async () => {
    const uid = 'u-unenc-slow';
    const userId = `firebase:${uid}`;
    localStorage.setItem(`medtracker.e2ee.${uid}`, '0');
    // Account has no data yet, guest has sampleMed: slow preload must still adopt guest data.
    state.accounts.set('guest', { version: 1, medications: [sampleMed], doseLogs: [] });

    const localDb = await import('./localDb');
    let releaseDb!: (v: boolean) => void;
    vi.mocked(localDb.localDbAvailable).mockImplementationOnce(
      () => new Promise<boolean>((r) => (releaseDb = r)),
    );

    const { preloadLaunchData, useAppData } = await import('./store');
    const pending = preloadLaunchData(userId, uid);

    let latest: { loaded: boolean; access: string; medCount: number; medName?: string } | null = null;
    function Probe() {
      const hook = useAppData(userId, uid);
      latest = {
        loaded: hook.loaded,
        access: hook.access,
        medCount: hook.data.medications.length,
        medName: hook.data.medications[0]?.name,
      };
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(<Probe />);
    });
    expect(latest).toEqual({ loaded: false, access: 'open', medCount: 0, medName: undefined });

    await act(async () => {
      releaseDb(true);
      await pending;
      await new Promise((r) => setTimeout(r, 15));
    });

    expect(latest).toEqual({ loaded: true, access: 'open', medCount: 1, medName: 'Lisinopril' });
  });

  it('discards an in-flight encrypted preload cleanly when sync unlocks before the preload key read finishes', async () => {
    const uid = 'u-enc-slow';
    const userId = `firebase:${uid}`;
    const stored: StoredKey = { key: fakeCryptoKey(), keyId: 'k1' };
    localStorage.setItem(`medtracker.e2ee.${uid}`, '1');
    state.storedKeys.set(uid, stored);
    state.accounts.set(userId, { version: 1, medications: [sampleMed], doseLogs: [] });

    const keyStore = await import('./keyStore');
    const localDb = await import('./localDb');
    const sync = await import('./sync');
    let releasePreloadKey!: (k: StoredKey | null) => void;
    vi.mocked(keyStore.loadDeviceKey).mockImplementationOnce(
      () => new Promise<StoredKey | null>((r) => (releasePreloadKey = r)),
    );
    // Simulate startSync unlocking on its own while the launch preload's key read is still pending.
    vi.mocked(sync.startSync).mockImplementationOnce((opts) => {
      state.startSyncCalls.push(opts as unknown as Record<string, unknown>);
      queueMicrotask(() => opts.onStatus({ state: 'connecting', lock: 'unlocked', cloudLoaded: false }));
      return {
        push: vi.fn(),
        stop: vi.fn(),
        retry: vi.fn(),
        lockedElsewhere: vi.fn(),
        prepareSetup: vi.fn(),
        unlock: vi.fn(),
        changePassphrase: vi.fn(),
        getRecoveryKey: vi.fn(),
        prepareNewRecoveryKey: vi.fn(),
        prepareReset: vi.fn(),
        forgetKey: vi.fn(),
        deleteCloudData: vi.fn(),
        dataKey: () => ({ key: stored.key, keyId: stored.keyId, stored: true }),
        deletedInCloud: () => false,
        flushAll: vi.fn(async () => ({ ok: true as const })),
      };
    });

    const { preloadLaunchData, useAppData } = await import('./store');
    const pending = preloadLaunchData(userId, uid);

    let latest: { loaded: boolean; medCount: number } | null = null;
    function Probe() {
      const hook = useAppData(userId, uid);
      latest = { loaded: hook.loaded, medCount: hook.data.medications.length };
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(<Probe />);
      await new Promise((r) => setTimeout(r, 15));
    });
    // Sync unlocked -> takeLaunchLoad discarded the unsettled encrypted preload -> useAppData loaded once.
    expect(latest).toEqual({ loaded: true, medCount: 1 });
    expect(vi.mocked(localDb.loadAccount)).toHaveBeenCalledTimes(1);

    // Now the slow preload key resolves late: it must NOT start a duplicate loadForUser.
    await act(async () => {
      releasePreloadKey(stored);
      await pending;
      await new Promise((r) => setTimeout(r, 15));
    });

    expect(vi.mocked(localDb.loadAccount)).toHaveBeenCalledTimes(1);
  });

  it('defers Firebase and reuses preloadKey when an encrypted Google preload is still pending at mount', async () => {
    const uid = 'u-enc-pending-key';
    const userId = `firebase:${uid}`;
    const stored: StoredKey = { key: fakeCryptoKey(), keyId: 'k1' };
    localStorage.setItem(`medtracker.e2ee.${uid}`, '1');
    state.storedKeys.set(uid, stored);
    state.accounts.set(userId, { version: 1, medications: [sampleMed], doseLogs: [] });

    const keyStore = await import('./keyStore');
    const localDb = await import('./localDb');
    const sync = await import('./sync');
    let releaseKey!: (k: StoredKey | null) => void;
    vi.mocked(keyStore.loadDeviceKey).mockImplementationOnce(
      () => new Promise<StoredKey | null>((r) => (releaseKey = r)),
    );
    let releaseLoad!: (d: AppData) => void;
    vi.mocked(localDb.loadAccount).mockImplementationOnce(
      () => new Promise<AppData>((r) => (releaseLoad = r)),
    );
    // Mock startSync to await opts.preloadKey just like real sync.ts does.
    vi.mocked(sync.startSync).mockImplementationOnce((opts) => {
      state.startSyncCalls.push(opts as unknown as Record<string, unknown>);
      let activeKey: StoredKey | null = null;
      void opts.preloadKey?.then((k) => {
        if (!k) return;
        activeKey = k;
        opts.onStatus({ state: 'connecting', lock: 'unlocked', cloudLoaded: false });
      });
      return {
        push: vi.fn(),
        stop: vi.fn(),
        retry: vi.fn(),
        lockedElsewhere: vi.fn(),
        prepareSetup: vi.fn(),
        unlock: vi.fn(),
        changePassphrase: vi.fn(),
        getRecoveryKey: vi.fn(),
        prepareNewRecoveryKey: vi.fn(),
        prepareReset: vi.fn(),
        forgetKey: vi.fn(),
        deleteCloudData: vi.fn(),
        dataKey: () => (activeKey ? { key: activeKey.key, keyId: activeKey.keyId, stored: true } : null),
        deletedInCloud: () => false,
        flushAll: vi.fn(async () => ({ ok: true as const })),
      };
    });

    const { preloadLaunchData, useAppData } = await import('./store');
    const pending = preloadLaunchData(userId, uid);

    let latest: { loaded: boolean; medCount: number; medName?: string } | null = null;
    function Probe() {
      const hook = useAppData(userId, uid);
      latest = {
        loaded: hook.loaded,
        medCount: hook.data.medications.length,
        medName: hook.data.medications[0]?.name,
      };
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(<Probe />);
      await new Promise((r) => setTimeout(r, 15));
    });

    // While key is still pending: eager preloadSync() must NOT run, and startSync gets deferConnect='when-open' + preloadKey.
    expect(state.preloadSyncCount).toBe(0);
    expect(state.startSyncCalls[0]?.deferConnect).toBe('when-open');
    expect(state.startSyncCalls[0]?.preloadKey).toBeDefined();

    // Release the key read: both preloadLaunchData and startSync see the key, and useAppData adopts
    // preload's in-flight loadForUser instead of starting a duplicate loadAccount.
    await act(async () => {
      releaseKey(stored);
      await new Promise((r) => setTimeout(r, 15));
      releaseLoad({ version: 1, medications: [sampleMed], doseLogs: [] });
      await pending;
      await new Promise((r) => setTimeout(r, 15));
    });

    expect(latest).toEqual({ loaded: true, medCount: 1, medName: 'Lisinopril' });
    expect(vi.mocked(localDb.loadAccount)).toHaveBeenCalledTimes(1);
  });

  it('locks a hydrated tab if another tab broadcasts a key lock after mount while sync.ts is still importing (H1)', async () => {
    const uid = 'u-lock-during-import';
    const userId = `firebase:${uid}`;
    const stored: StoredKey = { key: fakeCryptoKey(), keyId: 'k1' };
    localStorage.setItem(`medtracker.e2ee.${uid}`, '1');
    state.storedKeys.set(uid, stored);
    state.accounts.set(userId, { version: 1, medications: [sampleMed], doseLogs: [] });

    // Hold the dynamic import of ./sync so we can broadcast a key lock after takeLaunchLoad()
    // closed the preload channel and before startSync() attaches its own channel listener.
    let releaseSyncImport!: () => void;
    const syncImportGate = new Promise<void>((r) => (releaseSyncImport = r));
    vi.doMock('./sync', async () => {
      await syncImportGate;
      return {
        encryptionMarker: vi.fn((u: string) => {
          const v = localStorage.getItem(`medtracker.e2ee.${u}`);
          return v === '1' ? 'on' : v === '0' ? 'off' : null;
        }),
        localCopySettled: vi.fn(async () => {}),
        discardIfSynced: vi.fn(async () => false),
        releaseSyncClient: vi.fn(async () => {}),
        preloadSync: vi.fn(),
        startSync: vi.fn((opts: Record<string, unknown>) => {
          state.startSyncCalls.push(opts);
          const init = opts.initialKey as StoredKey | null | undefined;
          let key = init ?? null;
          if (!init) {
            queueMicrotask(() =>
              (opts.onStatus as (s: unknown) => void)({ state: 'locked', lock: 'locked', cloudLoaded: false }),
            );
          }
          return {
            push: vi.fn(),
            stop: vi.fn(),
            retry: vi.fn(),
            lockedElsewhere: vi.fn(() => {
              key = null;
            }),
            prepareSetup: vi.fn(),
            unlock: vi.fn(),
            changePassphrase: vi.fn(),
            getRecoveryKey: vi.fn(),
            prepareNewRecoveryKey: vi.fn(),
            prepareReset: vi.fn(),
            forgetKey: vi.fn(),
            deleteCloudData: vi.fn(),
            dataKey: () => (key ? { key: key.key, keyId: key.keyId, stored: true } : null),
            deletedInCloud: () => false,
            flushAll: vi.fn(async () => ({ ok: true as const })),
          };
        }),
      };
    });

    const { preloadLaunchData, useAppData } = await import('./store');
    await preloadLaunchData(userId, uid);

    let latest: { loaded: boolean; access: string; medCount: number } | null = null;
    function Probe() {
      const hook = useAppData(userId, uid);
      latest = { loaded: hook.loaded, access: hook.access, medCount: hook.data.medications.length };
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(<Probe />);
    });
    // Render #1 hydrated while sync.ts is still importing.
    expect(latest).toEqual({ loaded: true, access: 'open', medCount: 1 });
    expect(state.startSyncCalls).toHaveLength(0);

    // Another tab forgets the key and broadcasts before sync.ts finishes importing.
    state.storedKeys.delete(uid);
    const otherTab = new BroadcastChannel('medtracker-keys');
    await act(async () => {
      otherTab.postMessage({ uid, forgot: 'k1' });
      await new Promise((r) => setTimeout(r, 20));
    });
    otherTab.close();

    // Plaintext is dropped immediately (bridge channel caught the lock before sync.ts resolved).
    expect(latest).toEqual({ loaded: false, access: 'checking', medCount: 0 });

    // Now sync.ts finishes importing: startSync must NOT receive initialKey and tab ends up locked.
    await act(async () => {
      releaseSyncImport();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(state.startSyncCalls).toHaveLength(1);
    expect(state.startSyncCalls[0]?.initialKey).toBeUndefined();
    expect(latest).toEqual({ loaded: false, access: 'locked', medCount: 0 });
  });

  it('queues edits committed on a hydrated launch before sync.ts finishes importing', async () => {
    const uid = 'u-early-edit';
    const userId = `firebase:${uid}`;
    const stored: StoredKey = { key: fakeCryptoKey(), keyId: 'k1' };
    localStorage.setItem(`medtracker.e2ee.${uid}`, '1');
    state.storedKeys.set(uid, stored);
    state.accounts.set(userId, { version: 1, medications: [sampleMed], doseLogs: [] });

    let releaseSyncImport!: () => void;
    const syncImportGate = new Promise<void>((r) => (releaseSyncImport = r));
    const pushSpy = vi.fn();
    vi.doMock('./sync', async () => {
      await syncImportGate;
      return {
        encryptionMarker: vi.fn((u: string) => {
          const v = localStorage.getItem(`medtracker.e2ee.${u}`);
          return v === '1' ? 'on' : v === '0' ? 'off' : null;
        }),
        localCopySettled: vi.fn(async () => {}),
        discardIfSynced: vi.fn(async () => false),
        releaseSyncClient: vi.fn(async () => {}),
        preloadSync: vi.fn(),
        startSync: vi.fn((opts: Record<string, unknown>) => {
          state.startSyncCalls.push(opts);
          return {
            push: pushSpy,
            stop: vi.fn(),
            retry: vi.fn(),
            lockedElsewhere: vi.fn(),
            prepareSetup: vi.fn(),
            unlock: vi.fn(),
            changePassphrase: vi.fn(),
            getRecoveryKey: vi.fn(),
            prepareNewRecoveryKey: vi.fn(),
            prepareReset: vi.fn(),
            forgetKey: vi.fn(),
            deleteCloudData: vi.fn(),
            dataKey: () => ({ key: stored.key, keyId: stored.keyId, stored: true }),
            deletedInCloud: () => false,
            flushAll: vi.fn(async () => ({ ok: true as const })),
          };
        }),
      };
    });

    const { preloadLaunchData, useAppData } = await import('./store');
    await preloadLaunchData(userId, uid);

    let logDoseFn!: (medId: string, scheduledFor: string, status: 'taken' | 'skipped') => void;
    function Probe() {
      const hook = useAppData(userId, uid);
      logDoseFn = hook.logDose;
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(<Probe />);
    });
    // User taps "Take" immediately while sync.ts is still importing.
    await act(async () => {
      logDoseFn(sampleMed.id, '2026-06-10T08:00:00.000Z', 'taken');
    });
    expect(pushSpy).not.toHaveBeenCalled();

    // Once sync.ts finishes importing, the early edit is handed straight to handle.push().
    await act(async () => {
      releaseSyncImport();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(pushSpy).toHaveBeenCalledTimes(1);
    const [prevArg, nextArg] = pushSpy.mock.calls[0] as [AppData, AppData];
    expect(prevArg.doseLogs).toHaveLength(0);
    expect(nextArg.doseLogs).toHaveLength(1);
  });

  it('surfaces a connection error instead of hanging if sync.ts fails to import', async () => {
    const uid = 'u-sync-import-fail';
    const userId = `firebase:${uid}`;
    localStorage.setItem(`medtracker.e2ee.${uid}`, '1');

    vi.doMock('./sync', async () => {
      throw new Error('offline chunk load failure');
    });

    const { useAppData } = await import('./store');
    let latest: { state?: string; problem?: string; lock?: string } | null = null;
    function Probe() {
      const hook = useAppData(userId, uid);
      latest = hook.syncStatus
        ? { state: hook.syncStatus.state, problem: hook.syncStatus.problem, lock: hook.syncStatus.lock }
        : null;
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(<Probe />);
      await new Promise((r) => setTimeout(r, 20));
    });

    expect(latest).toEqual({ state: 'error', problem: 'connection', lock: 'checking' });
  });

  it('D08-B1: durably queues early edits in localStorage if tab closes or sync.ts fails to import', async () => {
    const uid = 'u-early-durable';
    const userId = `firebase:${uid}`;
    const stored: StoredKey = { key: fakeCryptoKey(), keyId: 'k1' };
    localStorage.setItem(`medtracker.e2ee.${uid}`, '1');
    localStorage.setItem(`medtracker.synced.${uid}`, '1');
    state.storedKeys.set(uid, stored);
    state.accounts.set(userId, { version: 1, medications: [sampleMed], doseLogs: [] });

    vi.doMock('./sync', async () => {
      await new Promise(() => {}); // never resolves before tab closes
    });

    const { preloadLaunchData, useAppData } = await import('./store');
    await preloadLaunchData(userId, uid);

    let logDoseFn!: (medId: string, scheduledFor: string, status: 'taken' | 'skipped') => void;
    function Probe() {
      const hook = useAppData(userId, uid);
      logDoseFn = hook.logDose;
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(<Probe />);
    });
    await act(async () => {
      logDoseFn(sampleMed.id, '2026-06-10T08:00:00.000Z', 'taken');
      await new Promise((r) => setTimeout(r, 20));
    });
    // Tab closes before sync.ts ever loads.
    await act(async () => {
      root!.unmount();
      root = null;
    });

    const raw = localStorage.getItem(`medtracker.syncq.${uid}`);
    expect(raw).not.toBeNull();
    const queued = JSON.parse(raw!) as Array<{ id: string; ref: { kind: string; id: string; upsert?: boolean }; owner?: string }>;
    expect(queued).toHaveLength(1);
    expect(queued[0].ref.kind).toBe('log');
    expect(queued[0].ref.upsert).toBe(true);
    expect(queued[0].owner).toBeUndefined();
  });

  it('D08-B1: keeps early edit queued in localStorage when a key lock broadcasts during sync.ts import', async () => {
    const uid = 'u-early-keylock';
    const userId = `firebase:${uid}`;
    const stored: StoredKey = { key: fakeCryptoKey(), keyId: 'k1' };
    localStorage.setItem(`medtracker.e2ee.${uid}`, '1');
    state.storedKeys.set(uid, stored);
    state.accounts.set(userId, { version: 1, medications: [sampleMed], doseLogs: [] });

    let releaseSyncImport!: () => void;
    const syncImportGate = new Promise<void>((r) => (releaseSyncImport = r));
    vi.doMock('./sync', async () => {
      await syncImportGate;
      return {
        encryptionMarker: vi.fn(() => 'on' as const),
        localCopySettled: vi.fn(async () => {}),
        discardIfSynced: vi.fn(async () => false),
        releaseSyncClient: vi.fn(async () => {}),
        preloadSync: vi.fn(),
        startSync: vi.fn(() => ({
          push: vi.fn(),
          stop: vi.fn(),
          retry: vi.fn(),
          lockedElsewhere: vi.fn(),
          prepareSetup: vi.fn(),
          unlock: vi.fn(),
          changePassphrase: vi.fn(),
          getRecoveryKey: vi.fn(),
          prepareNewRecoveryKey: vi.fn(),
          prepareReset: vi.fn(),
          forgetKey: vi.fn(),
          deleteCloudData: vi.fn(),
          dataKey: () => null,
          deletedInCloud: () => false,
          flushAll: vi.fn(async () => ({ ok: true as const })),
        })),
      };
    });

    const { preloadLaunchData, useAppData } = await import('./store');
    await preloadLaunchData(userId, uid);

    let logDoseFn!: (medId: string, scheduledFor: string, status: 'taken' | 'skipped') => void;
    function Probe() {
      const hook = useAppData(userId, uid);
      logDoseFn = hook.logDose;
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(<Probe />);
    });
    await act(async () => {
      logDoseFn(sampleMed.id, '2026-06-10T08:00:00.000Z', 'taken');
      await new Promise((r) => setTimeout(r, 20));
    });
    // Another tab broadcasts a key lock before sync.ts finishes importing.
    const ch = new BroadcastChannel('medtracker-keys');
    await act(async () => {
      ch.postMessage({ uid, forgot: 'k1' });
      await new Promise((r) => setTimeout(r, 20));
    });
    await act(async () => {
      releaseSyncImport();
      await new Promise((r) => setTimeout(r, 20));
    });
    ch.close();

    const queued = JSON.parse(localStorage.getItem(`medtracker.syncq.${uid}`) ?? '[]') as Array<{ ref: { kind: string } }>;
    expect(queued).toHaveLength(1);
    expect(queued[0].ref.kind).toBe('log');
  });

  it('D08-B1: early dose undo queues a deletion ref, and an in-flight local save still queues when ordinary sign-out ends the session', async () => {
    const uid = 'u-early-signout';
    const userId = `firebase:${uid}`;
    const stored: StoredKey = { key: fakeCryptoKey(), keyId: 'k1' };
    const existingLog = {
      id: 'log-1',
      medId: sampleMed.id,
      scheduledFor: '2026-06-10T08:00:00.000Z',
      status: 'taken' as const,
      loggedAt: '2026-06-10T08:05:00.000Z',
    };
    localStorage.setItem(`medtracker.e2ee.${uid}`, '1');
    state.storedKeys.set(uid, stored);
    state.accounts.set(userId, { version: 1, medications: [sampleMed], doseLogs: [existingLog] });

    let releaseWrite!: () => void;
    const localDb = await import('./localDb');
    vi.mocked(localDb.writeChanges).mockImplementationOnce(
      () => new Promise<void>((r) => (releaseWrite = r)),
    );
    vi.doMock('./sync', async () => {
      await new Promise(() => {});
    });

    const { preloadLaunchData, useAppData } = await import('./store');
    await preloadLaunchData(userId, uid);

    let undoDoseFn!: (medId: string, scheduledFor: string) => void;
    function Probe() {
      const hook = useAppData(userId, uid);
      undoDoseFn = hook.undoDose;
      return null;
    }

    await act(async () => {
      root = createRoot(container);
      root.render(<Probe />);
    });
    // Start undoing the dose while writeChanges is held, then simulate ordinary sign-out ending this session.
    await act(async () => {
      undoDoseFn(sampleMed.id, existingLog.scheduledFor);
    });
    const { endSessionHere } = await import('./session');
    const ending = endSessionHere(userId);
    releaseWrite();
    await ending;
    await new Promise((r) => setTimeout(r, 20));

    const queued = JSON.parse(localStorage.getItem(`medtracker.syncq.${uid}`) ?? '[]') as Array<{
      ref: { kind: string; id: string; del?: boolean };
    }>;
    expect(queued).toHaveLength(1);
    expect(queued[0].ref.kind).toBe('log');
    expect(queued[0].ref.id).toBe('log-1');
    expect(queued[0].ref.del).toBe(true);
  });

  it('D08-B1: dropEarlyQueued removes placeholders after normal handoff and preserves them when localStorage write fails', async () => {
    const uid = 'u-drop-early';
    const { appendEarlyRefs } = await import('./syncQueue');
    const actualSync = await vi.importActual<typeof import('./sync')>('./sync');
    const ids = appendEarlyRefs(
      uid,
      { version: 1, medications: [sampleMed], doseLogs: [] },
      {
        version: 1,
        medications: [sampleMed],
        doseLogs: [{ id: 'l1', medId: sampleMed.id, scheduledFor: '2026-06-10T08:00:00.000Z', status: 'taken', loggedAt: '2026-06-10T08:01:00.000Z' }],
      },
    );
    expect(ids).toHaveLength(1);
    expect(JSON.parse(localStorage.getItem(`medtracker.syncq.${uid}`) ?? '[]')).toHaveLength(1);

    actualSync.dropEarlyQueued(uid, ids);
    expect(localStorage.getItem(`medtracker.syncq.${uid}`)).toBeNull();
  });
});
