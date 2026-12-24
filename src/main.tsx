import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { loadSession } from './lib/auth';
import { isAccountDeleted, isSigningOut, pendingWipes } from './lib/session';
import { preloadLaunchData } from './lib/store';
import './styles/tokens.css';
import './styles/base.css';
import './styles/app.css';
import './styles/account.css';

// If a long-lived tab tries to load a lazy chunk after multiple deploys purged its old hash,
// reload to pick up the current deployment (throttled to at most once per 10 s, skipped offline or
// if sessionStorage can't record the timestamp so it can never reload-loop).
window.addEventListener('vite:preloadError', () => {
  if (navigator.onLine === false) return;
  const key = 'medtracker.chunkReloadAt';
  const now = Date.now();
  try {
    const prev = Number(sessionStorage.getItem(key) || '0');
    if (prev > 0 && now - prev < 10_000) return;
    sessionStorage.setItem(key, String(now));
  } catch {
    return;
  }
  location.reload();
});

// Returning sessions (both guests and unlocked Google accounts) start reading local IndexedDB
// before React mounts. index.html has already painted the themed topbar, greeting, date, and
// "Loading…" spinner, so letting local preload finish (up to 1200 ms; fast devices settle in
// 5–15 ms and mount immediately) prevents slow/cold mobile CPUs from burning 2–3 redundant
// React renders and competing sync/WebLock work before medications are ready.
const LAUNCH_PRELOAD_WAIT_MS = 1200;

const saved = loadSession();
const canPreload =
  saved && !isSigningOut(saved.id) && !isAccountDeleted(saved.id) && !pendingWipes().includes(saved.id);
const syncUid =
  canPreload && saved.provider === 'google' && saved.id.startsWith('firebase:')
    ? saved.id.slice('firebase:'.length)
    : undefined;

const mount = () => {
  createRoot(document.getElementById('root')!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
};

if (canPreload) {
  const ready = preloadLaunchData(saved.id, syncUid);
  let mounted = false;
  const go = () => {
    if (mounted) return;
    mounted = true;
    mount();
  };
  const timer = setTimeout(go, LAUNCH_PRELOAD_WAIT_MS);
  void ready.finally(() => {
    clearTimeout(timer);
    go();
  });
} else {
  // Release any unused warm IndexedDB handles if the session wasn't eligible for launch preload.
  const w = (window as unknown as { __doselyWarm?: { data?: { promise: Promise<IDBDatabase> }; keys?: { promise: Promise<IDBDatabase> } } }).__doselyWarm;
  if (w) {
    delete (window as unknown as { __doselyWarm?: unknown }).__doselyWarm;
    void w.data?.promise.then((db) => db.close()).catch(() => {});
    void w.keys?.promise.then((db) => db.close()).catch(() => {});
  }
  mount();
}

// (Loaded after the app, which doesn't need it to start.)
void import('./lib/scrollbar').then((m) => m.startScrollbar()).catch(() => {});

// One-time cleanup of the retired startup-diagnostics keys (removed Dec 2026). Runs after launch so
// it never delays first paint; safe to delete this block once installs have opened a newer version.
setTimeout(() => {
  try {
    for (const key of [
      'medtracker.bootLog',
      'medtracker.bootLog.cur',
      'medtracker.bootLog.autoSend',
      'medtracker.bootLog.badge',
      'medtracker.lastHiddenAt',
      'medtracker.lastExit',
    ]) {
      localStorage.removeItem(key);
    }
  } catch {
    /* storage unavailable: nothing to clean */
  }
}, 5000);
