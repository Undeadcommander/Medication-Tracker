import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const USER_ID = 'firebase:u1';
const PHOTO_URL = 'https://lh3.googleusercontent.com/a/test-photo=s128-c';
const DATA_URL = 'data:image/png;base64,iVBORw0KGgo=';

function stubEnv() {
  const storage = new Map<string, string>();
  const ls = {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => void storage.set(k, String(v)),
    removeItem: (k: string) => void storage.delete(k),
    clear: () => storage.clear(),
  };
  const deletedCaches: string[] = [];
  const deletedEntries: Array<{ cache: string; url: string }> = [];
  const storageListeners: Array<(e: { key: string | null }) => void> = [];
  class FakeFileReader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL() {
      this.result = DATA_URL;
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal('localStorage', ls);
  vi.stubGlobal('FileReader', FakeFileReader);
  vi.stubGlobal('window', {
    addEventListener: (type: string, fn: (e: { key: string | null }) => void) => {
      if (type === 'storage') storageListeners.push(fn);
    },
  });
  vi.stubGlobal('caches', {
    delete: vi.fn(async (name: string) => {
      deletedCaches.push(name);
      return true;
    }),
    open: vi.fn(async (name: string) => ({
      delete: vi.fn(async (url: string) => {
        deletedEntries.push({ cache: name, url });
        return true;
      }),
    })),
  });
  return {
    storage,
    deletedCaches,
    deletedEntries,
    fireStorage: (key: string | null) => storageListeners.forEach((fn) => fn({ key })),
  };
}

beforeEach(() => {
  vi.resetModules();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('avatarCache', () => {
  it('resolves SW avatar cache names identically for root, subpath, and relative BASE_URLs', async () => {
    stubEnv();
    const { avatarCacheName } = await import('./avatarCache');
    expect(avatarCacheName('/', 'https://example.com/')).toBe('dosely-avatar-/');
    expect(avatarCacheName('/Medication-Tracker/', 'https://user.github.io/Medication-Tracker/')).toBe(
      'dosely-avatar-/Medication-Tracker/',
    );
    expect(avatarCacheName('./', 'https://user.github.io/Medication-Tracker/index.html')).toBe(
      'dosely-avatar-/Medication-Tracker/',
    );
    expect(avatarCacheName('./', 'https://user.github.io/Medication-Tracker/?take=1')).toBe(
      'dosely-avatar-/Medication-Tracker/',
    );
  });

  it('caches a Google photo bound to userId, returns it synchronously on repeat reads, and clears on sign-out', async () => {
    const { storage, deletedCaches } = stubEnv();
    storage.set('medtracker.session', JSON.stringify({ id: USER_ID, name: 'Alex', provider: 'google', picture: PHOTO_URL }));
    const fetchMock = vi.fn(async () => ({
      ok: true,
      blob: async () => ({ size: 1200, type: 'image/png' }),
    }));
    vi.stubGlobal('fetch', fetchMock);

    const { readCachedAvatar, warmCachedAvatar, clearCachedAvatar } = await import('./avatarCache');
    expect(readCachedAvatar(USER_ID, PHOTO_URL)).toBeNull();

    const cached = await warmCachedAvatar(USER_ID, PHOTO_URL);
    expect(cached).toBe(DATA_URL);
    expect(readCachedAvatar(USER_ID, PHOTO_URL)).toBe(DATA_URL);
    // Different userId or photo URL does not match cached entry.
    expect(readCachedAvatar('firebase:u2', PHOTO_URL)).toBeNull();
    expect(readCachedAvatar(USER_ID, 'https://lh3.googleusercontent.com/a/other=s128-c')).toBeNull();
    // Second warm returns cached data without re-fetching.
    expect(await warmCachedAvatar(USER_ID, PHOTO_URL)).toBe(DATA_URL);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Clearing removes localStorage entry and deletes the deployment's SW avatar cache.
    clearCachedAvatar();
    expect(readCachedAvatar(USER_ID, PHOTO_URL)).toBeNull();
    expect(storage.has('medtracker.avatar')).toBe(false);
    expect(deletedCaches).toEqual(['dosely-avatar-/']);
  });

  it('aborts an in-flight warm when clearCachedAvatar() runs in the same tab (epoch guard)', async () => {
    const { storage } = stubEnv();
    storage.set('medtracker.session', JSON.stringify({ id: USER_ID, name: 'Alex', provider: 'google', picture: PHOTO_URL }));
    let resolveFetch!: (val: unknown) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise((r) => (resolveFetch = r))),
    );

    const { warmCachedAvatar, readCachedAvatar, clearCachedAvatar } = await import('./avatarCache');
    const pending = warmCachedAvatar(USER_ID, PHOTO_URL);
    // Same-tab sign-out runs while fetch is still in flight (even if session is re-populated right after).
    clearCachedAvatar();
    resolveFetch({ ok: true, blob: async () => ({ size: 800, type: 'image/webp' }) });

    expect(await pending).toBeNull();
    expect(readCachedAvatar(USER_ID, PHOTO_URL)).toBeNull();
    expect(storage.has('medtracker.avatar')).toBe(false);
  });

  it('does not persist a fetched avatar if signed out or switched to another Google account (even with no picture)', async () => {
    const { storage } = stubEnv();
    storage.set('medtracker.session', JSON.stringify({ id: USER_ID, name: 'Alex', provider: 'google', picture: PHOTO_URL }));
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        // Account B has NO picture property at all: must still block account A's write.
        storage.set('medtracker.session', JSON.stringify({ id: 'firebase:u2', name: 'Sam', provider: 'google' }));
        return { ok: true, blob: async () => ({ size: 800, type: 'image/webp' }) };
      }),
    );

    const { warmCachedAvatar, readCachedAvatar } = await import('./avatarCache');
    expect(await warmCachedAvatar(USER_ID, PHOTO_URL)).toBeNull();
    expect(readCachedAvatar(USER_ID, PHOTO_URL)).toBeNull();
    expect(storage.has('medtracker.avatar')).toBe(false);
  });

  it('scoped clearCachedAvatar(oldUserId) keeps a newer active Google user intact while dropping stale entries', async () => {
    const { storage, deletedCaches } = stubEnv();
    const u2Url = 'https://lh3.googleusercontent.com/a/u2=s128-c';
    storage.set('medtracker.session', JSON.stringify({ id: 'firebase:u2', name: 'Sam', provider: 'google', picture: u2Url }));
    storage.set('medtracker.avatar', JSON.stringify({ userId: 'firebase:u2', url: u2Url, dataUrl: DATA_URL }));

    const { clearCachedAvatar, readCachedAvatar } = await import('./avatarCache');
    clearCachedAvatar(USER_ID);
    expect(readCachedAvatar('firebase:u2', u2Url)).toBe(DATA_URL);
    expect(deletedCaches).toEqual([]);

    // If the stored entry still belonged to oldUserId, scoped cleanup removes it without deleting u2's SW cache.
    storage.set('medtracker.avatar', JSON.stringify({ userId: USER_ID, url: PHOTO_URL, dataUrl: DATA_URL }));
    vi.resetModules();
    const mod2 = await import('./avatarCache');
    mod2.clearCachedAvatar(USER_ID);
    expect(storage.has('medtracker.avatar')).toBe(false);
  });

  it('downscales blobs larger than 24 KB, ignores corrupt/oversized storage, and negatively caches online failures', async () => {
    const { storage } = stubEnv();
    storage.set('medtracker.session', JSON.stringify({ id: USER_ID, name: 'Alex', provider: 'google', picture: PHOTO_URL }));

    // Corrupt and oversized entries are ignored safely.
    storage.set('medtracker.avatar', '{not-json');
    const mod1 = await import('./avatarCache');
    expect(mod1.readCachedAvatar(USER_ID, PHOTO_URL)).toBeNull();

    storage.set(
      'medtracker.avatar',
      JSON.stringify({ userId: USER_ID, url: PHOTO_URL, dataUrl: `data:image/png;base64,${'A'.repeat(40_000)}` }),
    );
    vi.resetModules();
    const mod2 = await import('./avatarCache');
    expect(mod2.readCachedAvatar(USER_ID, PHOTO_URL)).toBeNull();

    // Non-image blob fails and is negatively cached so a second warm doesn't re-fetch.
    const badFetch = vi.fn(async () => ({ ok: true, blob: async () => ({ size: 100, type: 'text/html' }) }));
    vi.stubGlobal('fetch', badFetch);
    expect(await mod2.warmCachedAvatar(USER_ID, PHOTO_URL)).toBeNull();
    expect(await mod2.warmCachedAvatar(USER_ID, PHOTO_URL)).toBeNull();
    expect(badFetch).toHaveBeenCalledTimes(1);

    // Large blob (> 24 KB) takes the canvas downscale path.
    vi.resetModules();
    const closeBitmap = vi.fn();
    vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ close: closeBitmap })));
    vi.stubGlobal('document', {
      createElement: () => ({
        width: 0,
        height: 0,
        getContext: () => ({ drawImage: vi.fn() }),
        toDataURL: (type: string) => (type === 'image/webp' ? 'data:image/webp;base64,SMALL' : DATA_URL),
      }),
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, blob: async () => ({ size: 50_000, type: 'image/jpeg' }) })),
    );
    const mod3 = await import('./avatarCache');
    expect(await mod3.warmCachedAvatar(USER_ID, PHOTO_URL)).toBe('data:image/webp;base64,SMALL');
    expect(closeBitmap).toHaveBeenCalledTimes(1);
  });

  it('invalidates memoryCache on cross-tab storage events and evicts broken SW entries by URL', async () => {
    const { storage, deletedEntries, fireStorage } = stubEnv();
    const { readCachedAvatar, evictAvatarSwEntry } = await import('./avatarCache');
    expect(readCachedAvatar(USER_ID, PHOTO_URL)).toBeNull(); // memoizes null

    // Another tab populates localStorage and fires a storage event.
    storage.set('medtracker.avatar', JSON.stringify({ userId: USER_ID, url: PHOTO_URL, dataUrl: DATA_URL }));
    fireStorage('medtracker.avatar');
    expect(readCachedAvatar(USER_ID, PHOTO_URL)).toBe(DATA_URL);

    evictAvatarSwEntry(PHOTO_URL);
    await Promise.resolve();
    expect(deletedEntries).toEqual([{ cache: 'dosely-avatar-/', url: PHOTO_URL }]);
  });

  it('loadSession upgrades legacy =s256-c Google avatar URLs to =s128-c and clearSession wipes cached avatar', async () => {
    const { storage } = stubEnv();
    storage.set(
      'medtracker.session',
      JSON.stringify({
        id: USER_ID,
        name: 'Alex',
        provider: 'google',
        picture: 'https://lh3.googleusercontent.com/a/old=s256-c',
      }),
    );
    storage.set('medtracker.avatar', JSON.stringify({ userId: USER_ID, url: PHOTO_URL, dataUrl: DATA_URL }));

    const { loadSession, clearSession } = await import('./auth');
    expect(loadSession()?.picture).toBe('https://lh3.googleusercontent.com/a/old=s128-c');

    clearSession();
    expect(storage.has('medtracker.session')).toBe(false);
    expect(storage.has('medtracker.avatar')).toBe(false);
  });
});
