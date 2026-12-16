import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

interface FakePushManager {
  getSubscription: ReturnType<typeof vi.fn>;
  subscribe: ReturnType<typeof vi.fn>;
}

interface SwHarness {
  listeners: Record<string, (event: unknown) => void>;
  showNotification: ReturnType<typeof vi.fn>;
  openWindow: ReturnType<typeof vi.fn>;
  clientFocus: ReturnType<typeof vi.fn>;
  clientPostMessage: ReturnType<typeof vi.fn>;
  clients: { url: string; focus: () => Promise<void>; postMessage: (msg: unknown) => void }[];
  fetch: ReturnType<typeof vi.fn>;
  skipWaiting: ReturnType<typeof vi.fn>;
  claim: ReturnType<typeof vi.fn>;
  pushManager?: FakePushManager;
}

function makeFakeIndexedDb(initial?: Record<string, Record<string, unknown>>) {
  const stores = new Map<string, Map<string, unknown>>();
  if (initial) {
    for (const [storeName, entries] of Object.entries(initial)) {
      stores.set(storeName, new Map(Object.entries(entries)));
    }
  }
  return {
    open: (_name: string, _version?: number) => {
      const req: {
        result?: unknown;
        onsuccess?: () => void;
        onerror?: () => void;
        onupgradeneeded?: () => void;
      } = {};
      const db = {
        objectStoreNames: {
          contains: (name: string) => stores.has(name),
        },
        createObjectStore: (name: string) => {
          if (!stores.has(name)) stores.set(name, new Map());
        },
        transaction: (storeName: string) => ({
          objectStore: (name: string) => {
            const target = stores.get(name ?? storeName);
            return {
              get: (key: string) => {
                const getReq: { result?: unknown; onsuccess?: () => void; onerror?: () => void } = {};
                queueMicrotask(() => {
                  if (!target) {
                    getReq.onerror?.();
                    return;
                  }
                  getReq.result = target.get(key);
                  getReq.onsuccess?.();
                });
                return getReq;
              },
            };
          },
        }),
        close: () => {},
      };
      req.result = db;
      queueMicrotask(() => {
        if (!stores.has('kv')) {
          req.onupgradeneeded?.();
        }
        req.onsuccess?.();
      });
      return req;
    },
  };
}

function loadSw(opts?: {
  hasClients?: boolean;
  api?: string;
  scope?: string;
  indexedDB?: unknown;
  pushManager?: FakePushManager;
  fetch?: ReturnType<typeof vi.fn>;
  caches?: unknown;
  precacheVersion?: string;
  precacheAssets?: string[];
}): SwHarness {
  const listeners: Record<string, (event: unknown) => void> = {};
  const showNotification = vi.fn(async () => {});
  const openWindow = vi.fn(async () => null);
  const clientFocus = vi.fn(async () => {});
  const clientPostMessage = vi.fn();
  const skipWaiting = vi.fn();
  const claim = vi.fn(async () => {});
  const fetchMock = opts?.fetch ?? vi.fn();
  const scope = opts?.scope ?? 'https://app.example/';
  const href = opts?.api ? `${scope}sw.js?api=${encodeURIComponent(opts.api)}` : `${scope}sw.js`;
  const clients =
    opts?.hasClients === false
      ? []
      : [{ url: `${scope}index.html`, focus: clientFocus, postMessage: clientPostMessage }];

  const selfMock = {
    location: { href },
    registration: {
      scope,
      showNotification,
      ...(opts?.pushManager ? { pushManager: opts.pushManager } : {}),
    },
    skipWaiting,
    clients: {
      claim,
      matchAll: vi.fn(async () => clients),
      openWindow,
    },
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners[type] = fn;
    },
    ...(opts?.indexedDB !== undefined ? { indexedDB: opts.indexedDB } : {}),
  };

  let swSource = readFileSync(resolve(__dirname, '../../public/sw.js'), 'utf8');
  if (opts?.precacheVersion !== undefined) {
    swSource = swSource.replace("const PRECACHE_VERSION = 'dev';", `const PRECACHE_VERSION = '${opts.precacheVersion}';`);
  }
  if (opts?.precacheAssets !== undefined) {
    swSource = swSource.replace('const PRECACHE_ASSETS = [];', `const PRECACHE_ASSETS = ${JSON.stringify(opts.precacheAssets)};`);
  }
  runInNewContext(swSource, {
    self: selfMock,
    fetch: fetchMock,
    URL,
    Promise,
    indexedDB: opts?.indexedDB,
    caches: opts?.caches,
    console,
  });

  return {
    listeners,
    showNotification,
    openWindow,
    clientFocus,
    clientPostMessage,
    clients,
    fetch: fetchMock,
    skipWaiting,
    claim,
    pushManager: opts?.pushManager,
  };
}

async function fireWaitUntil(handler: (event: unknown) => void, event: Record<string, unknown>) {
  let pending: Promise<unknown> | undefined;
  handler({
    ...event,
    waitUntil: (p: Promise<unknown>) => {
      pending = p;
    },
  });
  await pending;
}

describe('public/sw.js grouped notification handling', () => {
  it('gives group push payloads only the snooze action and single payloads [take, snooze]', async () => {
    const sw = loadSw();

    await fireWaitUntil(sw.listeners.push, {
      data: {
        json: () => ({
          title: 'Time for your medications',
          body: '2 medications are due. Open Dosely to review them.',
          tag: 'a@1000',
          data: {
            medId: 'a',
            scheduledFor: '2026-06-10T09:30:00.000Z',
            reminder: {
              id: 'a@1000',
              medId: 'a',
              at: 1000,
              doses: [
                { medId: 'a', at: 1000 },
                { medId: 'b', at: 2000 },
              ],
            },
          },
        }),
      },
    });

    expect(sw.showNotification).toHaveBeenCalledTimes(1);
    const [, groupOpts] = sw.showNotification.mock.calls[0] as [string, { actions: unknown[] }];
    expect(groupOpts.actions).toEqual([{ action: 'snooze', title: 'Snooze 10 min' }]);

    await fireWaitUntil(sw.listeners.push, {
      data: {
        json: () => ({
          title: 'Time for your medication',
          body: 'Open Dosely to review your dose.',
          tag: 'c@3000',
          data: {
            medId: 'c',
            scheduledFor: '2026-06-10T10:00:00.000Z',
            reminder: { id: 'c@3000', medId: 'c', at: 3000 },
          },
        }),
      },
    });

    expect(sw.showNotification).toHaveBeenCalledTimes(2);
    const [, singleOpts] = sw.showNotification.mock.calls[1] as [string, { actions: unknown[] }];
    expect(singleOpts.actions).toEqual([
      { action: 'take', title: 'Mark as taken' },
      { action: 'snooze', title: 'Snooze 10 min' },
    ]);
  });

  it('opens/focuses the app instead of posting dose-taken when take is clicked on a group', async () => {
    const sw = loadSw({ hasClients: true });
    await fireWaitUntil(sw.listeners.notificationclick, {
      action: 'take',
      notification: {
        close: vi.fn(),
        data: {
          medId: 'a',
          scheduledFor: '2026-06-10T09:30:00.000Z',
          reminder: {
            id: 'a@1000',
            medId: 'a',
            at: 1000,
            doses: [
              { medId: 'a', at: 1000 },
              { medId: 'b', at: 2000 },
            ],
          },
        },
      },
    });

    expect(sw.clientPostMessage).not.toHaveBeenCalled();
    expect(sw.clientFocus).toHaveBeenCalledTimes(1);
  });

  it('posts dose-taken for a single-dose take click and snooze-local for a group snooze click', async () => {
    const sw = loadSw({ hasClients: true });

    await fireWaitUntil(sw.listeners.notificationclick, {
      action: 'take',
      notification: {
        close: vi.fn(),
        data: {
          medId: 'c',
          scheduledFor: '2026-06-10T10:00:00.000Z',
          reminder: { id: 'c@3000', medId: 'c', at: 3000 },
        },
      },
    });
    expect(sw.clientPostMessage).toHaveBeenCalledWith({
      type: 'dose-taken',
      medId: 'c',
      scheduledFor: '2026-06-10T10:00:00.000Z',
    });

    const groupReminder = {
      id: 'a@1000',
      medId: 'a',
      at: 1000,
      doses: [
        { medId: 'a', at: 1000 },
        { medId: 'b', at: 2000 },
      ],
    };
    await fireWaitUntil(sw.listeners.notificationclick, {
      action: 'snooze',
      notification: {
        close: vi.fn(),
        data: { reminder: groupReminder },
      },
    });
    expect(sw.clientPostMessage).toHaveBeenLastCalledWith({
      type: 'snooze-local',
      reminder: groupReminder,
      minutes: 10,
    });
  });
});

describe('public/sw.js pushsubscriptionchange', () => {
  const api = 'https://srv.example/api';

  it('POSTs the newSubscription when present and deviceId is stored', async () => {
    const subJson = { endpoint: 'https://push.example/new', keys: { p256dh: 'k1', auth: 'a1' } };
    const fetchMock = vi.fn(async () => ({ ok: true }));
    const pushManager: FakePushManager = {
      getSubscription: vi.fn(async () => null),
      subscribe: vi.fn(),
    };
    const sw = loadSw({
      api,
      indexedDB: makeFakeIndexedDb({ kv: { deviceId: 'dev-123' } }),
      pushManager,
      fetch: fetchMock,
    });

    await fireWaitUntil(sw.listeners.pushsubscriptionchange, {
      newSubscription: { toJSON: () => subJson },
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(`${api}/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-123', subscription: subJson }),
    });
    expect(pushManager.subscribe).not.toHaveBeenCalled();
  });

  it('fetches public key, subscribes, and POSTs when newSubscription and current subscription are absent', async () => {
    const subJson = { endpoint: 'https://push.example/resub', keys: { p256dh: 'k2', auth: 'a2' } };
    const fetchMock = vi.fn(async (url: string) => {
      if (url === `${api}/push/public-key`) {
        return { ok: true, json: async () => ({ publicKey: 'vapid-key-b64url' }) };
      }
      return { ok: true };
    });
    const pushManager: FakePushManager = {
      getSubscription: vi.fn(async () => null),
      subscribe: vi.fn(async () => ({ toJSON: () => subJson })),
    };
    const sw = loadSw({
      api,
      indexedDB: makeFakeIndexedDb({ kv: { deviceId: 'dev-456' } }),
      pushManager,
      fetch: fetchMock,
    });

    await fireWaitUntil(sw.listeners.pushsubscriptionchange, { newSubscription: null });

    expect(pushManager.getSubscription).toHaveBeenCalledTimes(1);
    expect(pushManager.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: 'vapid-key-b64url',
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock).toHaveBeenNthCalledWith(1, `${api}/push/public-key`);
    expect(fetchMock).toHaveBeenNthCalledWith(2, `${api}/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: 'dev-456', subscription: subJson }),
    });
  });

  it('does not fetch when no deviceId is stored', async () => {
    const fetchMock = vi.fn();
    const sw = loadSw({
      api,
      indexedDB: makeFakeIndexedDb({}),
      pushManager: { getSubscription: vi.fn(), subscribe: vi.fn() },
      fetch: fetchMock,
    });

    await fireWaitUntil(sw.listeners.pushsubscriptionchange, {
      newSubscription: { toJSON: () => ({ endpoint: 'https://push.example/x' }) },
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does not fetch when ?api= is absent', async () => {
    const fetchMock = vi.fn();
    const sw = loadSw({
      indexedDB: makeFakeIndexedDb({ kv: { deviceId: 'dev-789' } }),
      pushManager: { getSubscription: vi.fn(), subscribe: vi.fn() },
      fetch: fetchMock,
    });

    await fireWaitUntil(sw.listeners.pushsubscriptionchange, {
      newSubscription: { toJSON: () => ({ endpoint: 'https://push.example/y' }) },
    });

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

function makeFakeCaches(initial?: Record<string, Record<string, unknown>>) {
  const stores = new Map<string, Map<string, unknown>>();
  if (initial) {
    for (const [name, entries] of Object.entries(initial)) {
      stores.set(name, new Map(Object.entries(entries)));
    }
  }
  const open = vi.fn(async (name: string) => {
    let map = stores.get(name);
    if (!map) stores.set(name, (map = new Map()));
    return {
      match: vi.fn(async (key: string) => map!.get(key)),
      put: vi.fn(async (key: string, value: unknown) => void map!.set(key, value)),
      keys: vi.fn(async () => [...map!.keys()].map((url) => ({ url }))),
      delete: vi.fn(async (req: { url: string } | string) => map!.delete(typeof req === 'string' ? req : req.url)),
    };
  });
  return {
    stores,
    open,
    keys: vi.fn(async () => [...stores.keys()]),
    delete: vi.fn(async (name: string) => stores.delete(name)),
  };
}

function fakeResponse(body: string, opts: { ok?: boolean; redirected?: boolean; type?: string } = {}) {
  const res = {
    body,
    ok: opts.ok ?? true,
    redirected: opts.redirected ?? false,
    type: opts.type ?? 'basic',
    clone: () => ({ ...res }),
  };
  return res;
}

describe('public/sw.js app-shell caching', () => {
  const scope = 'https://user.github.io/Medication-Tracker/';
  const cachePrefix = 'dosely-shell-/Medication-Tracker/-';

  it('precaches non-hashed files with cache:reload, skips redirected/failed responses without blocking install, and skips waiting', async () => {
    const caches = makeFakeCaches();
    const fetchMock = vi.fn(async (url: string) => {
      if (url.includes('broken')) return fakeResponse('err', { ok: false });
      if (url.includes('redir')) return fakeResponse('redir', { redirected: true });
      return fakeResponse(`body:${url}`);
    });
    const sw = loadSw({
      scope,
      caches,
      fetch: fetchMock,
      precacheVersion: 'abc123',
      precacheAssets: ['./', 'manifest.webmanifest', 'assets/index-111.js', 'assets/broken.js', 'assets/redir.js'],
    });

    await fireWaitUntil(sw.listeners.install, {});

    expect(fetchMock).toHaveBeenCalledWith(scope, { cache: 'reload' });
    expect(fetchMock).toHaveBeenCalledWith(`${scope}manifest.webmanifest`, { cache: 'reload' });
    expect(fetchMock).toHaveBeenCalledWith(`${scope}assets/index-111.js`, undefined);
    const store = caches.stores.get(`${cachePrefix}abc123`)!;
    expect(store.size).toBe(3);
    expect(store.has(`${scope}assets/broken.js`)).toBe(false);
    expect(store.has(`${scope}assets/redir.js`)).toBe(false);
    expect(sw.skipWaiting).toHaveBeenCalledTimes(1);
  });

  it('keeps the latest previous cache for in-flight tabs, deletes older ones, and never touches other deployments/apps', async () => {
    const caches = makeFakeCaches({
      [`${cachePrefix}v1`]: { [`${scope}assets/old-1.js`]: fakeResponse('v1') },
      [`${cachePrefix}v2`]: { [`${scope}assets/prev-2.js`]: fakeResponse('v2') },
      [`${cachePrefix}v3`]: { [scope]: fakeResponse('v3') },
      'dosely-shell-/Staging/-v1': { 'https://user.github.io/Staging/': fakeResponse('staging') },
      'other-github-pages-app-v1': { 'https://user.github.io/Other/': fakeResponse('other') },
    });
    const sw = loadSw({
      scope,
      caches,
      precacheVersion: 'v3',
      precacheAssets: ['./'],
    });

    await fireWaitUntil(sw.listeners.activate, {});

    expect(caches.stores.has(`${cachePrefix}v1`)).toBe(false);
    expect(caches.stores.has(`${cachePrefix}v2`)).toBe(true);
    expect(caches.stores.has(`${cachePrefix}v3`)).toBe(true);
    expect(caches.stores.has('dosely-shell-/Staging/-v1')).toBe(true);
    expect(caches.stores.has('other-github-pages-app-v1')).toBe(true);
    expect(sw.claim).toHaveBeenCalledTimes(1);
  });

  it('falls back to the previous deployment cache for hashed assets so in-flight tabs do not 404 lazy chunks', async () => {
    const oldChunk = fakeResponse('old-lazy-dialog');
    const caches = makeFakeCaches({
      [`${cachePrefix}v1`]: { [`${scope}assets/MedForm-old.js`]: oldChunk },
      [`${cachePrefix}v2`]: { [scope]: fakeResponse('v2-html') },
    });
    const fetchMock = vi.fn();
    const sw = loadSw({ scope, caches, fetch: fetchMock, precacheVersion: 'v2', precacheAssets: ['./'] });

    let responded: Promise<unknown> | undefined;
    sw.listeners.fetch({
      request: { url: `${scope}assets/MedForm-old.js`, method: 'GET', mode: 'cors' },
      respondWith: (p: Promise<unknown>) => (responded = p),
    });

    expect(await responded).toBe(oldChunk);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('serves cached app shell instantly for root navigation and notification ?take= deep-links', async () => {
    const cachedHtml = fakeResponse('<html>cached</html>');
    const caches = makeFakeCaches({ [`${cachePrefix}v1`]: { [scope]: cachedHtml } });
    const fetchMock = vi.fn();
    const sw = loadSw({ scope, caches, fetch: fetchMock, precacheVersion: 'v1', precacheAssets: ['./'] });

    let responded: Promise<unknown> | undefined;
    sw.listeners.fetch({
      request: { url: `${scope}?take=med-1&at=2026-12-15T08:00:00.000Z`, method: 'GET', mode: 'navigate' },
      respondWith: (p: Promise<unknown>) => (responded = p),
    });

    expect(await responded).toBe(cachedHtml);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('falls back to network if Cache Storage throws during navigation or asset fetch', async () => {
    const networkHtml = fakeResponse('<html>network</html>');
    const brokenCaches = {
      open: vi.fn(async () => {
        throw new Error('storage unavailable');
      }),
      keys: vi.fn(async () => []),
      delete: vi.fn(async () => false),
    };
    const fetchMock = vi.fn(async () => networkHtml);
    const sw = loadSw({ scope, caches: brokenCaches, fetch: fetchMock, precacheVersion: 'v1', precacheAssets: ['./'] });

    let responded: Promise<unknown> | undefined;
    sw.listeners.fetch({
      request: { url: scope, method: 'GET', mode: 'navigate' },
      respondWith: (p: Promise<unknown>) => (responded = p),
    });

    expect(await responded).toBe(networkHtml);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('caches missed runtime chunks (e.g. Firebase) but skips caching strengthEngine and redirected/opaque responses', async () => {
    const caches = makeFakeCaches({ [`${cachePrefix}v1`]: {} });
    const fetchMock = vi.fn(async (req: { url: string }) => {
      if (req.url.includes('redirect')) return fakeResponse('redir', { redirected: true });
      return fakeResponse(`js:${req.url}`);
    });
    const sw = loadSw({ scope, caches, fetch: fetchMock, precacheVersion: 'v1', precacheAssets: ['./'] });

    const fireFetch = async (url: string) => {
      let responded: Promise<unknown> | undefined;
      sw.listeners.fetch({
        request: { url, method: 'GET', mode: 'cors' },
        respondWith: (p: Promise<unknown>) => (responded = p),
      });
      return responded ? await responded : undefined;
    };

    const fbUrl = `${scope}assets/index.esm-fb.js`;
    const strengthUrl = `${scope}assets/strengthEngine-xyz.js`;
    const redirUrl = `${scope}assets/redirect-1.js`;

    await fireFetch(fbUrl);
    await fireFetch(strengthUrl);
    await fireFetch(redirUrl);

    const store = caches.stores.get(`${cachePrefix}v1`)!;
    expect(store.has(fbUrl)).toBe(true);
    expect(store.has(strengthUrl)).toBe(false);
    expect(store.has(redirUrl)).toBe(false);

    // Second request for Firebase chunk is served straight from cache (no network fetch).
    fetchMock.mockClear();
    await fireFetch(fbUrl);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('never intercepts __/auth/*, api/*, sw.js, cross-origin, non-GET, or dev-mode requests', () => {
    const caches = makeFakeCaches({ [`${cachePrefix}v1`]: { [scope]: fakeResponse('html') } });
    const prodSw = loadSw({ scope, caches, precacheVersion: 'v1', precacheAssets: ['./'] });
    const devSw = loadSw({ scope, caches });

    const cases = [
      { url: `${scope}__/auth/handler?state=abc`, method: 'GET', mode: 'navigate' },
      { url: `${scope}__/auth/iframe.html`, method: 'GET', mode: 'navigate' },
      { url: `${scope}api/push/reminders`, method: 'GET', mode: 'cors' },
      { url: `${scope}sw.js?api=https://worker.example/api`, method: 'GET', mode: 'same-origin' },
      { url: 'https://firestore.googleapis.com/v1/projects/x', method: 'GET', mode: 'cors' },
      { url: scope, method: 'POST', mode: 'navigate' },
    ];

    for (const request of cases) {
      const respondWith = vi.fn();
      prodSw.listeners.fetch({ request, respondWith });
      expect(respondWith, `prod should bypass ${request.url}`).not.toHaveBeenCalled();
    }

    const devRespondWith = vi.fn();
    devSw.listeners.fetch({ request: { url: scope, method: 'GET', mode: 'navigate' }, respondWith: devRespondWith });
    expect(devRespondWith).not.toHaveBeenCalled();
  });

  it('reuses the active cache handle across fetches and recovers if caches.open fails once', async () => {
    const cachedJs = fakeResponse('console.log(1)');
    const caches = makeFakeCaches({ [`${cachePrefix}v1`]: { [`${scope}assets/index-abc.js`]: cachedJs } });
    const origOpen = caches.open;
    let calls = 0;
    caches.open = vi.fn(async (name: string) => {
      calls++;
      if (calls === 1) throw new Error('transient storage error');
      return origOpen(name);
    });
    const netRes = fakeResponse('network-fallback');
    const fetchMock = vi.fn(async () => netRes);
    const sw = loadSw({ scope, caches, fetch: fetchMock, precacheVersion: 'v1', precacheAssets: ['./'] });

    const fire = async () => {
      let responded: Promise<unknown> | undefined;
      sw.listeners.fetch({
        request: { url: `${scope}assets/index-abc.js`, method: 'GET', mode: 'cors' },
        respondWith: (p: Promise<unknown>) => (responded = p),
      });
      return await responded;
    };

    // First fetch hits transient caches.open error -> falls back to network and resets cached handle.
    expect(await fire()).toBe(netRes);
    // Second and third fetches reuse one single successful caches.open call.
    expect(await fire()).toBe(cachedJs);
    expect(await fire()).toBe(cachedJs);
    expect(caches.open).toHaveBeenCalledTimes(2);
  });

  it('serves Google profile pictures cache-first in a 1-entry avatar cache without blocking first paint or caching bad responses', async () => {
    const avatar1 = 'https://lh3.googleusercontent.com/a/user1=s128-c';
    const avatar2 = 'https://lh3.googleusercontent.com/a/user2=s128-c';
    const avatarBad = 'https://lh3.googleusercontent.com/a/bad=s128-c';
    const avatarRedir = 'https://lh3.googleusercontent.com/a/redir=s128-c';
    const opaque1 = fakeResponse('img-1', { ok: false, type: 'opaque' });
    const opaque2 = fakeResponse('img-2', { ok: false, type: 'opaque' });
    const rateLimited = fakeResponse('rate-limited', { ok: false, type: 'cors' });
    const redirected = fakeResponse('redir', { ok: true, redirected: true });
    const caches = makeFakeCaches();
    const fetchMock = vi.fn(async (req: { url: string }) => {
      if (req.url === avatar1) return opaque1;
      if (req.url === avatar2) return opaque2;
      if (req.url === avatarBad) return rateLimited;
      if (req.url === avatarRedir) return redirected;
      throw new Error('offline');
    });
    const sw = loadSw({ scope, caches, fetch: fetchMock, precacheVersion: 'v1', precacheAssets: ['./'] });

    const fireImg = async (url: string) => {
      let responded: Promise<unknown> | undefined;
      const waits: Promise<unknown>[] = [];
      sw.listeners.fetch({
        request: { url, method: 'GET', mode: 'no-cors', destination: 'image' },
        respondWith: (p: Promise<unknown>) => (responded = p),
        waitUntil: (p: Promise<unknown>) => waits.push(p),
      });
      const res = responded ? await responded : undefined;
      await Promise.all(waits);
      return { res, waitCount: waits.length };
    };

    // First image miss returns immediately and stores asynchronously via waitUntil.
    const first = await fireImg(avatar1);
    expect(first.res).toBe(opaque1);
    expect(first.waitCount).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const avatarStore = caches.stores.get('dosely-avatar-/Medication-Tracker/')!;
    expect(avatarStore.has(avatar1)).toBe(true);

    // Second fetch serves the cached entry directly with zero network traffic (so offline works and 429 can't overwrite it).
    fetchMock.mockRejectedValueOnce(new Error('offline'));
    const hit = await fireImg(avatar1);
    expect(hit.res).toEqual(expect.objectContaining({ body: 'img-1', type: 'opaque' }));
    expect(hit.waitCount).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Non-ok CORS response and redirected response are returned but never stored over the good entry.
    const bad = await fireImg(avatarBad);
    expect(bad.res).toBe(rateLimited);
    expect(avatarStore.has(avatarBad)).toBe(false);
    expect(avatarStore.has(avatar1)).toBe(true);

    const redir = await fireImg(avatarRedir);
    expect(redir.res).toBe(redirected);
    expect(avatarStore.has(avatarRedir)).toBe(false);
    expect(avatarStore.has(avatar1)).toBe(true);

    // A new valid avatar URL replaces the old entry so opaque cache entries never accumulate.
    const second = await fireImg(avatar2);
    expect(second.res).toBe(opaque2);
    expect(avatarStore.has(avatar2)).toBe(true);
    expect(avatarStore.has(avatar1)).toBe(false);

    // Non-Google image hosts (including lookalike domains) and non-image CORS fetches are ignored.
    for (const req of [
      { url: avatar2, method: 'GET', mode: 'cors', destination: '' },
      { url: 'https://evil-googleusercontent.com/a/x=s128-c', method: 'GET', mode: 'no-cors', destination: 'image' },
      { url: 'https://example.com/avatar.png', method: 'GET', mode: 'no-cors', destination: 'image' },
    ]) {
      const respondWith = vi.fn();
      sw.listeners.fetch({ request: req, respondWith });
      expect(respondWith).not.toHaveBeenCalled();
    }
  });
});
