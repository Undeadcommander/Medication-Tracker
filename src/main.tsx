import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { loadSession } from './lib/auth';
import { isAccountDeleted, isSigningOut, pendingWipes } from './lib/session';
import { preloadLaunchData } from './lib/store';
import './styles/tokens.css';
import './styles/base.css';
import './styles/app.css';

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
// before React mounts. index.html has already painted the themed topbar, greeting and date, so
// waiting briefly (up to 80 ms; local IDB typically settles in 5–15 ms) lets React's very first
// render paint real medications with zero "Checking cloud sync…" or "Loading…" flash.
const LAUNCH_PRELOAD_WAIT_MS = 80;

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
  mount();
}
