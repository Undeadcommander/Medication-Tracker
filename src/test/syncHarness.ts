// Shared in-memory localDb, keyStore, and Firestore test fakes (fresh state per suite).
import { vi } from 'vitest';
import type { AppData } from '../../shared/types';
import type * as LocalDb from '../lib/localDb';

export interface SyncTestState {
  accounts: Map<string, AppData>;
  sealed: Map<string, unknown>;
  sealedMarks: Set<string>;
  decrypted: Map<string, Map<string, unknown>>;
  deviceKeys: Map<string, { key: CryptoKey; keyId: string }>;
  storage: Map<string, string>;
  metaDocs: Map<string, Record<string, unknown>>;
  medDocs: Map<string, Map<string, Record<string, unknown>>>;
  logDocs: Map<string, Map<string, Record<string, unknown>>>;
  metaListeners: Set<(s: unknown) => void>;
  authListeners: Set<(user: { id: string; name: string; email?: string; provider: 'google' | 'guest' } | null) => void>;
}

export function createSyncTestState(): SyncTestState {
  return {
    accounts: new Map(),
    sealed: new Map(),
    sealedMarks: new Set(),
    decrypted: new Map(),
    deviceKeys: new Map(),
    storage: new Map(),
    metaDocs: new Map(),
    medDocs: new Map(),
    logDocs: new Map(),
    metaListeners: new Set(),
    authListeners: new Set(),
  };
}

export function createLocalDbMock(real: typeof LocalDb, state: SyncTestState) {
  const clone = <T,>(v: T): T => structuredClone(v);
  const empty = (): AppData => ({ version: 1, medications: [], doseLogs: [] });
  const dropSealed = (userId: string) => {
    for (const k of [...state.sealed.keys()]) if (k.startsWith(`${userId}|`)) state.sealed.delete(k);
  };
  return {
    ...real,
    localDbAvailable: vi.fn(async () => true),
    loadAccount: vi.fn(async (userId: string): Promise<AppData> => clone(state.accounts.get(userId) ?? empty())),
    writeChanges: vi.fn(async (userId: string, c: LocalDb.Changes) => {
      if (!real.hasChanges(c)) return;
      if (state.sealedMarks.has(userId)) throw new real.LocalCopyLockedError();
      state.accounts.set(userId, clone(real.applyChanges(state.accounts.get(userId) ?? empty(), c)));
    }),
    replaceAccount: vi.fn(async (userId: string, data: AppData) => {
      if (state.sealedMarks.has(userId)) throw new real.LocalCopyLockedError();
      state.accounts.set(userId, clone(data));
    }),
    deleteAccount: vi.fn(async (userId: string, opts: { keepSealed?: boolean } = {}) => {
      state.accounts.delete(userId);
      if (!opts.keepSealed) {
        dropSealed(userId);
        state.sealedMarks.delete(userId);
      }
    }),
    clearSealedMark: vi.fn(async (userId: string) => void state.sealedMarks.delete(userId)),
    isSealed: vi.fn(async (userId: string) => state.sealedMarks.has(userId)),
    loadSealed: vi.fn(async (userId: string, keyId: string) => clone(state.sealed.get(`${userId}|${keyId}`))),
    storeSealed: vi.fn(async (userId: string, keyId: string, sealed: unknown, encrypted: AppData) => {
      if (JSON.stringify(state.accounts.get(userId) ?? empty()) !== JSON.stringify(encrypted)) return false;
      if (sealed !== null) state.sealed.set(`${userId}|${keyId}`, clone(sealed));
      state.sealedMarks.add(userId);
      state.accounts.delete(userId);
      return true;
    }),
    restoreSealed: vi.fn(async (userId: string, keyId: string, data: AppData) => {
      state.accounts.set(userId, clone(data));
      state.sealed.delete(`${userId}|${keyId}`);
      state.sealedMarks.delete(userId);
    }),
    loadDecrypted: vi.fn(async (uid: string) => new Map(state.decrypted.get(uid) ?? [])),
    saveDecrypted: vi.fn(async (uid: string, put: [string, unknown][], del: string[]) => {
      const m = state.decrypted.get(uid) ?? new Map<string, unknown>();
      for (const [k, v] of put) m.set(k, v);
      for (const k of del) m.delete(k);
      state.decrypted.set(uid, m);
    }),
    clearDecrypted: vi.fn(async (uid?: string) => {
      if (uid) state.decrypted.delete(uid);
      else state.decrypted.clear();
    }),
  };
}

export function createKeyStoreMock(state: SyncTestState) {
  return {
    loadDeviceKey: vi.fn(async (uid: string) => state.deviceKeys.get(uid) ?? null),
    saveDeviceKey: vi.fn(async (uid: string, value: { key: CryptoKey; keyId: string }) => void state.deviceKeys.set(uid, value)),
    forgetDeviceKey: vi.fn(async (uid: string) => void state.deviceKeys.delete(uid)),
    forgetAllDeviceKeys: vi.fn(async () => state.deviceKeys.clear()),
    forgetDeviceKeyIf: vi.fn(async (uid: string, keyId: string) => {
      if (state.deviceKeys.get(uid)?.keyId === keyId) state.deviceKeys.delete(uid);
    }),
  };
}

export function createFirestoreMock(state: SyncTestState) {
  class FieldPath {
    segments: string[];
    constructor(...segments: string[]) {
      this.segments = segments;
    }
  }
  return {
    FieldPath,
    initializeFirestore: vi.fn(() => ({ __mockDb: true })),
    getFirestore: vi.fn(() => ({ __mockDb: true })),
    persistentLocalCache: vi.fn(() => ({})),
    persistentMultipleTabManager: vi.fn(() => ({})),
    terminate: vi.fn(async () => {}),
    clearIndexedDbPersistence: vi.fn(async () => {}),
    doc: vi.fn((_db: unknown, ...segments: string[]) => ({ path: segments.join('/') })),
    collection: vi.fn((_db: unknown, ...segments: string[]) => ({ path: segments.join('/') })),
    deleteField: vi.fn(() => ({ __deleteField: true })),
    onSnapshot: vi.fn((ref: { path: string }, _opts: unknown, onNext: (s: unknown) => void) => {
      const parts = ref.path.split('/');
      const uid = parts[1]!;
      if (parts.length === 4 && parts[2] === 'meta' && parts[3] === 'crypto') {
        const data = state.metaDocs.get(uid);
        queueMicrotask(() =>
          onNext({ exists: () => data !== undefined, data: () => data, metadata: { fromCache: false, hasPendingWrites: false } }),
        );
        state.metaListeners.add(onNext);
        return () => state.metaListeners.delete(onNext);
      }
      if (parts.length === 3 && (parts[2] === 'meds' || parts[2] === 'logs')) {
        const col = parts[2] === 'meds' ? state.medDocs.get(uid) : state.logDocs.get(uid);
        const changes = [...(col ?? new Map()).entries()].map(([id, data]) => ({ type: 'added', doc: { id, data: () => data } }));
        queueMicrotask(() => onNext({ docChanges: () => changes, metadata: { fromCache: false, hasPendingWrites: false } }));
        return () => {};
      }
      return () => {};
    }),
    writeBatch: vi.fn(() => ({ set: vi.fn(), delete: vi.fn(), commit: vi.fn(async () => {}) })),
    waitForPendingWrites: vi.fn(async () => {}),
    runTransaction: vi.fn(async () => {}),
    setDoc: vi.fn(async () => {}),
    getDocFromServer: vi.fn(async () => ({ exists: () => false, data: () => undefined })),
    deleteDoc: vi.fn(async () => {}),
    getDocsFromServer: vi.fn(async () => ({ docs: [] })),
  };
}
