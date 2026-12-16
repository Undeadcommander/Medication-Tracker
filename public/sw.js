/* Dosely service worker: instant app-shell caching + push notifications. */

// Replaced by the Vite production build with a content hash and the build's core app-shell files.
// In dev (PRECACHE_VERSION === 'dev'), fetch caching stays off so Vite HMR always serves fresh code.
const PRECACHE_VERSION = 'dev';
const PRECACHE_ASSETS = [];

// Paths are resolved against this worker's scope, so the app works under a sub-path
// (e.g. https://user.github.io/Medication-Tracker/).
const SCOPE = self.registration.scope;
const SCOPE_URL = new URL(SCOPE);
const ICON = new URL('icons/icon-192.png', SCOPE).href;
// API root is passed as ?api=… when the page registers the worker; absent = no reminder server.
const API = new URL(self.location.href).searchParams.get('api');

// Scope the cache prefix to this deployment's pathname so two deployments on the same
// shared GitHub Pages origin (e.g. /Medication-Tracker/ and a staging fork) never evict each other.
const CACHE_PREFIX = `dosely-shell-${SCOPE_URL.pathname}-`;
const CACHE_NAME = `${CACHE_PREFIX}${PRECACHE_VERSION}`;
// Dedicated scope-isolated cache for the signed-in Google avatar (kept across shell deploys,
// capped to 1 entry, and cleared by clearSession() on sign-out / account deletion).
const AVATAR_CACHE = `dosely-avatar-${SCOPE_URL.pathname}`;
const CACHE_ENABLED = PRECACHE_VERSION !== 'dev' && PRECACHE_ASSETS.length > 0;

// Keep the active Cache handle open in memory so sequential boot fetches don't re-open CacheStorage.
let activeCachePromise = null;
function getActiveCache() {
  if (!activeCachePromise) {
    activeCachePromise = caches.open(CACHE_NAME).catch((err) => {
      activeCachePromise = null;
      throw err;
    });
  }
  return activeCachePromise;
}

/**
 * Static app-shell precache: core HTML, icons, manifest and entry/dialog bundles (no user data).
 * Best-effort per asset so a transient network glitch during install never blocks the service
 * worker from activating and handling push notifications.
 */
async function precacheShell() {
  if (!CACHE_ENABLED || typeof caches === 'undefined') return;
  try {
    const cache = await getActiveCache();
    // Fetch all assets in parallel, then store `./` only if the entry JS chunk(s) also succeeded so
    // an interrupted update can never cache an index.html whose entry bundle isn't cached yet.
    let htmlEntry = null;
    let entryJsFailed = false;
    await Promise.all(
      PRECACHE_ASSETS.map(async (asset) => {
        const isHtml = asset === './';
        const isEntryJs = asset.startsWith('assets/index-') && asset.endsWith('.js');
        try {
          const url = new URL(asset, SCOPE).href;
          // Non-hashed files (index.html, manifest, icons) bypass browser HTTP cache on SW update so
          // an expiring CDN/HTTP cache can never pair stale HTML with new hashed asset paths.
          const isHashed = asset.startsWith('assets/');
          const res = await fetch(url, isHashed ? undefined : { cache: 'reload' });
          // Never store failed, opaque, or redirected responses (a redirected cached page fails navigation).
          if (!res || !res.ok || res.redirected || res.type === 'opaque') {
            if (isEntryJs) entryJsFailed = true;
            return;
          }
          if (isHtml) htmlEntry = { url, res };
          else await cache.put(url, res);
        } catch {
          if (isEntryJs) entryJsFailed = true;
          /* best effort: fetch handler falls back to network on miss */
        }
      }),
    );
    if (htmlEntry && !entryJsFailed) {
      await cache.put(htmlEntry.url, htmlEntry.res);
    }
  } catch {
    /* cache storage unavailable (e.g. private mode / quota): push worker still activates */
  }
}

/**
 * Drop older Dosely shell caches for this deployment while keeping the single most recent previous
 * cache alive so a tab that opened on the previous index.html right as a new deploy activated can
 * still load its lazy chunks (dialogs, Firebase) without hitting 404s. Never touches other apps'
 * caches on a shared GitHub Pages origin.
 */
async function cleanupOldCaches() {
  if (typeof caches === 'undefined') return;
  try {
    const keys = await caches.keys();
    const older = keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME);
    // CacheStorage.keys() is in creation order: keep the latest previous version, drop everything older.
    const toDelete = older.slice(0, -1);
    await Promise.all(toDelete.map((k) => caches.delete(k)));
  } catch {
    /* ignore cache cleanup failures */
  }
}

self.addEventListener('install', (event) => {
  if (CACHE_ENABLED && typeof caches !== 'undefined') {
    event.waitUntil(precacheShell().then(() => self.skipWaiting()));
  } else {
    self.skipWaiting();
  }
});

self.addEventListener('activate', (event) => {
  event.waitUntil(cleanupOldCaches().then(() => self.clients.claim()));
});

/** Find `cacheKey` in any kept previous deployment cache for this scope (newest first). */
async function matchPreviousCache(cacheKey) {
  const keys = await caches.keys();
  const previous = keys.filter((k) => k.startsWith(CACHE_PREFIX) && k !== CACHE_NAME).reverse();
  for (const k of previous) {
    const oldCache = await caches.open(k);
    const hit = await oldCache.match(cacheKey);
    if (hit) return hit;
  }
  return undefined;
}

/**
 * Cache-first lookup in the active shell cache; for content-hashed assets, also checks the kept
 * previous deployment cache on miss so an in-flight tab from the prior version never 404s lazy chunks.
 * For navigations, only falls back to a previous cache if both the active cache and network fail
 * (e.g. offline right after an interrupted SW update).
 */
async function cacheFirst(cacheKey, request, storeOnMiss, checkPreviousCaches) {
  const cache = await getActiveCache();
  const cached = await cache.match(cacheKey);
  if (cached) return cached;
  if (checkPreviousCaches) {
    const prevHit = await matchPreviousCache(cacheKey);
    if (prevHit) return prevHit;
  }
  try {
    const res = await fetch(request);
    if (storeOnMiss && res && res.ok && !res.redirected && res.type !== 'opaque') {
      try {
        await cache.put(cacheKey, res.clone());
      } catch {
        /* storage quota full: still return the network response */
      }
    }
    return res;
  } catch (err) {
    if (!checkPreviousCaches) {
      const prevHit = await matchPreviousCache(cacheKey).catch(() => undefined);
      if (prevHit) return prevHit;
    }
    throw err;
  }
}

/**
 * Cache-first storage for Google profile photos (fallback when CORS data-URL caching is unavailable).
 * Google changes the photo URL whenever a user updates their avatar, so cache-first avoids
 * background revalidation that could overwrite a good cached image with an opaque 429/5xx response.
 * Keeps only the single latest photo URL so opaque responses never accumulate, and writes in the
 * background via event.waitUntil so first paint isn't delayed by cache.put/delete.
 */
async function storeSingleAvatar(cache, cacheKey, res) {
  try {
    await cache.put(cacheKey, res);
    if (typeof cache.keys === 'function') {
      const existing = await cache.keys();
      await Promise.all(existing.filter((r) => r.url !== cacheKey).map((r) => cache.delete(r)));
    }
  } catch {
    /* quota full: ignore */
  }
}

async function avatarCacheFirst(cacheKey, request, event) {
  const cache = await caches.open(AVATAR_CACHE);
  const cached = await cache.match(cacheKey);
  if (cached) return cached;
  const res = await fetch(request);
  if (res && !res.redirected && (res.ok || res.type === 'opaque')) {
    const storePromise = storeSingleAvatar(cache, cacheKey, res.clone());
    if (event && typeof event.waitUntil === 'function') event.waitUntil(storePromise);
    else void storePromise;
  }
  return res;
}

self.addEventListener('fetch', (event) => {
  if (!CACHE_ENABLED || typeof caches === 'undefined') return;
  const req = event.request;
  if (!req || req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch {
    return;
  }
  // Cache Google profile pictures (cache-first) so repeat launches never stall on cross-origin
  // googleusercontent.com fetches, even if CORS data-URL caching wasn't available.
  if (
    req.destination === 'image' &&
    url.protocol === 'https:' &&
    (url.hostname === 'googleusercontent.com' || url.hostname.endsWith('.googleusercontent.com'))
  ) {
    event.respondWith(avatarCacheFirst(url.href, req, event).catch(() => fetch(req)));
    return;
  }
  if (url.origin !== SCOPE_URL.origin || !url.href.startsWith(SCOPE)) return;

  const relPath = url.href.slice(SCOPE.length).split(/[?#]/)[0];
  // Never intercept service worker updates, API calls, or Firebase self-hosted OAuth helpers.
  if (relPath === 'sw.js' || relPath.startsWith('__/auth/') || relPath.startsWith('api/')) return;

  // App navigation (including notification deep-links like /?take=...&at=...): instant cached shell.
  if (req.mode === 'navigate') {
    if (relPath === '' || relPath === 'index.html') {
      event.respondWith(cacheFirst(SCOPE, req, true, false).catch(() => fetch(req)));
    }
    return;
  }

  // Static app assets (content-hashed Vite chunks, icons, manifest): instant cache-first.
  // Skip caching the 1.7 MB zxcvbn strength engine so cache storage stays compact.
  if (relPath.startsWith('assets/') || relPath.startsWith('icons/') || relPath === 'manifest.webmanifest') {
    const isHashed = relPath.startsWith('assets/');
    const storeOnMiss = !relPath.startsWith('assets/strengthEngine-');
    event.respondWith(cacheFirst(url.href, req, storeOnMiss, isHashed).catch(() => fetch(req)));
  }
});

/** A notification for several doses (data.reminder.doses): it can be snoozed, not marked as taken. */
function isGroup(data) {
  const doses = data && data.reminder && data.reminder.doses;
  return Array.isArray(doses) && doses.length > 1;
}

function notificationOptions({ body, tag, data }) {
  return {
    body,
    tag,
    data,
    icon: ICON,
    badge: ICON,
    renotify: true,
    requireInteraction: true,
    // Grouped: no "Mark as taken" (the user should see which doses first); snooze covers the group.
    actions: isGroup(data)
      ? [{ action: 'snooze', title: 'Snooze 10 min' }]
      : [
          { action: 'take', title: 'Mark as taken' },
          { action: 'snooze', title: 'Snooze 10 min' },
        ],
  };
}

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      payload = { title: 'Dosely', body: event.data.text() };
    }
  }
  const title = payload.title || 'Time for your medication';
  // `tag` must be a non-empty string for renotify to be valid.
  const tag = payload.tag || 'medtracker';
  event.waitUntil(self.registration.showNotification(title, notificationOptions({ ...payload, tag })));
});

// The page can ask the SW to show a notification (local fallback mode).
self.addEventListener('message', (event) => {
  const msg = event.data;
  if (!msg || msg.type !== 'show-local') return;
  const title = msg.title || 'Time for your medication';
  const tag = msg.tag || 'medtracker';
  event.waitUntil(self.registration.showNotification(title, notificationOptions({ ...msg, tag })));
});

/**
 * This app's open windows. matchAll returns every same-origin window, and on GitHub Pages the
 * origin (user.github.io) is shared with the owner's other sites, so keep only ones in our scope.
 */
async function appWindows() {
  const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return all.filter((client) => client.url.startsWith(SCOPE));
}

async function focusOrOpen(url) {
  const all = await appWindows();
  for (const client of all) {
    if ('focus' in client) {
      await client.focus();
      return client;
    }
  }
  if (self.clients.openWindow) return self.clients.openWindow(url);
  return null;
}

async function handleClick(event) {
  const data = event.notification.data || {};
  const action = event.action;

  if (action === 'snooze') {
    // data.reminder carries the group's doses, so the whole group comes back.
    if (!data.reminder) return;
    let snoozed = false;
    if (data.deviceId && API) {
      try {
        const res = await fetch(`${API}/push/snooze`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: data.deviceId, reminder: data.reminder, minutes: 10 }),
        });
        snoozed = res.ok;
      } catch (err) {
        // Offline or server down: fall through to the in-page snooze.
      }
    }
    if (!snoozed) {
      // Local mode (no push subscription, or server unreachable): let an open app window
      // re-show it in 10 minutes. Local reminders only run while the app is open anyway.
      const all = await appWindows();
      // One window only, so several open tabs don't each re-show it.
      if (all.length) {
        all[0].postMessage({ type: 'snooze-local', reminder: data.reminder, minutes: 10 });
      } else {
        await self.registration.showNotification("Couldn't snooze", {
          body: 'Open Dosely to get your reminder again.',
          tag: 'medtracker-snooze-failed',
          icon: ICON,
        });
      }
    }
    return;
  }

  if (action === 'take' && data.medId && data.scheduledFor && !isGroup(data)) {
    const all = await appWindows();
    if (all.length) {
      const client = all[0];
      client.postMessage({ type: 'dose-taken', medId: data.medId, scheduledFor: data.scheduledFor });
      if ('focus' in client) await client.focus();
      return;
    }
    const url = `${SCOPE}?take=${encodeURIComponent(data.medId)}&at=${encodeURIComponent(data.scheduledFor)}`;
    if (self.clients.openWindow) await self.clients.openWindow(url);
    return;
  }

  await focusOrOpen(SCOPE);
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(handleClick(event));
});

const IDB_NAME = 'dosely-sw';
const IDB_STORE = 'kv';
const DEVICE_ID_KEY = 'deviceId';

function readDeviceId() {
  const idb = typeof indexedDB !== 'undefined' ? indexedDB : self.indexedDB;
  if (!idb) return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = idb.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames || !db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onerror = () => resolve(null);
      req.onsuccess = () => {
        const db = req.result;
        const closeDb = () => {
          if (db && typeof db.close === 'function') db.close();
        };
        try {
          if (db.objectStoreNames && !db.objectStoreNames.contains(IDB_STORE)) {
            closeDb();
            resolve(null);
            return;
          }
          const tx = db.transaction(IDB_STORE, 'readonly');
          const getReq = tx.objectStore(IDB_STORE).get(DEVICE_ID_KEY);
          getReq.onsuccess = () => {
            closeDb();
            resolve(typeof getReq.result === 'string' && getReq.result ? getReq.result : null);
          };
          getReq.onerror = () => {
            closeDb();
            resolve(null);
          };
        } catch {
          closeDb();
          resolve(null);
        }
      };
    } catch {
      resolve(null);
    }
  });
}

// Re-register when the browser rotates the push subscription in the background; otherwise the
// reminder server would keep pushing to the dead endpoint and drop the device.
async function onSubscriptionChange(event) {
  if (!API) return;
  try {
    const deviceId = await readDeviceId();
    if (!deviceId) return;

    const pm = self.registration.pushManager;
    let sub = (event && event.newSubscription) || (pm ? await pm.getSubscription() : null);
    if (!sub) {
      if (!pm) return;
      const keyRes = await fetch(`${API}/push/public-key`);
      if (!keyRes.ok) return;
      const data = await keyRes.json();
      const publicKey = data && data.publicKey;
      if (typeof publicKey !== 'string' || !publicKey) return;
      sub = await pm.subscribe({ userVisibleOnly: true, applicationServerKey: publicKey });
    }
    if (!sub) return;

    await fetch(`${API}/push/subscribe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId, subscription: sub.toJSON() }),
    });
  } catch (err) {
    if (typeof console !== 'undefined' && console.warn) {
      console.warn('pushsubscriptionchange failed', err);
    }
  }
}

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(onSubscriptionChange(event));
});
