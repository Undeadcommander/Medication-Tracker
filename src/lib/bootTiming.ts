// TEMP_BOOT_LOG: Temporary verbose on-device startup & background-resume diagnostics.
// Auto-logs every launch + background/resume transition to localStorage so iOS Home Screen PWA
// blank-screen delays can be diagnosed without DevTools. Zero PII (no emails, UIDs, photo IDs,
// or medication names/counts). Current launch writes only a tiny ~2 KB key (`medtracker.bootLog.cur`)
// on hide/resume and folds into the 100-entry history (`medtracker.bootLog`) at most once per launch.
// To remove cleanly later: grep for `TEMP_BOOT_LOG`, delete bootTiming.ts / bootTiming.test.ts /
// BootLogPanel.tsx, and run a one-time localStorage.removeItem for the 4 diagnostic keys.
const BUILD_ID: string = (import.meta.env.VITE_BUILD_ID ?? '').slice(0, 7) || 'dev';

const LOG_KEY = 'medtracker.bootLog';
const CUR_KEY = 'medtracker.bootLog.cur';
const LAST_HIDDEN_KEY = 'medtracker.lastHiddenAt';
const LAST_EXIT_KEY = 'medtracker.lastExit';
const MAX_ENTRIES = 100;
/** Cap serialized history size (~350 KB, <7% of Safari's 5 MB localStorage) so diagnostics never starve app keys. */
const MAX_LOG_CHARS = 350_000;
const MAX_EVENTS = 16;
const MAX_ERRORS = 5;

interface BootSeed {
  scriptMs?: number;
  rafMs?: number | null;
  timeOrigin?: number;
  lastHiddenAt?: number;
  lastExit?: string;
  visAtBoot?: string;
}

interface WarmHandles {
  data?: { promise?: Promise<unknown> };
  keys?: { promise?: Promise<unknown> };
}

interface ResourceSummary {
  name: string;
  start: number;
  dur: number;
  ttfb: number | null;
  xfer: number | null;
  proto: string;
}

interface SwDiag {
  ctrl: string;
  ctrlHasApi: boolean;
  regActive: string;
  regWaiting: string;
  regInstalling: string;
  navPreload: string;
  caches: string[];
  htmlCached: boolean | null;
  shellEntries: number | null;
}

export interface BootEntry {
  id: string;
  at: string;
  build: string;
  standalone: boolean;
  displayMode: string;
  online: boolean;
  visAtBoot: string;
  ua: string;
  provider: string;
  e2ee: string;
  bgGapSec: number | null;
  prevExit: string;
  navType: string;
  redirects: number;
  proto: string;
  xfer: number | null;
  encBytes: number | null;
  decBytes: number | null;
  swBoot: number | null;
  dns: number | null;
  tcp: number | null;
  tls: number | null;
  swWait: number | null;
  ttfb: number | null;
  htmlDl: number | null;
  respEnd: number | null;
  domInt: number | null;
  dcl: number | null;
  loadEnd: number | null;
  fcpMs: number | null;
  rafMs: number | null;
  scriptMs: number | null;
  entryMs: number | null;
  warmDataMs: number | null;
  warmKeysMs: number | null;
  keysMs: number | null;
  preloadEndMs: number | null;
  preloadTimedOut: boolean;
  mountMs: number | null;
  medsMs: number | null;
  hydrated: boolean | null;
  sw: SwDiag | null;
  resources: ResourceSummary[];
  events: string[];
  errors: string[];
}

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function' ? Math.round(performance.now()) : 0;
}

function readSeed(): BootSeed {
  if (typeof window === 'undefined') return {};
  const seed = (window as unknown as { __doselyPerf?: BootSeed }).__doselyPerf;
  return seed && typeof seed === 'object' ? seed : {};
}

function shortUa(): string {
  if (typeof navigator === 'undefined') return '-';
  const ua = navigator.userAgent || '';
  const ios = /OS (\d+[_.\d]*)/.exec(ua)?.[1]?.replace(/_/g, '.');
  const ver = /Version\/(\d+[.\d]*)/.exec(ua)?.[1];
  const crios = /CriOS\/(\d+)/.exec(ua)?.[1];
  const chrome = /Chrome\/(\d+)/.exec(ua)?.[1];
  const edg = /Edg\/(\d+)/.exec(ua)?.[1];
  const parts: string[] = [];
  if (/iPhone/.test(ua)) parts.push('iPhone');
  else if (/iPad/.test(ua)) parts.push('iPad');
  else if (/Android/.test(ua)) parts.push('Android');
  else if (/Windows/.test(ua)) parts.push('Win');
  else if (/Mac OS X/.test(ua)) parts.push('Mac');
  if (ios) parts.push(`iOS/${ios}`);
  if (ver) parts.push(`Safari/${ver}`);
  if (crios) parts.push(`CriOS/${crios}`);
  if (edg) parts.push(`Edg/${edg}`);
  else if (chrome) parts.push(`Chrome/${chrome}`);
  return parts.join(' ') || ua.slice(0, 40) || '-';
}

function displayMode(): string {
  if (typeof window === 'undefined') return 'unknown';
  try {
    if ((navigator as Navigator & { standalone?: boolean }).standalone === true) return 'ios-standalone';
    if (window.matchMedia?.('(display-mode: standalone)').matches) return 'standalone';
    if (window.matchMedia?.('(display-mode: minimal-ui)').matches) return 'minimal-ui';
    if (window.matchMedia?.('(display-mode: fullscreen)').matches) return 'fullscreen';
    return 'browser';
  } catch {
    return 'unknown';
  }
}

function readSessionMeta(): { provider: string; e2ee: string } {
  try {
    const raw = localStorage.getItem('medtracker.session');
    if (!raw) return { provider: 'none', e2ee: '-' };
    const s = JSON.parse(raw) as { provider?: string; id?: string } | null;
    const provider = s?.provider || 'unknown';
    if (provider === 'google' && typeof s?.id === 'string' && s.id.startsWith('firebase:')) {
      const uid = s.id.slice('firebase:'.length);
      const m = localStorage.getItem(`medtracker.e2ee.${uid}`);
      return { provider, e2ee: m === '1' ? 'on' : m === '0' ? 'off' : 'unknown' };
    }
    return { provider, e2ee: '-' };
  } catch {
    return { provider: 'unknown', e2ee: '-' };
  }
}

function makeEntry(): BootEntry {
  const seed = readSeed();
  const rawOrigin =
    typeof seed.timeOrigin === 'number' && Number.isFinite(seed.timeOrigin) && seed.timeOrigin > 0
      ? seed.timeOrigin
      : typeof performance !== 'undefined' && typeof performance.timeOrigin === 'number' && Number.isFinite(performance.timeOrigin)
        ? Math.round(performance.timeOrigin)
        : Date.now();
  const origin = Number.isFinite(rawOrigin) && rawOrigin > 0 ? rawOrigin : Date.now();
  const lastHiddenAt = typeof seed.lastHiddenAt === 'number' && Number.isFinite(seed.lastHiddenAt) ? seed.lastHiddenAt : 0;
  const bgGapSec = lastHiddenAt > 0 ? Math.max(0, Math.round((origin - lastHiddenAt) / 1000)) : null;
  const mode = displayMode();
  const sess = readSessionMeta();
  let atIso = '';
  try {
    atIso = new Date(origin).toISOString();
  } catch {
    atIso = new Date().toISOString();
  }
  return {
    id: `${origin}-${Math.random().toString(36).slice(2, 6)}`,
    at: atIso,
    build: BUILD_ID,
    standalone: mode === 'ios-standalone' || mode === 'standalone',
    displayMode: mode,
    online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    visAtBoot: seed.visAtBoot || (typeof document !== 'undefined' ? document.visibilityState : ''),
    ua: shortUa(),
    provider: sess.provider,
    e2ee: sess.e2ee,
    bgGapSec,
    prevExit: seed.lastExit || '-',
    navType: '-',
    redirects: 0,
    proto: '-',
    xfer: null,
    encBytes: null,
    decBytes: null,
    swBoot: null,
    dns: null,
    tcp: null,
    tls: null,
    swWait: null,
    ttfb: null,
    htmlDl: null,
    respEnd: null,
    domInt: null,
    dcl: null,
    loadEnd: null,
    fcpMs: null,
    rafMs: typeof seed.rafMs === 'number' ? seed.rafMs : null,
    scriptMs: typeof seed.scriptMs === 'number' ? seed.scriptMs : null,
    entryMs: null,
    warmDataMs: null,
    warmKeysMs: null,
    keysMs: null,
    preloadEndMs: null,
    preloadTimedOut: false,
    mountMs: null,
    medsMs: null,
    hydrated: null,
    sw: null,
    resources: [],
    events: [],
    errors: [],
  };
}

let current: BootEntry = makeEntry();
let hiddenAt = 0;
let lastHiddenPersistMs = 0;
let dirty = true;
let foldedPrevious = false;
let cleared = false;
let listenersAttached = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let swProbeStarted = false;
/** Cached total launch count so AccountMenu renders never re-parse localStorage. */
let cachedCount: number | null = null;

/** Delta for optional phases where 0 means "not applicable" (DNS, TCP, TLS, SW boot). */
function nonzeroDelta(end: number | undefined, start: number | undefined): number | null {
  if (typeof end !== 'number' || typeof start !== 'number' || end <= 0 || start <= 0 || end < start) return null;
  return Math.round(end - start);
}

/** Delta where a 0ms startTime/fetchStart is valid (instant SW/cache response). */
function spanDelta(end: number | undefined, start: number | undefined): number | null {
  if (typeof end !== 'number' || typeof start !== 'number' || end < 0 || start < 0 || end < start) return null;
  return Math.round(end - start);
}

function roundOrNull(v: number | undefined): number | null {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.round(v) : null;
}

/** Same-origin asset basename, or hostname only for cross-origin URLs (never logs photo IDs or query strings). */
function resourceLabel(url: string): string {
  try {
    const u = new URL(url, typeof location !== 'undefined' ? location.href : 'https://localhost/');
    const sameOrigin = typeof location !== 'undefined' && u.origin === location.origin;
    if (!sameOrigin) return (u.hostname || 'external').slice(0, 48);
    const path = u.pathname.split('/').filter(Boolean).pop() || '/';
    return path.slice(0, 48);
  } catch {
    return 'resource';
  }
}

function capturePerformanceSnapshot(): void {
  const seed = readSeed();
  if (current.rafMs === null && typeof seed.rafMs === 'number') current.rafMs = seed.rafMs;
  if (typeof performance === 'undefined') return;
  try {
    const nav = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (nav) {
      current.navType = nav.type || '-';
      current.redirects = nav.redirectCount || 0;
      current.proto = nav.nextHopProtocol || '-';
      current.xfer = typeof nav.transferSize === 'number' ? nav.transferSize : null;
      current.encBytes = typeof nav.encodedBodySize === 'number' ? nav.encodedBodySize : null;
      current.decBytes = typeof nav.decodedBodySize === 'number' ? nav.decodedBodySize : null;
      current.swBoot = nav.workerStart > 0 ? nonzeroDelta(nav.fetchStart, nav.workerStart) : null;
      current.dns = nonzeroDelta(nav.domainLookupEnd, nav.domainLookupStart);
      current.tcp = nonzeroDelta(nav.connectEnd, nav.connectStart);
      current.tls = nav.secureConnectionStart > 0 ? nonzeroDelta(nav.connectEnd, nav.secureConnectionStart) : null;
      current.swWait = nav.responseStart > 0 ? spanDelta(nav.responseStart, nav.fetchStart >= 0 ? nav.fetchStart : nav.startTime) : null;
      current.ttfb = nav.responseStart > 0 ? spanDelta(nav.responseStart, nav.requestStart > 0 ? nav.requestStart : nav.fetchStart) : null;
      current.htmlDl = nav.responseStart > 0 && nav.responseEnd > 0 ? spanDelta(nav.responseEnd, nav.responseStart) : null;
      current.respEnd = roundOrNull(nav.responseEnd);
      current.domInt = roundOrNull(nav.domInteractive);
      current.dcl = roundOrNull(nav.domContentLoadedEventEnd);
      current.loadEnd = roundOrNull(nav.loadEventEnd);
    }
  } catch {
    /* ignore */
  }
  if (current.fcpMs === null) {
    try {
      const fcp = performance.getEntriesByName?.('first-contentful-paint')[0];
      if (fcp) current.fcpMs = Math.round(fcp.startTime);
    } catch {
      /* ignore */
    }
  }
  try {
    const res = (performance.getEntriesByType?.('resource') ?? []) as PerformanceResourceTiming[];
    current.resources = res
      .filter((r) => r.startTime <= 4000 && typeof r.name === 'string' && !r.name.startsWith('data:') && !r.name.startsWith('blob:'))
      .slice(0, 12)
      .map((r) => ({
        name: resourceLabel(r.name),
        start: Math.round(r.startTime),
        dur: Math.round(r.duration),
        ttfb: r.responseStart > 0 ? spanDelta(r.responseStart, r.fetchStart >= 0 ? r.fetchStart : r.startTime) : null,
        xfer: typeof r.transferSize === 'number' ? r.transferSize : null,
        proto: r.nextHopProtocol || '-',
      }));
  } catch {
    /* ignore */
  }
}

function isBootEntry(x: unknown): x is BootEntry {
  return Boolean(x && typeof x === 'object' && typeof (x as BootEntry).id === 'string');
}

function readHistory(): BootEntry[] {
  try {
    const raw = localStorage.getItem(LOG_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter(isBootEntry) : [];
  } catch {
    return [];
  }
}

function readCurEntry(): BootEntry | null {
  try {
    const raw = localStorage.getItem(CUR_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return isBootEntry(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeHistory(list: BootEntry[]): number {
  while (list.length > MAX_ENTRIES) list.shift();
  // Respect both entry cap and byte cap, and drop oldest entries on QuotaExceededError so
  // temporary logging can never throw or crowd out real app storage keys.
  while (list.length > 0) {
    const json = JSON.stringify(list);
    if (json.length > MAX_LOG_CHARS && list.length > 1) {
      list.shift();
      continue;
    }
    try {
      localStorage.setItem(LOG_KEY, json);
      return list.length;
    } catch {
      if (list.length <= 1) return 0;
      list.splice(0, Math.max(1, Math.floor(list.length / 2)));
    }
  }
  return 0;
}

/**
 * Fold the previous launch's ~2 KB CUR_KEY into the 100-entry history at most once per launch.
 * Subsequent hides/resumes only rewrite the tiny 2 KB CUR_KEY — never parsing or re-serializing 100 entries.
 */
function foldPreviousIntoHistory(): void {
  if (foldedPrevious) return;
  foldedPrevious = true;
  try {
    const prev = readCurEntry();
    const history = readHistory();
    if (prev && prev.id !== current.id) {
      const next = history.filter((e) => e.id !== prev.id);
      next.push(prev);
      const count = writeHistory(next);
      cachedCount = Math.min(MAX_ENTRIES, count + 1);
    } else {
      cachedCount = Math.min(MAX_ENTRIES, history.filter((e) => e.id !== current.id).length + 1);
    }
  } catch {
    /* storage unavailable */
  }
}

/** All recorded launches in chronological order (history + current launch if not cleared). */
export function readBootLog(): BootEntry[] {
  const history = readHistory();
  const cur = readCurEntry();
  const out = cur ? [...history.filter((e) => e.id !== cur.id), cur] : history;
  return out.slice(-MAX_ENTRIES);
}

/** Persist ONLY the tiny (~2 KB) current launch entry (folding the previous launch once on first write). */
function saveCurrentEntry(force = false): void {
  if (cleared && !force) return;
  if (!force && !dirty) return;
  try {
    foldPreviousIntoHistory();
    capturePerformanceSnapshot();
    const json = JSON.stringify(current);
    try {
      localStorage.setItem(CUR_KEY, json);
    } catch {
      // Tight quota: trim history once and retry storing the small current entry.
      const history = readHistory();
      if (history.length > 1) {
        writeHistory(history.slice(Math.max(1, Math.floor(history.length / 2))));
        try {
          localStorage.setItem(CUR_KEY, json);
        } catch {
          /* give up silently */
        }
      }
    }
    cleared = false;
    dirty = false;
  } catch {
    /* storage unavailable */
  }
}

function scheduleSave(delayMs = 1500): void {
  if (cleared) return;
  dirty = true;
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = setTimeout(() => {
    flushTimer = null;
    saveCurrentEntry();
  }, delayMs);
}

async function probeServiceWorkerAndCaches(): Promise<void> {
  if (swProbeStarted || cleared) return;
  swProbeStarted = true;
  const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
  const ctrl = sw?.controller;
  const baseUrl = import.meta.env.BASE_URL || '/';
  const diag: SwDiag = {
    ctrl: ctrl ? ctrl.state : 'none',
    ctrlHasApi: Boolean(ctrl?.scriptURL && ctrl.scriptURL.includes('api=')),
    regActive: '-',
    regWaiting: '-',
    regInstalling: '-',
    navPreload: '-',
    caches: [],
    htmlCached: null,
    shellEntries: null,
  };
  try {
    const reg = await sw?.getRegistration?.(baseUrl);
    if (reg) {
      diag.regActive = reg.active?.state ?? 'none';
      diag.regWaiting = reg.waiting?.state ?? 'none';
      diag.regInstalling = reg.installing?.state ?? 'none';
      if (reg.navigationPreload?.getState) {
        const np = await reg.navigationPreload.getState().catch(() => null);
        if (np) diag.navPreload = np.enabled ? 'on' : 'off';
      }
    }
  } catch {
    /* ignore */
  }
  try {
    if (typeof caches !== 'undefined') {
      const keys = await caches.keys();
      const scope = typeof location !== 'undefined' ? new URL(baseUrl, location.href) : null;
      const scopePath = scope ? scope.pathname.replace(/\/?$/, '/') : '/';
      const prefix = `dosely-shell-${scopePath}-`;
      const relevant = keys.filter((k) => k.startsWith(prefix) || k.startsWith(`dosely-avatar-${scopePath}`));
      diag.caches = relevant.length ? relevant : keys;
      const shellKey = [...keys].reverse().find((k) => k.startsWith(prefix));
      if (shellKey) {
        const c = await caches.open(shellKey);
        const [hit, all] = await Promise.all([
          scope ? c.match(scope.href).catch(() => undefined) : Promise.resolve(undefined),
          c.keys().catch(() => []),
        ]);
        diag.htmlCached = Boolean(hit);
        diag.shellEntries = all.length;
      }
    }
  } catch {
    /* ignore */
  }
  if (cleared) return;
  current.sw = diag;
  dirty = true;
  saveCurrentEntry();
}

function pushEvent(label: string): void {
  if (cleared) return;
  if (current.events.length >= MAX_EVENTS) current.events.shift();
  current.events.push(label);
  dirty = true;
}

function pushError(kind: string, msg: string): void {
  if (cleared || current.errors.length >= MAX_ERRORS) return;
  const clean = msg.replace(/\S+@\S+\.\S+/g, '[email]').slice(0, 80);
  current.errors.push(`${kind}@${nowMs()}ms:${clean}`);
  scheduleSave(400);
}

function persistHidden(reason: string): void {
  if (cleared) return;
  const ts = Date.now();
  // pagehide and visibilitychange:hidden often fire 1ms apart on navigation/suspension; coalesce so we
  // write the tiny 2 KB CUR_KEY at most once during iOS's suspension grace period.
  if (lastHiddenPersistMs > 0 && ts - lastHiddenPersistMs < 250) {
    if (reason.startsWith('pagehide')) {
      try {
        localStorage.setItem(LAST_EXIT_KEY, reason);
      } catch {
        /* ignore */
      }
    }
    return;
  }
  lastHiddenPersistMs = ts;
  hiddenAt = ts;
  try {
    localStorage.setItem(LAST_HIDDEN_KEY, String(ts));
    localStorage.setItem(LAST_EXIT_KEY, reason);
  } catch {
    /* ignore */
  }
  pushEvent(`${reason}@${Math.round(nowMs() / 1000)}s`);
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  saveCurrentEntry();
}

function observeWarmHandles(): void {
  if (typeof window === 'undefined') return;
  const warm = (window as unknown as { __doselyWarm?: WarmHandles }).__doselyWarm;
  if (!warm) return;
  void warm.data?.promise?.then(
    () => {
      if (current.warmDataMs === null) {
        current.warmDataMs = nowMs();
        dirty = true;
      }
    },
    () => {},
  );
  void warm.keys?.promise?.then(
    () => {
      if (current.warmKeysMs === null) {
        current.warmKeysMs = nowMs();
        dirty = true;
      }
    },
    () => {},
  );
}

function observePaint(): void {
  if (typeof performance !== 'undefined') {
    try {
      const existing = performance.getEntriesByName?.('first-contentful-paint')[0];
      if (existing) {
        current.fcpMs = Math.round(existing.startTime);
        return;
      }
    } catch {
      /* ignore */
    }
  }
  if (typeof PerformanceObserver === 'undefined') return;
  try {
    const po = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.name === 'first-contentful-paint' && current.fcpMs === null) {
          current.fcpMs = Math.round(entry.startTime);
          dirty = true;
          po.disconnect();
        }
      }
    });
    po.observe({ type: 'paint', buffered: true });
  } catch {
    /* ignore */
  }
}

function attachLifecycleListeners(): void {
  if (listenersAttached || typeof window === 'undefined' || typeof document === 'undefined') return;
  listenersAttached = true;
  observeWarmHandles();
  observePaint();
  const recordResume = (kind: string) => {
    if (cleared) return;
    const t0 = nowMs();
    const gap = hiddenAt > 0 ? Math.max(0, Math.round((Date.now() - hiddenAt) / 1000)) : null;
    hiddenAt = 0;
    const rootKids = document.getElementById?.('root')?.childNodes?.length ?? -1;
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const paint = Math.max(0, nowMs() - t0);
        pushEvent(`${kind}@${Math.round(t0 / 1000)}s(gap=${gap ?? '-'}s,raf=${paint}ms,kids=${rootKids})`);
        scheduleSave(400);
      });
    } else {
      pushEvent(`${kind}@${Math.round(t0 / 1000)}s(gap=${gap ?? '-'}s,kids=${rootKids})`);
      scheduleSave(400);
    }
  };
  document.addEventListener?.('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistHidden('hide');
    else if (document.visibilityState === 'visible') recordResume('vis');
  });
  window.addEventListener?.('pagehide', (e: Event) => {
    persistHidden((e as PageTransitionEvent).persisted ? 'pagehide-bf' : 'pagehide');
  });
  window.addEventListener?.('pageshow', (e: Event) => {
    if ((e as PageTransitionEvent).persisted) recordResume('pageshow-bf');
  });
  window.addEventListener?.('load', () => {
    setTimeout(() => void probeServiceWorkerAndCaches(), 1500);
  });
  window.addEventListener?.('error', (e: Event) => {
    const msg = (e as ErrorEvent).message || 'error';
    pushError('err', msg);
  });
  window.addEventListener?.('unhandledrejection', (e: Event) => {
    const reason = (e as PromiseRejectionEvent).reason;
    pushError('rej', reason instanceof Error ? reason.message : String(reason ?? 'rejected'));
  });
  // Single consolidated post-boot save + SW/cache probe (also covers cases where load already fired).
  setTimeout(() => {
    if (cleared) return;
    if (!swProbeStarted) void probeServiceWorkerAndCaches();
    else saveCurrentEntry();
  }, 2000);
  const w = window as unknown as { __doselyBootLog?: () => string; __doselyClearBootLog?: () => void };
  w.__doselyBootLog = formatBootLog;
  w.__doselyClearBootLog = clearBootLog;
}

export function noteMainStart(): void {
  try {
    attachLifecycleListeners();
    if (current.entryMs === null) {
      current.entryMs = nowMs();
      dirty = true;
    }
  } catch {
    /* diagnostics must never affect boot */
  }
}

export function noteKeysLoaded(): void {
  try {
    if (current.keysMs === null) {
      current.keysMs = nowMs();
      dirty = true;
    }
  } catch {
    /* ignore */
  }
}

export function notePreloadDone(timedOut: boolean): void {
  try {
    if (current.preloadEndMs === null) {
      current.preloadEndMs = nowMs();
      current.preloadTimedOut = timedOut;
      dirty = true;
    }
  } catch {
    /* ignore */
  }
}

export function noteReactMount(): void {
  try {
    if (current.mountMs === null) {
      current.mountMs = nowMs();
      dirty = true;
    }
  } catch {
    /* ignore */
  }
}

export function noteMedsLoaded(hydrated: boolean): void {
  try {
    if (current.hydrated === null) current.hydrated = hydrated;
    if (current.medsMs === null) {
      current.medsMs = nowMs();
      dirty = true;
      // Ensure slow launches (>2s) still persist medsMs promptly into the small CUR_KEY.
      if (listenersAttached) scheduleSave(400);
    }
  } catch {
    /* ignore */
  }
}

/** Remove every diagnostic key from this device and stop persisting this session's pre-clear data. */
export function clearBootLog(): void {
  cleared = true;
  foldedPrevious = true;
  dirty = false;
  cachedCount = 0;
  current.provider = 'none';
  current.e2ee = '-';
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
  }
  try {
    localStorage.removeItem(LOG_KEY);
    localStorage.removeItem(CUR_KEY);
    localStorage.removeItem(LAST_HIDDEN_KEY);
    localStorage.removeItem(LAST_EXIT_KEY);
  } catch {
    /* ignore */
  }
}

const fmtMs = (v: number | null | undefined) => (typeof v === 'number' && Number.isFinite(v) ? `${v}ms` : '-');
const fmtBytes = (n: number | null | undefined) =>
  typeof n !== 'number' || !Number.isFinite(n) ? '-' : n === 0 ? '0B' : n >= 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}B`;

function formatEntry(e: BootEntry, index: number, total: number): string {
  const lines = [
    `#${total - index} ${e.at || '-'} | ${e.build || '-'} | ${e.displayMode || '-'} | ${e.ua || '-'}`,
    `  env: online=${e.online ? 'y' : 'n'} vis=${e.visAtBoot || '-'} acct=${e.provider || '-'}(e2ee:${e.e2ee || '-'}) bg=${typeof e.bgGapSec === 'number' ? `${e.bgGapSec}s` : 'fresh'} prevExit=${e.prevExit || '-'}`,
    `  nav(${e.navType || '-'}, redir=${e.redirects ?? 0}): proto=${e.proto || '-'} xfer=${fmtBytes(e.xfer)} enc=${fmtBytes(e.encBytes)} dec=${fmtBytes(e.decBytes)}`,
    `  net: swBoot=${fmtMs(e.swBoot)} dns=${fmtMs(e.dns)} tcp=${fmtMs(e.tcp)} tls=${fmtMs(e.tls)} swWait=${fmtMs(e.swWait)} ttfb=${fmtMs(e.ttfb)} dl=${fmtMs(e.htmlDl)} respEnd=${fmtMs(e.respEnd)} dom=${fmtMs(e.domInt)} dcl=${fmtMs(e.dcl)} load=${fmtMs(e.loadEnd)}`,
    `  paint: fcp=${fmtMs(e.fcpMs)} raf=${fmtMs(e.rafMs)} script=${fmtMs(e.scriptMs)} entry=${fmtMs(e.entryMs)}`,
    `  load: warmData=${fmtMs(e.warmDataMs)} warmKeys=${fmtMs(e.warmKeysMs)} keys=${fmtMs(e.keysMs)} preload=${fmtMs(e.preloadEndMs)}${e.preloadTimedOut ? '(TIMEOUT)' : ''} mount=${fmtMs(e.mountMs)} meds=${fmtMs(e.medsMs)} hydrated=${e.hydrated === null || e.hydrated === undefined ? '-' : e.hydrated ? 'y' : 'n'}`,
  ];
  if (e.sw && typeof e.sw === 'object') {
    const cachesList = Array.isArray(e.sw.caches) ? e.sw.caches.join(',') : '';
    lines.push(
      `  sw: ctrl=${e.sw.ctrl || '-'}(api=${e.sw.ctrlHasApi ? 'y' : 'n'}) reg=${e.sw.regActive || '-'}/${e.sw.regWaiting || '-'}/${e.sw.regInstalling || '-'} preload=${e.sw.navPreload || '-'} htmlCached=${e.sw.htmlCached === null || e.sw.htmlCached === undefined ? '-' : e.sw.htmlCached ? 'y' : 'n'}(${e.sw.shellEntries ?? '-'}) caches=[${cachesList}]`,
    );
  }
  if (Array.isArray(e.resources) && e.resources.length) {
    lines.push(
      `  res: ${e.resources
        .filter((r) => r && typeof r === 'object')
        .map((r) => `${r.name || '-'}@${r.start ?? 0}+${r.dur ?? 0}ms(${fmtBytes(r.xfer)},${r.proto || '-'})`)
        .join(', ')}`,
    );
  }
  if (Array.isArray(e.events) && e.events.length) lines.push(`  events: ${e.events.join(' -> ')}`);
  if (Array.isArray(e.errors) && e.errors.length) lines.push(`  errors: ${e.errors.join(' | ')}`);
  return lines.join('\n');
}

/** Number of recorded launches (cached in memory so AccountMenu renders never re-parse localStorage). */
export function bootLogCount(): number {
  if (cachedCount !== null) return cachedCount;
  try {
    const entries = readBootLog();
    const hasCurrent = !cleared && !entries.some((e) => e.id === current.id);
    cachedCount = Math.min(MAX_ENTRIES, entries.length + (hasCurrent ? 1 : 0));
    return cachedCount;
  } catch {
    return cleared ? 0 : 1;
  }
}

/** Return the full verbose multi-launch log (newest first); flushes current launch unless cleared. */
export function formatBootLog(): string {
  try {
    if (!cleared) saveCurrentEntry(true);
    const entries = readBootLog();
    if (!entries.length) return cleared ? 'Log cleared.' : formatEntry(current, 0, 1);
    const newestFirst = [...entries].reverse();
    return newestFirst.map((e, i) => formatEntry(e, i, newestFirst.length)).join('\n\n');
  } catch {
    return 'Startup log unavailable.';
  }
}

/** Reset module state for unit tests. */
export function _resetBootTimingForTest(): void {
  if (flushTimer !== null) clearTimeout(flushTimer);
  flushTimer = null;
  hiddenAt = 0;
  lastHiddenPersistMs = 0;
  dirty = true;
  foldedPrevious = false;
  cleared = false;
  listenersAttached = false;
  swProbeStarted = false;
  cachedCount = null;
  current = makeEntry();
}
