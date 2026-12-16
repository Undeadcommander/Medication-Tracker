// Local cache for the signed-in Google account's profile photo so repeat opens (including cold
// iOS launches and offline opens) paint the avatar in 0 ms with zero cross-origin round-trip.
// Cleared immediately on sign-out / account deletion via clearSession() and leftover cleanup.
import { SESSION_KEY } from './session';

const AVATAR_KEY = 'medtracker.avatar';
const MAX_RAW_BLOB_BYTES = 24_000;
const MAX_DATA_URL_CHARS = 36_000;
const TARGET_PX = 128;

interface CachedAvatar {
  userId: string;
  url: string;
  dataUrl: string;
}

interface StoredSession {
  id?: string;
  provider?: string;
  picture?: string;
}

let memoryCache: CachedAvatar | null | undefined;
let clearEpoch = 0;
const inFlight = new Map<string, Promise<string | null>>();
/** URLs whose CORS fetch / conversion failed while online, so we don't retry on every menu open. */
const failedUrls = new Set<string>();

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
  window.addEventListener('storage', (e) => {
    if (e.key === AVATAR_KEY || e.key === null) {
      memoryCache = undefined;
      failedUrls.clear();
    }
  });
}

function photoBase(url: string): string {
  return url.replace(/=s\d+(?:-c)?$/, '');
}

/** Matches `AVATAR_CACHE` in public/sw.js (`dosely-avatar-${SCOPE_URL.pathname}`), including relative BASE_URLs. */
export function avatarCacheName(baseUrl = import.meta.env.BASE_URL || '/', pageHref?: string): string {
  const origin = pageHref ?? (typeof location !== 'undefined' ? location.href : 'https://localhost/');
  try {
    const pathname = new URL(baseUrl, origin).pathname.replace(/\/?$/, '/');
    return `dosely-avatar-${pathname}`;
  } catch {
    return `dosely-avatar-${baseUrl.replace(/\/?$/, '/')}`;
  }
}

function readCurrentSession(): StoredSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    return raw ? (JSON.parse(raw) as StoredSession | null) : null;
  } catch {
    return null;
  }
}

function readStored(): CachedAvatar | null {
  if (memoryCache !== undefined) return memoryCache;
  try {
    const raw = localStorage.getItem(AVATAR_KEY);
    if (!raw) return (memoryCache = null);
    const parsed = JSON.parse(raw) as Partial<CachedAvatar> | null;
    if (
      parsed &&
      typeof parsed.userId === 'string' &&
      parsed.userId.length > 0 &&
      typeof parsed.url === 'string' &&
      typeof parsed.dataUrl === 'string' &&
      parsed.dataUrl.startsWith('data:image/') &&
      parsed.dataUrl.length <= MAX_DATA_URL_CHARS
    ) {
      return (memoryCache = { userId: parsed.userId, url: parsed.url, dataUrl: parsed.dataUrl });
    }
  } catch {
    /* storage unavailable or corrupt */
  }
  return (memoryCache = null);
}

/** Synchronously returns a cached data: URL for `(userId, url)` if available, else null. */
export function readCachedAvatar(userId: string | undefined, url: string | undefined): string | null {
  if (!userId || !url) return null;
  const cached = readStored();
  return cached && cached.userId === userId && cached.url === url ? cached.dataUrl : null;
}

function storeAvatar(userId: string, url: string, dataUrl: string): string | null {
  if (!dataUrl.startsWith('data:image/') || dataUrl.length > MAX_DATA_URL_CHARS) return null;
  memoryCache = { userId, url, dataUrl };
  try {
    localStorage.setItem(AVATAR_KEY, JSON.stringify(memoryCache));
  } catch {
    /* storage full or unavailable: keep in-memory for this tab */
  }
  return dataUrl;
}

function blobToDataUrl(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => resolve(null);
    reader.readAsDataURL(blob);
  });
}

async function downscaleToDataUrl(blob: Blob): Promise<string | null> {
  if (typeof document === 'undefined' || typeof createImageBitmap !== 'function') return null;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = TARGET_PX;
    canvas.height = TARGET_PX;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, TARGET_PX, TARGET_PX);
    const webp = canvas.toDataURL('image/webp', 0.82);
    if (webp.startsWith('data:image/webp') && webp.length <= MAX_DATA_URL_CHARS) return webp;
    const jpeg = canvas.toDataURL('image/jpeg', 0.82);
    return jpeg.length <= MAX_DATA_URL_CHARS ? jpeg : null;
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

function noteFailure(url: string): void {
  // Remember failures while online (e.g. CORS blocked or unconvertible format) so repeated
  // AccountMenu mounts don't re-fetch; skip blacklisting when offline so reconnect can warm it.
  if (typeof navigator === 'undefined' || navigator.onLine !== false) {
    failedUrls.add(url);
  }
}

/**
 * Fetches `url` via anonymous CORS (lh3.googleusercontent.com serves Access-Control-Allow-Origin: *)
 * and caches a compact data: URL in localStorage for instant 0 ms rendering on future launches.
 * Fails silently if CORS is blocked or offline (the normal <img> + SW cache still handles it).
 */
export function warmCachedAvatar(userId: string, url: string): Promise<string | null> {
  const existing = readCachedAvatar(userId, url);
  if (existing) return Promise.resolve(existing);
  if (failedUrls.has(url)) return Promise.resolve(null);
  const key = `${userId}\0${url}`;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const epoch = clearEpoch;
  const run = (async () => {
    try {
      if (typeof fetch !== 'function' || typeof FileReader === 'undefined') return null;
      const res = await fetch(url, { mode: 'cors', credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!res.ok) {
        noteFailure(url);
        return null;
      }
      const blob = await res.blob();
      if (!blob.type.startsWith('image/')) {
        noteFailure(url);
        return null;
      }
      const dataUrl = blob.size <= MAX_RAW_BLOB_BYTES ? await blobToDataUrl(blob) : await downscaleToDataUrl(blob);
      if (!dataUrl) {
        noteFailure(url);
        return null;
      }
      if (epoch !== clearEpoch) return null;
      // Don't write back if the user signed out or switched accounts (even to one without a photo)
      // while the fetch was in flight.
      const sess = readCurrentSession();
      if (!sess || sess.provider !== 'google' || sess.id !== userId) return null;
      if (!sess.picture || photoBase(sess.picture) !== photoBase(url)) return null;
      return storeAvatar(userId, url, dataUrl);
    } catch {
      noteFailure(url);
      return null;
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, run);
  return run;
}

/** Evict a single broken URL (e.g. a cached opaque 429) from the SW avatar cache so the next open retries. */
export function evictAvatarSwEntry(url: string): void {
  if (typeof caches === 'undefined') return;
  void caches
    .open(avatarCacheName())
    .then((c) => c.delete(url))
    .catch(() => {});
}

/**
 * Remove cached profile photo from memory, localStorage, and the deployment's SW avatar cache.
 * When `onlyUserId` is given (interrupted sign-out/deletion cleanup), leaves another currently
 * signed-in user's cached avatar intact.
 */
export function clearCachedAvatar(onlyUserId?: string): void {
  if (onlyUserId) {
    const sess = readCurrentSession();
    if (sess && sess.provider === 'google' && sess.id && sess.id !== onlyUserId) {
      // Another Google account is now active; only remove a stale entry if it belongs to onlyUserId.
      const cached = readStored();
      if (cached && cached.userId === onlyUserId) {
        memoryCache = null;
        try {
          localStorage.removeItem(AVATAR_KEY);
        } catch {
          /* ignore */
        }
      }
      return;
    }
  }
  clearEpoch += 1;
  memoryCache = null;
  inFlight.clear();
  failedUrls.clear();
  try {
    localStorage.removeItem(AVATAR_KEY);
  } catch {
    /* ignore */
  }
  if (typeof caches !== 'undefined') {
    void caches.delete(avatarCacheName()).catch(() => {});
  }
}
