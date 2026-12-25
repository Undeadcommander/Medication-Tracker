import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeDoc, createMapStorage, walkEls, type FakeDoc, type FakeEl } from '../test/fakeDom';

// ---------- hoisted in-memory backends ----------

const state = await vi.hoisted(async () => (await import('../test/syncHarness')).createSyncTestState());

vi.mock('./localDb', async (importOriginal) => {
  const [real, { createLocalDbMock }] = await Promise.all([
    importOriginal<typeof import('./localDb')>(),
    import('../test/syncHarness'),
  ]);
  return createLocalDbMock(real, state);
});

vi.mock('./keyStore', async () => (await import('../test/syncHarness')).createKeyStoreMock(state));

vi.mock('firebase/firestore', async () => (await import('../test/syncHarness')).createFirestoreMock(state));

vi.mock('./auth', async (importOriginal) => {
  const real = await importOriginal<typeof import('./auth')>();
  return {
    ...real,
    FIREBASE_CONFIGURED: true,
    getFirebaseApp: vi.fn(async () => ({ app: {}, auth: {} })),
    preloadFirebaseAuth: vi.fn(async () => {}),
    completeRedirectSignIn: vi.fn(async () => null),
    signInWithGoogle: vi.fn(async () => null),
    currentGoogleUser: vi.fn(async () => null),
    watchAuth: vi.fn((cb: (user: import('./auth').User | null) => void) => {
      state.authListeners.add(cb);
      return () => state.authListeners.delete(cb);
    }),
    signOut: vi.fn(async (user: import('./auth').User) => {
      real.clearSession();
      if (user.provider === 'google') for (const cb of [...state.authListeners]) cb(null);
    }),
  };
});

vi.mock('./account', async (importOriginal) => {
  const real = await importOriginal<typeof import('./account')>();
  return {
    ...real,
    finishDeletionBeforeReuse: vi.fn(real.finishDeletionBeforeReuse),
    wipeAfterAccountDeleted: vi.fn(real.wipeAfterAccountDeleted),
    lockAfterSignedOutElsewhere: vi.fn(async () => {}),
    releaseGuestSync: vi.fn(async () => {}),
    stopAccountReminders: vi.fn(async () => {}),
  };
});

vi.mock('./sync', async (importOriginal) => {
  const real = await importOriginal<typeof import('./sync')>();
  return {
    ...real,
    clearSyncCache: vi.fn(async () => {}),
  };
});

vi.mock('./push', () => ({
  claimPendingTakes: vi.fn(async () => []),
  getPushState: vi.fn(async () => 'granted'),
  onPendingTakesChange: vi.fn(() => () => {}),
  onServiceWorkerMessage: vi.fn(() => () => {}),
  pendingTakeCount: vi.fn(() => 0),
  queuePendingTake: vi.fn(async () => {}),
  registerServiceWorker: vi.fn(),
  stopLocalReminders: vi.fn(),
  syncReminders: vi.fn(async () => ({ count: 0, mode: 'off' as const })),
  disablePush: vi.fn(async () => {}),
  forgetReminderState: vi.fn(),
}));

vi.mock('./drugCache', () => ({ clearDrugInfoCache: vi.fn() }));

// ---------- test helpers ----------

const UID = 'u1';
const USER_ID = `firebase:${UID}`;
const GOOGLE_USER = { id: USER_ID, name: 'Ada Lovelace', email: 'ada@example.com', provider: 'google' as const };
const GOOGLE_USER_2 = { id: 'firebase:u2', name: 'Grace Hopper', email: 'grace@example.com', provider: 'google' as const };

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let fakeDoc: FakeDoc;
let winListeners: Map<string, Set<(e: unknown) => void>>;
let root: Root | null = null;

async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
    });
  }
}

async function until(cond: () => boolean, ms = 5000) {
  const end = Date.now() + ms;
  while (!cond() && Date.now() < end) await settle(1);
  await settle(2);
}

const text = () => fakeDoc.body.textContent;
const buttons = (label: string) => walkEls(fakeDoc.documentElement, (el) => el.tagName === 'BUTTON' && el.textContent.trim() === label);
const buttonsContaining = (part: string) => walkEls(fakeDoc.documentElement, (el) => el.tagName === 'BUTTON' && el.textContent.includes(part));

async function click(el: FakeEl | undefined) {
  expect(el).toBeDefined();
  await act(async () => el!.click());
  await settle(2);
}

function signedIn(user: { id: string } = GOOGLE_USER) {
  state.storage.set('medtracker.session', JSON.stringify(user));
}

function markDeleted(userId: string) {
  const cur = JSON.parse(state.storage.get('medtracker.deletedAccounts') ?? '{}') as Record<string, unknown>;
  cur[userId] = { mark: `del-${userId}`, at: Date.now(), wiped: true };
  state.storage.set('medtracker.deletedAccounts', JSON.stringify(cur));
}

function emitAuth(user: { id: string; name: string; email?: string; provider: 'google' | 'guest' } | null) {
  for (const cb of [...state.authListeners]) cb(user);
}

function fireWindowEvent(ev: Record<string, unknown>) {
  for (const fn of [...(winListeners.get(ev.type as string) ?? [])]) fn.call(globalThis, ev);
}

async function mountApp() {
  const { default: App } = await import('../App');
  root = createRoot(fakeDoc.getElementById('root') as unknown as Element);
  await act(async () => root!.render(React.createElement(App)));
  await settle();
}

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  state.accounts.clear();
  state.sealed.clear();
  state.sealedMarks.clear();
  state.decrypted.clear();
  state.deviceKeys.clear();
  state.storage.clear();
  state.metaDocs.clear();
  state.medDocs.clear();
  state.logDocs.clear();
  state.authListeners.clear();
  state.metaListeners.clear();

  fakeDoc = createFakeDoc();
  const rootDiv = fakeDoc.createElement('div');
  rootDiv.setAttribute('id', 'root');
  fakeDoc.body.appendChild(rootDiv);

  winListeners = new Map();
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('document', fakeDoc);
  vi.stubGlobal('addEventListener', (t: string, fn: (e: unknown) => void) => {
    if (!winListeners.has(t)) winListeners.set(t, new Set());
    winListeners.get(t)!.add(fn);
  });
  vi.stubGlobal('removeEventListener', (t: string, fn: (e: unknown) => void) => {
    winListeners.get(t)?.delete(fn);
  });
  vi.stubGlobal('dispatchEvent', (ev: Record<string, unknown>) => {
    fireWindowEvent(ev);
    return true;
  });
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('HTMLElement', function () {});
  vi.stubGlobal('HTMLIFrameElement', function () {});
  vi.stubGlobal('Element', function () {});
  vi.stubGlobal('Node', function () {});
  vi.stubGlobal('location', { search: '', pathname: '/', hostname: 'localhost', protocol: 'http:', reload: vi.fn() });
  vi.stubGlobal('history', { replaceState: vi.fn() });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal('navigator', { onLine: true, userAgent: 'node', platform: 'Win32', maxTouchPoints: 0 });
  vi.stubGlobal('localStorage', createMapStorage(state.storage));
});

afterEach(async () => {
  if (root) {
    await act(async () => root!.unmount());
    root = null;
  }
  vi.unstubAllGlobals();
});

describe('#4 App clears stale authError and notice when a session is taken up or ended', () => {
  it('4(a): clears redirect authError once watchAuth takes up a user, so signing out elsewhere later shows no old error or notice', async () => {
    const auth = await import('./auth');
    const redirectErr = 'Redirect sign-in failed on previous attempt';
    vi.mocked(auth.completeRedirectSignIn).mockRejectedValueOnce(new Error(redirectErr));

    await mountApp();
    await until(() => text().includes(redirectErr));
    expect(text()).toContain(redirectErr);

    // watchAuth emits a Google user -> tracker is shown.
    await act(async () => emitAuth(GOOGLE_USER));
    await until(() => text().includes('Add your first medication'));
    expect(text()).toContain('Add your first medication');

    // Signed out elsewhere -> watchAuth emits null -> back to SignInScreen with no stale error or notice.
    await act(async () => emitAuth(null));
    await until(() => text().includes('Continue without an account'));
    expect(text()).not.toContain(redirectErr);
    expect(walkEls(fakeDoc.documentElement, (el) => el.getAttribute('role') === 'alert')).toHaveLength(0);
    expect(walkEls(fakeDoc.documentElement, (el) => el.getAttribute('role') === 'status')).toHaveLength(0);
  });

  it('4(b): clears stale notice when watchAuth takes up a session and clears authError on onEnded', async () => {
    const auth = await import('./auth');
    const account = await import('./account');
    const redirect = deferred<import('./auth').User | null>();
    vi.mocked(auth.completeRedirectSignIn).mockReturnValueOnce(redirect.promise);
    vi.mocked(account.wipeAfterAccountDeleted).mockResolvedValueOnce({});

    // Start signed in as GOOGLE_USER, then sign out in another tab so SignInScreen shows a notice.
    signedIn(GOOGLE_USER);
    await mountApp();
    await until(() => text().includes('Add your first medication'));

    const ch = new BroadcastChannel('medtracker-session');
    try {
      state.storage.set(`medtracker.signingOut.${USER_ID}`, JSON.stringify({ userId: USER_ID, at: Date.now(), tab: 'other-tab' }));
      await act(async () => ch.postMessage({ type: 'signing-out', userId: USER_ID }));
      await until(() => text().includes('You signed out in another tab.'));
    } finally {
      ch.close();
    }

    // Another account signs in via watchAuth -> notice from before the session must be cleared.
    await act(async () => emitAuth(GOOGLE_USER_2));
    await until(() => text().includes('Add your first medication') && state.metaListeners.size === 1);

    // Late redirect rejection arrives while tracker is open, then account is deleted (triggers onEnded).
    const lateErr = 'Late redirect failure';
    await act(async () => redirect.reject(new Error(lateErr)));
    await settle(4);

    // Delete account via meta/crypto deletion marker -> Tracker calls onEnded.
    for (const cb of [...state.metaListeners]) {
      await act(async () =>
        cb({
          exists: () => true,
          data: () => ({ v: 1, deleted: true, phase: 'done', done: true, at: Date.now() }),
          metadata: { fromCache: false, hasPendingWrites: false },
        }),
      );
    }
    await until(() => text().includes('This account was deleted, so its data was removed from this device too.'));

    expect(text()).not.toContain('You signed out in another tab.');
    expect(text()).not.toContain(lateErr);
    expect(text()).toContain('This account was deleted, so its data was removed from this device too.');
  });
});

describe('#5 App disarmLeftFor and waitingRef guards prevent reload over a waiting sign-in choice', () => {
  it('does not reload and keeps the waiting box when cancelled broadcast or marker removal arrives while waiting', async () => {
    signedIn(GOOGLE_USER);
    await mountApp();
    await until(() => text().includes('Add your first medication'));

    const markerKey = `medtracker.signingOut.${USER_ID}`;
    state.storage.set(markerKey, JSON.stringify({ userId: USER_ID, at: Date.now(), tab: 'other-tab' }));

    const ch = new BroadcastChannel('medtracker-session');
    try {
      await act(async () => ch.postMessage({ type: 'signing-out', userId: USER_ID }));
      await until(() => text().includes('You signed out in another tab.'));
      expect(location.reload).not.toHaveBeenCalled();

      // Now the user chooses a deleted guest account whose cleanup is pending (waiting box shown).
      markDeleted('guest');
      const account = await import('./account');
      const wait = deferred<boolean>();
      vi.mocked(account.finishDeletionBeforeReuse).mockReturnValueOnce(wait.promise);

      await click(buttons('Continue without an account')[0]);
      expect(text()).toContain("Removing this account's old data from this device before starting over…");

      // Another tab cancels its sign-out (BroadcastChannel 'cancelled') AND removes its marker (storage event).
      await act(async () => {
        ch.postMessage({ type: 'cancelled', userId: USER_ID });
        state.storage.delete(markerKey);
        fireWindowEvent({ type: 'storage', key: markerKey });
      });
      await settle(4);

      expect(location.reload).not.toHaveBeenCalled();
      expect(text()).toContain("Removing this account's old data from this device before starting over…");
      expect(buttons('Cancel')).toHaveLength(1);
    } finally {
      ch.close();
    }
  });
});

describe('#1 (App part) guest "Sign in with Google" releases guest sync without clearing sync cache', () => {
  it('calls releaseGuestSync() and does not call clearSyncCache() on guest onSignOutLocal', async () => {
    const account = await import('./account');
    const sync = await import('./sync');

    await mountApp();
    await click(buttons('Continue without an account')[0]);
    await until(() => text().includes('Add your first medication'));

    await click(walkEls(fakeDoc.documentElement, (el) => el.getAttribute('aria-label') === 'Account: Guest')[0]);
    await click(buttonsContaining('Sign in with Google')[0]);
    await until(() => text().includes('Continue without an account'));

    expect(account.releaseGuestSync).toHaveBeenCalledTimes(1);
    expect(sync.clearSyncCache).not.toHaveBeenCalled();
  });
});
