// TEMP_BOOT_LOG: Temporary verbose on-device startup & background-resume diagnostics.
// Auto-logs BOTH cold launches (`BOOT`) and every iOS background reopen (`RESUME`) as first-class
// chronological entries in localStorage so iOS Home Screen PWA blank-screen delays can be diagnosed
// without DevTools. Zero PII (no emails, UIDs, photo IDs, or medication names/counts). Active entry
// writes only a tiny ~2 KB key (`medtracker.bootLog.cur`), folding older entries into the 100-entry
// history (`medtracker.bootLog`) asynchronously after the 4s resume probe finishes.
// To remove cleanly later: grep for `TEMP_BOOT_LOG`, delete bootTiming.ts / bootTiming.test.ts /
// BootLogPanel.tsx / BootBadge.tsx, remove the Worker /api/debug/boot-log route (plus one-time
// DROP TABLE IF EXISTS temp_boot_logs; DELETE FROM meta WHERE key='temp_boot_log_day'; and
// `wrangler secret delete TEMP_BOOT_LOG_READ_KEY`), and run a deferred localStorage.removeItem for
// all 6 diagnostic keys (bootLog, bootLog.cur, lastHiddenAt, lastExit, bootLog.autoSend, bootLog.badge).
const BUILD_ID: string = (import.meta.env.VITE_BUILD_ID ?? '').slice(0, 7) || 'dev';
export const BOOT_BUILD_ID = BUILD_ID;

const LOG_KEY = 'medtracker.bootLog';
const CUR_KEY = 'medtracker.bootLog.cur';
const LAST_HIDDEN_KEY = 'medtracker.lastHiddenAt';
const LAST_EXIT_KEY = 'medtracker.lastExit';
const AUTO_SEND_KEY = 'medtracker.bootLog.autoSend';
const BADGE_KEY = 'medtracker.bootLog.badge';
const MAX_ENTRIES = 100;
/** Cap serialized history size (~350 KB, <7% of Safari's 5 MB localStorage) so diagnostics never starve app keys. */
const MAX_LOG_CHARS = 350_000;
const MAX_EVENTS = 20;
const PINNED_EVENTS = 6;
const MAX_ERRORS = 5;
const MAX_STALLS = 6;
const MAX_RESOURCES = 12;
const RESUME_COALESCE_MS = 1500;
const RESUME_PROBE_MS = 4000;
const BOOT_WATCHDOG_MIN_MS = 3000;
const BOOT_WATCHDOG_POST_MEDS_MS = 2000;
const BOOT_WATCHDOG_MAX_MS = 8000;
const BOOT_RAF_PROBE_MS = 8000;
const RAF_GAP_THRESHOLD_MS = 150;
const MAX_RAF_GAPS = 6;
const BOOT_UPLOAD_DELAY_MS = 8500;
const HEARTBEAT_MS = 2000;
const THAW_THRESHOLD_MS = 5000;
const BLUR_RESUME_MIN_MS = 10_000;
const BLUR_EVENT_MIN_MS = 2000;

interface ResizeSample {
  ms: number;
  vp: string;
  vvH: number | null;
}

interface BootSeed {
  scriptMs?: number;
  rafMs?: number | null;
  timeOrigin?: number;
  lastHiddenAt?: number;
  lastExit?: string;
  visAtBoot?: string;
  colorScheme?: string;
  initVp?: string;
  initVvH?: number | null;
  screenH?: number | null;
  dpr?: number | null;
  resizeMs?: number | null;
  resizeVp?: string;
  resizeVvH?: number | null;
  resizes?: ResizeSample[];
  detachResize?: (() => void) | null;
}

interface RawNavTimes {
  ws: number | null;
  fs: number | null;
  rq: number | null;
  rs: number | null;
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
  regMs?: number | null;
  navPreload: string;
  caches: string[];
  htmlCached: boolean | null;
  shellEntries: number | null;
}

export interface BootEntry {
  id: string;
  kind?: 'boot' | 'resume';
  trigger?: string;
  at: string;
  build: string;
  standalone: boolean;
  displayMode: string;
  online: boolean;
  visAtBoot: string;
  colorScheme?: string;
  initVp?: string;
  initVvH?: number | null;
  screenH?: number | null;
  dpr?: number | null;
  resizeMs?: number | null;
  resizeVp?: string;
  resizeVvH?: number | null;
  resizes?: ResizeSample[];
  rawNav?: RawNavTimes | null;
  ua: string;
  provider: string;
  e2ee: string;
  bgGapSec: number | null;
  bgMonoSec?: number | null;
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
  lcpMs?: number | null;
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
  rafAfterMedsMs?: number | null;
  rafAfterMedsDeltaMs?: number | null;
  rafAfterMedsWallMs?: number | null;
  medsPaintDom?: string;
  rafFrames?: number;
  maxRafGapMs?: number;
  rafGaps?: string[];
  foldInfo?: string;
  t0TickMs?: number | null;
  raf1Ms?: number | null;
  raf1WallMs?: number | null;
  raf2Ms?: number | null;
  raf2WallMs?: number | null;
  maxStallMs?: number | null;
  stalls?: string[];
  dom?: string[];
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

export function _shortUaForTest(): string {
  return shortUa();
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
  // Safari 26+ freezes the UA's OS version at 18.x; on iOS, Safari's Version/ matches the real iOS release.
  const verMajor = ver ? Number.parseInt(ver, 10) : 0;
  if (ios && verMajor >= 26 && (/iPhone|iPad/.test(ua))) parts.push(`iOS/${ver}(ua:${ios})`);
  else if (ios) parts.push(`iOS/${ios}`);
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

/**
 * Structural-only DOM snapshot (zero PII, zero text content, zero medication counts).
 * Pass `measureLayout = false` on the synchronous resume tick (`t0`) to avoid forcing layout before paint.
 */
function snapshotDom(measureLayout = true): string {
  if (typeof document === 'undefined') return 'nodoc';
  try {
    const root = document.getElementById?.('root');
    let screen = 'empty';
    let rootH = -1;
    if (root) {
      if (measureLayout && typeof root.getBoundingClientRect === 'function') {
        const rect = root.getBoundingClientRect();
        if (rect && Number.isFinite(rect.height)) rootH = Math.round(rect.height);
      }
      const kids = root.childNodes?.length ?? 0;
      if (kids > 0) {
        const qs = typeof root.querySelector === 'function' ? (sel: string) => root.querySelector(sel) : () => null;
        if (qs('#boot-greeting')) screen = 'boot';
        else if (qs('.signin')) screen = 'signin';
        else if (qs('.lock-footer')) screen = qs('.sync-note .spinner') ? 'lock-load' : 'lock-gate';
        else if (qs('.app')) {
          if (qs('.tile')) screen = 'app+tiles';
          else if (qs('.sync-note .spinner')) screen = 'loading';
          else screen = 'app';
        } else {
          screen = `other(k=${kids})`;
        }
      }
    }
    const vis = (document.visibilityState || '-')[0] || '-';
    const foc = typeof document.hasFocus === 'function' ? (document.hasFocus() ? 'y' : 'n') : '-';
    if (!measureLayout) return `${screen}(v=${vis},f=${foc})`;
    const vw = typeof window !== 'undefined' && typeof window.innerWidth === 'number' ? window.innerWidth : 0;
    const vh = typeof window !== 'undefined' && typeof window.innerHeight === 'number' ? window.innerHeight : 0;
    const vp = vw > 0 && vh > 0 ? `${vw}x${vh}` : '-';
    return `${screen}(h=${rootH},vp=${vp},v=${vis},f=${foc})`;
  } catch {
    return 'err';
  }
}

function makeBootEntry(): BootEntry {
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
    kind: 'boot',
    at: atIso,
    build: BUILD_ID,
    standalone: mode === 'ios-standalone' || mode === 'standalone',
    displayMode: mode,
    online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    visAtBoot: seed.visAtBoot || (typeof document !== 'undefined' ? document.visibilityState : ''),
    colorScheme: seed.colorScheme || '',
    initVp: seed.initVp || '',
    initVvH: typeof seed.initVvH === 'number' ? seed.initVvH : null,
    screenH: typeof seed.screenH === 'number' ? seed.screenH : null,
    dpr: typeof seed.dpr === 'number' ? seed.dpr : null,
    resizeMs: typeof seed.resizeMs === 'number' ? seed.resizeMs : null,
    resizeVp: seed.resizeVp || '',
    resizeVvH: typeof seed.resizeVvH === 'number' ? seed.resizeVvH : null,
    resizes: Array.isArray(seed.resizes) ? seed.resizes.slice(0, 6) : [],
    rawNav: null,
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
    lcpMs: null,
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
    rafAfterMedsMs: null,
    rafAfterMedsDeltaMs: null,
    rafAfterMedsWallMs: null,
    medsPaintDom: '',
    rafFrames: 0,
    maxRafGapMs: 0,
    rafGaps: [],
    foldInfo: '',
    maxStallMs: 0,
    stalls: [],
    dom: [],
    sw: null,
    resources: [],
    events: [],
    errors: [],
  };
}

function makeResumeEntry(
  trigger: string,
  wall0: number,
  bgGapSec: number | null,
  bgMonoSec: number | null,
  prevHideReason: string,
): BootEntry {
  const mode = displayMode();
  const sess = readSessionMeta();
  let atIso = '';
  try {
    atIso = new Date(wall0).toISOString();
  } catch {
    atIso = new Date().toISOString();
  }
  return {
    id: `${wall0}-r-${Math.random().toString(36).slice(2, 6)}`,
    kind: 'resume',
    trigger,
    at: atIso,
    build: BUILD_ID,
    standalone: mode === 'ios-standalone' || mode === 'standalone',
    displayMode: mode,
    online: typeof navigator === 'undefined' ? true : navigator.onLine !== false,
    visAtBoot: typeof document !== 'undefined' ? document.visibilityState : '',
    ua: shortUa(),
    provider: sess.provider,
    e2ee: sess.e2ee,
    bgGapSec,
    bgMonoSec,
    prevExit: prevHideReason || '-',
    navType: 'resume',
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
    rafMs: null,
    scriptMs: null,
    entryMs: null,
    warmDataMs: null,
    warmKeysMs: null,
    keysMs: null,
    preloadEndMs: null,
    preloadTimedOut: false,
    mountMs: null,
    medsMs: null,
    hydrated: null,
    t0TickMs: null,
    raf1Ms: null,
    raf1WallMs: null,
    raf2Ms: null,
    raf2WallMs: null,
    maxStallMs: 0,
    stalls: [],
    dom: [],
    sw: null,
    resources: [],
    events: [],
    errors: [],
  };
}

let current: BootEntry = makeBootEntry();
let entryPerfOrigin = 0;
let hasActiveEntry = true;
let pendingFold: BootEntry[] = [];
let hiddenAt = 0;
let hiddenMono = 0;
let hiddenReason = '-';
let blurAt = 0;
let blurMono = 0;
let lastHiddenPersistMs = 0;
let activeResumePerf: number | null = null;
let resumeProbeActive = false;
let resumeSeq = 0;
let dirty = true;
let foldedPrevious = false;
let cleared = false;
let listenersAttached = false;
let flushTimer: ReturnType<typeof setTimeout> | null = null;
let flushDueAt = 0;
let foldTimer: ReturnType<typeof setTimeout> | null = null;
let postBootTimer: ReturnType<typeof setTimeout> | null = null;
let resumeSwTimer: ReturnType<typeof setTimeout> | null = null;
let t0TickTimer: ReturnType<typeof setTimeout> | null = null;
let notifyTimer: ReturnType<typeof setTimeout> | null = null;
let watchdogTimer: ReturnType<typeof setTimeout> | null = null;
let bootWatchdogTimer: ReturnType<typeof setTimeout> | null = null;
let bootWatchdogStarted = false;
let bootRafId: number | null = null;
let bootRafStarted = false;
let bootUploadTimer: ReturnType<typeof setTimeout> | null = null;
let lcpObserver: PerformanceObserver | null = null;
let bootFocusLogged = false;
let bootPageshowLogged = false;
let badgeOriginWall = Date.now();
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let lastBeatWall = 0;
let lastBeatMono = 0;
let swProbeStarted = false;
/** Cached total entry count so AccountMenu renders never re-parse localStorage. */
let cachedCount: number | null = null;
const updateListeners = new Set<() => void>();
const observedResourceKeys = new Set<string>();
const lastUploadedById = new Map<string, string>();

function bootLogUploadUrl(): string | null {
  const configured = (import.meta.env.VITE_API_BASE ?? '').trim().replace(/\/+$/, '');
  if (configured.toLowerCase() === 'none') return null;
  const base = configured || `${import.meta.env.BASE_URL || '/'}api`;
  return `${base}/debug/boot-log`;
}

export function canAutoSendBootLog(): boolean {
  return bootLogUploadUrl() !== null;
}

export function isBootLogAutoSendEnabled(): boolean {
  try {
    return localStorage.getItem(AUTO_SEND_KEY) === '1';
  } catch {
    return false;
  }
}

export function setBootLogAutoSendEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(AUTO_SEND_KEY, '1');
    else localStorage.removeItem(AUTO_SEND_KEY);
  } catch {
    /* ignore */
  }
  scheduleNotifyUpdates(0);
  if (enabled && !cleared) void uploadRecentBootLogs(10);
}

export function isBootLogBadgeEnabled(): boolean {
  try {
    return localStorage.getItem(BADGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setBootLogBadgeEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(BADGE_KEY, '1');
    else localStorage.removeItem(BADGE_KEY);
  } catch {
    /* ignore */
  }
  scheduleNotifyUpdates(0);
}

export function getBootBadgeState(): {
  enabled: boolean;
  originPerf: number;
  originWall: number;
  kind: 'boot' | 'resume';
  build: string;
} {
  return {
    enabled: !cleared && isBootLogBadgeEnabled(),
    originPerf: entryPerfOrigin,
    originWall: badgeOriginWall,
    kind: current.kind === 'resume' ? 'resume' : 'boot',
    build: BUILD_ID,
  };
}

type UploadOutcome = 'sent' | 'skipped' | 'failed';

function uploadSingleEntry(entry: BootEntry, keepalive = false): Promise<UploadOutcome> {
  if (cleared || !isBootLogAutoSendEnabled()) return Promise.resolve('skipped');
  if (typeof fetch !== 'function') return Promise.resolve('skipped');
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return Promise.resolve('failed');
  const url = bootLogUploadUrl();
  if (!url) return Promise.resolve('skipped');
  const rawText = formatEntry(entry, 0, 1);
  // Clip well below the Worker's 8 KB text / 16 KB UTF-8 body cap so oversize entries never retry-loop.
  const text = rawText.length > 7500 ? `${rawText.slice(0, 7490)}\n[clipped]` : rawText;
  if (lastUploadedById.get(entry.id) === text) return Promise.resolve('skipped');
  // Remember payload optimistically before await so rapid hide + timer don't double-POST identical text.
  lastUploadedById.set(entry.id, text);
  if (lastUploadedById.size > 30) {
    const firstKey = lastUploadedById.keys().next().value;
    if (firstKey) lastUploadedById.delete(firstKey);
  }
  return fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: entry.id, text }),
    keepalive,
  })
    .then((res): UploadOutcome => {
      if (!res.ok) {
        lastUploadedById.delete(entry.id);
        return 'failed';
      }
      return 'sent';
    })
    .catch((): UploadOutcome => {
      lastUploadedById.delete(entry.id);
      return 'failed';
    });
}

/** Upload the most recent `limit` stored entries (used when enabling Auto-send or tapping "Send now"). */
export async function uploadRecentBootLogs(limit = 10): Promise<{ sent: number; failed: number }> {
  if (cleared || !isBootLogAutoSendEnabled()) return { sent: 0, failed: 0 };
  if (!cleared && hasActiveEntry) capturePerformanceSnapshot();
  const entries = readBootLog().slice(-limit);
  let sent = 0;
  let failed = 0;
  for (const e of entries) {
    const res = await uploadSingleEntry(e, false);
    if (res === 'sent') sent++;
    else if (res === 'failed') failed++;
  }
  return { sent, failed };
}

function notifyUpdatesNow(): void {
  if (notifyTimer !== null) {
    clearTimeout(notifyTimer);
    notifyTimer = null;
  }
  for (const cb of [...updateListeners]) {
    try {
      cb();
    } catch {
      /* ignore */
    }
  }
}

/** Debounced async update notification so open BootLogPanel never runs synchronously during resume t0. */
function scheduleNotifyUpdates(delayMs = 50): void {
  if (!updateListeners.size || notifyTimer !== null) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    notifyUpdatesNow();
  }, delayMs);
}

/** Subscribe to log changes while BootLogPanel is mounted so open reports refresh as 4s probes finish. */
export function onBootLogUpdate(cb: () => void): () => void {
  updateListeners.add(cb);
  return () => updateListeners.delete(cb);
}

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

function toResourceSummary(r: PerformanceResourceTiming, relativeBaseMs: number): ResourceSummary | null {
  if (typeof r.name !== 'string' || r.name.startsWith('data:') || r.name.startsWith('blob:')) return null;
  return {
    name: resourceLabel(r.name),
    start: Math.round(r.startTime - relativeBaseMs),
    dur: Math.round(r.duration),
    ttfb: r.responseStart > 0 ? spanDelta(r.responseStart, r.fetchStart >= 0 ? r.fetchStart : r.startTime) : null,
    xfer: typeof r.transferSize === 'number' ? r.transferSize : null,
    proto: r.nextHopProtocol || '-',
  };
}

function appendUniqueResource(entry: BootEntry, r: PerformanceResourceTiming, relativeBaseMs: number): void {
  if (entry.resources.length >= MAX_RESOURCES) return;
  const item = toResourceSummary(r, relativeBaseMs);
  if (!item) return;
  const key = `${item.name}|${item.start}|${item.dur}`;
  if (observedResourceKeys.has(key)) return;
  observedResourceKeys.add(key);
  entry.resources.push(item);
  dirty = true;
}

function captureResourcesWindow(entry: BootEntry, windowStartMs: number, windowEndMs: number, relativeBaseMs: number): void {
  if (typeof performance === 'undefined') return;
  try {
    const res = (performance.getEntriesByType?.('resource') ?? []) as PerformanceResourceTiming[];
    for (const r of res) {
      if (entry.resources.length >= MAX_RESOURCES) break;
      if (r.startTime < windowStartMs || r.startTime > windowEndMs) continue;
      appendUniqueResource(entry, r, relativeBaseMs);
    }
  } catch {
    /* ignore */
  }
}

function capturePerformanceSnapshot(): void {
  if (!hasActiveEntry) return;
  if (current.kind === 'resume') {
    captureResourcesWindow(current, Math.max(0, entryPerfOrigin - 250), entryPerfOrigin + RESUME_PROBE_MS + 500, entryPerfOrigin);
    return;
  }
  const seed = readSeed();
  if (current.rafMs === null && typeof seed.rafMs === 'number') current.rafMs = seed.rafMs;
  if ((current.resizeMs === null || current.resizeMs === undefined) && typeof seed.resizeMs === 'number') {
    current.resizeMs = seed.resizeMs;
    current.resizeVp = seed.resizeVp || '';
    current.resizeVvH = typeof seed.resizeVvH === 'number' ? seed.resizeVvH : null;
  }
  if (Array.isArray(seed.resizes) && seed.resizes.length > (current.resizes?.length ?? 0)) {
    current.resizes = seed.resizes.slice(0, 6).map((r) => ({ ms: r.ms, vp: r.vp, vvH: r.vvH }));
  }
  if (typeof performance === 'undefined') return;
  try {
    const nav = performance.getEntriesByType?.('navigation')[0] as PerformanceNavigationTiming | undefined;
    if (nav) {
      const numOrNull = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : null);
      current.rawNav = {
        ws: numOrNull(nav.workerStart),
        fs: numOrNull(nav.fetchStart),
        rq: numOrNull(nav.requestStart),
        rs: numOrNull(nav.responseStart),
      };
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
  captureResourcesWindow(current, 0, 4000, 0);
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
 * Fold any previous launch's CUR_KEY (once per page load) and any queued in-memory entries from
 * earlier resumes into LOG_KEY. Normal hide/update writes skip this and only touch the ~2 KB CUR_KEY.
 */
function foldIntoHistory(): void {
  const needPrevFold = !foldedPrevious;
  const toFold = pendingFold.length ? pendingFold.splice(0) : [];
  if (!needPrevFold && toFold.length === 0) return;
  foldedPrevious = true;
  try {
    // Time the entire fold (including readHistory() JSON.parse of up to 350 KB) so our own
    // diagnostic I/O is never mistaken for an app stall inside the boot watchdog.
    const t0 = nowMs();
    const history = readHistory();
    const candidates: BootEntry[] = [];
    if (needPrevFold) {
      const prev = readCurEntry();
      if (prev && (!hasActiveEntry || prev.id !== current.id) && !toFold.some((e) => e.id === prev.id)) {
        candidates.push(prev);
      }
    }
    for (const e of toFold) {
      if (!hasActiveEntry || e.id !== current.id) candidates.push(e);
    }
    if (candidates.length > 0) {
      const removeIds = new Set(candidates.map((c) => c.id));
      const next = history.filter((e) => !removeIds.has(e.id));
      next.push(...candidates);
      const count = writeHistory(next);
      cachedCount = Math.min(MAX_ENTRIES, count + (hasActiveEntry ? 1 : 0));
    } else {
      const withoutCur = hasActiveEntry ? history.filter((e) => e.id !== current.id).length : history.length;
      cachedCount = Math.min(MAX_ENTRIES, withoutCur + (hasActiveEntry ? 1 : 0));
    }
    const dur = Math.max(0, nowMs() - t0);
    if (hasActiveEntry && !cleared && current.kind === 'boot' && (candidates.length > 0 || dur >= 20)) {
      current.foldInfo = `+${Math.max(0, t0 - entryPerfOrigin)}ms:${dur}ms`;
      dirty = true;
    }
  } catch {
    /* storage unavailable */
  }
}

/** All recorded launches and background resumes in chronological order. */
export function readBootLog(): BootEntry[] {
  const history = readHistory();
  const cur = readCurEntry();
  const seen = new Set<string>();
  const out: BootEntry[] = [];
  const pushUnique = (e: BootEntry | null) => {
    if (!e || seen.has(e.id)) return;
    seen.add(e.id);
    out.push(e);
  };
  const curIsCurrent = hasActiveEntry && !cleared && cur?.id === current.id;
  for (const e of history) pushUnique(e);
  if (!foldedPrevious && !curIsCurrent) pushUnique(cur);
  for (const e of pendingFold) pushUnique(e);
  if (foldedPrevious && !curIsCurrent) pushUnique(cur);
  if (hasActiveEntry && !cleared) pushUnique(current);
  return out.slice(-MAX_ENTRIES);
}

/** Persist ONLY the tiny (~2 KB) active entry; defers LOG_KEY fold while a 4s resume probe is measuring. */
function saveCurrentEntry(force = false, allowFold = true, notify = true): void {
  if (cleared || !hasActiveEntry) return;
  if (!force && !dirty) return;
  // Never fold LOG_KEY (up to 350 KB) or overwrite CUR_KEY mid-resume-probe unless forced (e.g. hide).
  if (!force && resumeProbeActive && (pendingFold.length > 0 || !foldedPrevious)) {
    if (notify) scheduleNotifyUpdates();
    return;
  }
  try {
    if (allowFold) foldIntoHistory();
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
    dirty = false;
    if (notify) scheduleNotifyUpdates();
  } catch {
    /* storage unavailable */
  }
}

/** Schedule a flush without letting a steady stream of events starve an earlier pending flush. */
function scheduleSave(delayMs = 1500): void {
  if (cleared || !hasActiveEntry) return;
  dirty = true;
  if (resumeProbeActive) {
    scheduleNotifyUpdates();
    return;
  }
  const targetDue = Date.now() + delayMs;
  if (flushTimer !== null) {
    if (targetDue >= flushDueAt) return;
    clearTimeout(flushTimer);
  }
  flushDueAt = targetDue;
  flushTimer = setTimeout(() => {
    flushTimer = null;
    flushDueAt = 0;
    saveCurrentEntry();
  }, delayMs);
}

function recordDomSnapshot(target: BootEntry, tag: string, measureLayout = true): void {
  if (!target.dom) target.dom = [];
  const snap = snapshotDom(measureLayout);
  const prev = target.dom.length ? target.dom[target.dom.length - 1] : '';
  const prevVal = prev.includes('=') ? prev.slice(prev.indexOf('=') + 1) : '';
  target.dom.push(prevVal === snap ? `${tag}=same` : `${tag}=${snap}`);
  dirty = true;
}

function recordStall(target: BootEntry, relMs: number, durMs: number, prefix = ''): void {
  const rounded = Math.round(durMs);
  if (rounded < 50) return;
  const rel = Math.max(0, Math.round(relMs));
  target.maxStallMs = Math.max(target.maxStallMs ?? 0, rounded);
  if (!target.stalls) target.stalls = [];
  // Deduplicate overlapping detectors (e.g. Chromium `lt` + `bw` reporting the same stall within ±150ms)
  // so one stall doesn't consume two of the 6 MAX_STALLS slots.
  const entryStr = `${prefix}+${rel}ms:${rounded}ms`;
  if (target.stalls.length > 0) {
    const lastIdx = target.stalls.length - 1;
    const m = /\+(\d+)ms:(\d+)ms$/.exec(target.stalls[lastIdx]);
    if (m && Math.abs(Number(m[1]) - rel) <= 150) {
      if (rounded > Number(m[2])) target.stalls[lastIdx] = entryStr;
      dirty = true;
      return;
    }
  }
  if (target.stalls.length < MAX_STALLS) {
    target.stalls.push(entryStr);
  }
  dirty = true;
}

function stopWatchdog(): void {
  resumeProbeActive = false;
  if (watchdogTimer !== null) {
    clearTimeout(watchdogTimer);
    watchdogTimer = null;
  }
}

function stopBootWatchdog(): void {
  if (bootWatchdogTimer !== null) {
    clearTimeout(bootWatchdogTimer);
    bootWatchdogTimer = null;
  }
}

function stopBootRafProbe(): void {
  if (bootRafId !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(bootRafId);
  }
  bootRafId = null;
}

function stopLcpObserver(): void {
  if (lcpObserver) {
    try {
      lcpObserver.disconnect();
    } catch {
      /* ignore */
    }
    lcpObserver = null;
  }
}

/**
 * 8-second requestAnimationFrame heartbeat during cold boot. Detects WebKit compositor/paint freezes
 * (>= 150ms between frames) that a setTimeout watchdog alone can miss when timers keep ticking.
 */
function startBootRafProbe(target: BootEntry): void {
  if (cleared || bootRafStarted || current !== target || target.kind !== 'boot') return;
  if (typeof requestAnimationFrame !== 'function') return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  bootRafStarted = true;
  stopBootRafProbe();
  let lastPerf = nowMs();
  let lastWall = Date.now();
  const startWall = lastWall;
  const step = () => {
    bootRafId = null;
    if (cleared || current !== target || target.kind !== 'boot') return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const p = nowMs();
    const w = Date.now();
    const gap = Math.max(0, p - lastPerf, w - lastWall);
    target.rafFrames = (target.rafFrames ?? 0) + 1;
    if (gap > (target.maxRafGapMs ?? 0)) target.maxRafGapMs = gap;
    if (gap >= RAF_GAP_THRESHOLD_MS) {
      if (!target.rafGaps) target.rafGaps = [];
      if (target.rafGaps.length < MAX_RAF_GAPS) {
        target.rafGaps.push(`+${Math.max(0, lastPerf - entryPerfOrigin)}..+${Math.max(0, p - entryPerfOrigin)}(${gap}ms)`);
      }
      dirty = true;
    }
    lastPerf = p;
    lastWall = w;
    const progressed = Math.max(p, (target.mountMs ?? 0) + Math.max(0, w - startWall));
    if (progressed < BOOT_RAF_PROBE_MS) {
      bootRafId = requestAnimationFrame(step);
    } else {
      dirty = true;
      scheduleSave(200);
    }
  };
  bootRafId = requestAnimationFrame(step);
}

/**
 * Isolated boot stall watchdog (zero shared state with resume `startStallWatchdog`, zero DOM/layout
 * snapshots). Runs 100ms ticks from React mount until max(mount+3s, meds+2s) capped at 8s from boot.
 * While `medsMs` is still null (slow launch), keeps ticking up to the 8s cap so post-meds stalls are never missed.
 */
function startBootWatchdog(target: BootEntry): void {
  if (cleared || bootWatchdogStarted || current !== target || target.kind !== 'boot') return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  bootWatchdogStarted = true;
  stopBootWatchdog();
  let lastPerf = nowMs();
  let lastWall = Date.now();
  const startWall = lastWall;
  const scheduleNext = () => {
    bootWatchdogTimer = setTimeout(tick, 100);
    (bootWatchdogTimer as unknown as { unref?: () => void }).unref?.();
  };
  const tick = () => {
    bootWatchdogTimer = null;
    if (cleared || current !== target || target.kind !== 'boot') return;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const p = nowMs();
    const w = Date.now();
    const excess = Math.max(p - lastPerf, w - lastWall) - 100;
    if (excess >= 80) recordStall(target, Math.max(0, lastPerf - entryPerfOrigin), excess, 'bw');
    lastPerf = p;
    lastWall = w;
    const deadline =
      target.medsMs === null
        ? BOOT_WATCHDOG_MAX_MS
        : Math.min(BOOT_WATCHDOG_MAX_MS, Math.max((target.mountMs ?? 0) + BOOT_WATCHDOG_MIN_MS, target.medsMs + BOOT_WATCHDOG_POST_MEDS_MS));
    const progressed = Math.max(p, (target.mountMs ?? 0) + Math.max(0, w - startWall));
    if (progressed < deadline) {
      scheduleNext();
    } else if (dirty) {
      scheduleSave(200);
    }
  };
  scheduleNext();
}

/**
 * Watch for main-thread stalls (>= 80ms overdue on a 100ms tick) and DOM transitions over 4s
 * during an active resume. Defers history fold + CUR_KEY write until the 4s probe completes so
 * storage serialization never shows up inside the measured resume window.
 */
function startStallWatchdog(target: BootEntry, originPerf: number, originWall: number): void {
  stopWatchdog();
  resumeProbeActive = true;
  const seq = resumeSeq;
  let lastPerf = nowMs();
  let lastWall = Date.now();
  let got1s = false;
  let got3s = false;
  const tick = () => {
    watchdogTimer = null;
    if (cleared || seq !== resumeSeq || current !== target) {
      resumeProbeActive = false;
      return;
    }
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      resumeProbeActive = false;
      return;
    }
    const p = nowMs();
    const w = Date.now();
    const elapsed = Math.max(0, p - originPerf, w - originWall);
    const excess = Math.max(p - lastPerf, w - lastWall) - 100;
    if (excess >= 80) recordStall(target, Math.max(0, lastPerf - originPerf), excess);
    lastPerf = p;
    lastWall = w;
    if (!got1s && elapsed >= 1000) {
      got1s = true;
      recordDomSnapshot(target, '1s', true);
      scheduleNotifyUpdates();
    }
    if (!got3s && elapsed >= 3000) {
      got3s = true;
      recordDomSnapshot(target, '3s', true);
      scheduleNotifyUpdates();
    }
    if (elapsed < RESUME_PROBE_MS) {
      watchdogTimer = setTimeout(tick, 100);
    } else {
      resumeProbeActive = false;
      dirty = true;
      saveCurrentEntry(false, true);
      void uploadSingleEntry(target, false);
    }
  };
  watchdogTimer = setTimeout(tick, 100);
}

async function probeServiceWorkerAndCaches(target: BootEntry, includeCaches: boolean): Promise<void> {
  if (cleared || current !== target) return;
  const sw = typeof navigator !== 'undefined' ? navigator.serviceWorker : undefined;
  const ctrl = sw?.controller;
  const baseUrl = import.meta.env.BASE_URL || '/';
  const diag: SwDiag = {
    ctrl: ctrl ? ctrl.state : 'none',
    ctrlHasApi: Boolean(ctrl?.scriptURL && ctrl.scriptURL.includes('api=')),
    regActive: '-',
    regWaiting: '-',
    regInstalling: '-',
    regMs: null,
    navPreload: '-',
    caches: [],
    htmlCached: null,
    shellEntries: null,
  };
  try {
    const t0 = nowMs();
    const reg = await sw?.getRegistration?.(baseUrl);
    diag.regMs = Math.max(0, nowMs() - t0);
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
  if (includeCaches) {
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
  }
  if (cleared || current !== target) return;
  target.sw = diag;
  dirty = true;
  if (resumeProbeActive) scheduleNotifyUpdates();
  else saveCurrentEntry();
}

/** Keep the first 6 initial boot/resume events pinned and retain a ring of the latest 14 events. */
function pushEvent(label: string): void {
  if (cleared || !hasActiveEntry) return;
  if (current.events.length >= MAX_EVENTS) {
    current.events.splice(PINNED_EVENTS, 1);
  }
  current.events.push(label);
  dirty = true;
}

/** Record a lightweight zero-PII app milestone (e.g. `idb-reopen`, `sync:synced`, `auth:in`, `now-tick`). */
export function noteRuntimeEvent(label: string): void {
  try {
    if (cleared || !hasActiveEntry) return;
    const rel = Math.max(0, nowMs() - entryPerfOrigin);
    const stamp = rel < 10_000 ? `+${rel}ms` : `+${Math.round(rel / 1000)}s`;
    pushEvent(`${label}@${stamp}`);
    if (listenersAttached) scheduleSave(800);
  } catch {
    /* ignore */
  }
}

function pushError(kind: string, msg: string): void {
  if (cleared || !hasActiveEntry || current.errors.length >= MAX_ERRORS) return;
  const clean = msg
    .replace(/\S+@\S+\.\S+/g, '[email]')
    .replace(/(?=[A-Za-z0-9_-]{20,})(?=[A-Za-z_-]*\d)[A-Za-z0-9_-]{20,}|[A-Za-z0-9_-]{24,}/g, '[id]')
    .slice(0, 80);
  const rel = Math.max(0, nowMs() - entryPerfOrigin);
  current.errors.push(`${kind}@+${rel}ms:${clean}`);
  scheduleSave(400);
}

function stopHeartbeat(): void {
  if (heartbeatTimer !== null) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat(): void {
  if (cleared || typeof window === 'undefined' || heartbeatTimer !== null) return;
  if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
  lastBeatWall = Date.now();
  lastBeatMono = nowMs();
  heartbeatTimer = setInterval(() => {
    if (cleared) {
      stopHeartbeat();
      return;
    }
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      stopHeartbeat();
      return;
    }
    const prevBeatMono = lastBeatMono;
    const nowW = Date.now();
    const nowP = nowMs();
    const wallDelta = nowW - lastBeatWall;
    const monoDelta = Math.max(0, nowP - prevBeatMono);
    lastBeatWall = nowW;
    lastBeatMono = nowP;
    if (wallDelta < THAW_THRESHOLD_MS) return;
    const clockDrift = wallDelta - monoDelta;
    const bootInFlight = hasActiveEntry && current.kind === 'boot' && current.medsMs === null;
    const inResumeWindow = resumeProbeActive || (activeResumePerf !== null && nowP - activeResumePerf < RESUME_PROBE_MS + 500);
    // Only treat as a silent OS process freeze/thaw when wall clock jumped well ahead of monotonic clock
    // AND we are not mid-boot or mid-resume probe; otherwise it's a long JS main-thread stall on the active entry.
    if (clockDrift >= THAW_THRESHOLD_MS - HEARTBEAT_MS && !bootInFlight && !inResumeWindow) {
      startResume('thaw', { wallGapMs: wallDelta, monoGapMs: monoDelta });
    } else if (hasActiveEntry) {
      recordStall(current, Math.max(0, prevBeatMono - entryPerfOrigin), Math.max(wallDelta, monoDelta) - HEARTBEAT_MS, 'hb');
      scheduleSave(400);
    }
  }, HEARTBEAT_MS);
  // Prevent Node/Vitest from hanging on an active interval.
  (heartbeatTimer as unknown as { unref?: () => void }).unref?.();
}

function persistHidden(reason: string): void {
  stopHeartbeat();
  stopWatchdog();
  stopBootWatchdog();
  stopBootRafProbe();
  stopLcpObserver();
  readSeed().detachResize?.();
  activeResumePerf = null;
  blurAt = 0;
  if (cleared) return;
  const ts = Date.now();
  const mono = nowMs();
  // Coalesce back-to-back visibilitychange:hidden + pagehide for the SAME hide (only while hiddenAt > 0,
  // so a rapid hide -> show -> hide within 250ms never drops the second hide).
  if (hiddenAt > 0 && lastHiddenPersistMs > 0 && ts - lastHiddenPersistMs < 250) {
    if (reason.startsWith('pagehide')) {
      hiddenReason = reason;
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
  hiddenMono = mono;
  hiddenReason = reason;
  try {
    localStorage.setItem(LAST_HIDDEN_KEY, String(ts));
    localStorage.setItem(LAST_EXIT_KEY, reason);
  } catch {
    /* ignore */
  }
  if (!hasActiveEntry) return;
  const rel = Math.max(0, mono - entryPerfOrigin);
  pushEvent(`${reason}@+${Math.round(rel / 1000)}s`);
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
    flushDueAt = 0;
  }
  // Never parse/rewrite the 100-entry LOG_KEY on hide unless an earlier entry is still unfolded.
  saveCurrentEntry(true, !foldedPrevious || pendingFold.length > 0, false);
  void uploadSingleEntry(current, true);
}

/** Start a first-class RESUME entry (or coalesce sibling resume events within 1.5s into breadcrumbs). */
function startResume(trigger: string, overrideGap?: { wallGapMs: number; monoGapMs: number }): void {
  if (cleared) return;
  const perf0 = nowMs();
  const wall0 = Date.now();
  // Coalesce pageshow-bf + visibilitychange:visible + focus from the same foregrounding into ONE entry.
  if (activeResumePerf !== null && perf0 - activeResumePerf < RESUME_COALESCE_MS && hiddenAt === 0) {
    const rel = Math.max(0, perf0 - activeResumePerf);
    pushEvent(`${trigger}@+${rel}ms`);
    startHeartbeat();
    return;
  }

  // If the page started hidden/prerendered and this is its first reveal (no hide/blur/thaw seen),
  // keep the active cold-boot entry intact instead of splitting it into a fake resume.
  if (!overrideGap && hiddenAt === 0 && blurAt === 0 && hasActiveEntry && current.kind === 'boot') {
    pushEvent(`first-${trigger}@+${Math.max(0, perf0 - entryPerfOrigin)}ms`);
    if (current.mountMs !== null && !bootWatchdogStarted) startBootWatchdog(current);
    if (current.mountMs !== null && !bootRafStarted) startBootRafProbe(current);
    startHeartbeat();
    return;
  }

  stopBootWatchdog();
  stopBootRafProbe();
  stopLcpObserver();
  if (bootUploadTimer !== null) {
    clearTimeout(bootUploadTimer);
    bootUploadTimer = null;
  }
  let bgGapSec: number | null = null;
  let bgMonoSec: number | null = null;
  let prevHide = hiddenReason;
  if (overrideGap) {
    bgGapSec = Math.max(0, Math.round(overrideGap.wallGapMs / 1000));
    bgMonoSec = Math.max(0, Math.round(overrideGap.monoGapMs / 1000));
    prevHide = 'silent-freeze';
  } else if (hiddenAt > 0) {
    bgGapSec = Math.max(0, Math.round((wall0 - hiddenAt) / 1000));
    bgMonoSec = Math.max(0, Math.round((perf0 - hiddenMono) / 1000));
  } else if (blurAt > 0) {
    bgGapSec = Math.max(0, Math.round((wall0 - blurAt) / 1000));
    bgMonoSec = Math.max(0, Math.round((perf0 - blurMono) / 1000));
    prevHide = 'blur';
  } else {
    try {
      const storedHidden = Number(localStorage.getItem(LAST_HIDDEN_KEY) || '0') || 0;
      if (storedHidden > 0) bgGapSec = Math.max(0, Math.round((wall0 - storedHidden) / 1000));
      prevHide = localStorage.getItem(LAST_EXIT_KEY) || prevHide;
    } catch {
      /* ignore */
    }
  }

  hiddenAt = 0;
  hiddenMono = 0;
  blurAt = 0;
  blurMono = 0;
  activeResumePerf = perf0;
  resumeSeq++;
  const seq = resumeSeq;

  // Queue the previous active entry for post-probe folding (zero synchronous localStorage writes on resume!).
  if (hasActiveEntry) {
    capturePerformanceSnapshot();
    pendingFold.push(current);
  }
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
    flushDueAt = 0;
  }

  const entry = makeResumeEntry(trigger, wall0, bgGapSec, bgMonoSec, prevHide);
  current = entry;
  entryPerfOrigin = perf0;
  badgeOriginWall = wall0;
  hasActiveEntry = true;
  observedResourceKeys.clear();
  dirty = true;
  if (cachedCount !== null) cachedCount = Math.min(MAX_ENTRIES, cachedCount + 1);
  pushEvent(`${trigger}@+0ms`);
  // Non-layout DOM check at t0 (avoids forced reflow before first resume frame).
  recordDomSnapshot(entry, 't0', false);

  // Measure macrotask lag (detects synchronous visibilitychange/focus handlers or microtask storms).
  if (t0TickTimer !== null) clearTimeout(t0TickTimer);
  t0TickTimer = setTimeout(() => {
    t0TickTimer = null;
    if (cleared || seq !== resumeSeq || current !== entry) return;
    entry.t0TickMs = Math.max(0, nowMs() - perf0);
    dirty = true;
  }, 0);

  // Measure 1st and 2nd animation frames (paint + compositor handoff) in both perf and wall clocks.
  const afterPaint = () => {
    if (cleared || seq !== resumeSeq || current !== entry) return;
    recordDomSnapshot(entry, 'paint', true);
    scheduleNotifyUpdates(50);
    // Re-probe SW health asynchronously after paint so we detect iOS SW eviction without delaying paint.
    if (resumeSwTimer !== null) clearTimeout(resumeSwTimer);
    resumeSwTimer = setTimeout(() => {
      resumeSwTimer = null;
      if (cleared || seq !== resumeSeq || current !== entry) return;
      void probeServiceWorkerAndCaches(entry, false);
    }, 150);
  };

  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (cleared || seq !== resumeSeq || current !== entry) return;
      entry.raf1Ms = Math.max(0, nowMs() - perf0);
      entry.raf1WallMs = Math.max(0, Date.now() - wall0);
      dirty = true;
      requestAnimationFrame(() => {
        if (cleared || seq !== resumeSeq || current !== entry) return;
        entry.raf2Ms = Math.max(0, nowMs() - perf0);
        entry.raf2WallMs = Math.max(0, Date.now() - wall0);
        afterPaint();
      });
    });
  } else {
    afterPaint();
  }

  startStallWatchdog(entry, perf0, wall0);
  startHeartbeat();
}

function observeWarmHandles(): void {
  if (typeof window === 'undefined') return;
  const warm = (window as unknown as { __doselyWarm?: WarmHandles }).__doselyWarm;
  if (!warm) return;
  void warm.data?.promise?.then(
    () => {
      if (current.kind === 'boot' && current.warmDataMs === null) {
        current.warmDataMs = nowMs();
        dirty = true;
      }
    },
    () => {},
  );
  void warm.keys?.promise?.then(
    () => {
      if (current.kind === 'boot' && current.warmKeysMs === null) {
        current.warmKeysMs = nowMs();
        dirty = true;
      }
    },
    () => {},
  );
}

function observePerformance(): void {
  if (typeof performance !== 'undefined') {
    try {
      const existing = performance.getEntriesByName?.('first-contentful-paint')[0];
      if (existing && current.kind === 'boot') {
        current.fcpMs = Math.round(existing.startTime);
      }
    } catch {
      /* ignore */
    }
  }
  if (typeof PerformanceObserver === 'undefined') return;
  const supported = (PerformanceObserver as unknown as { supportedEntryTypes?: string[] }).supportedEntryTypes;
  if (current.kind === 'boot' && current.fcpMs === null) {
    try {
      const po = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (entry.name === 'first-contentful-paint' && current.kind === 'boot' && current.fcpMs === null) {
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
  if (current.kind === 'boot') {
    try {
      if (!supported || supported.includes('largest-contentful-paint')) {
        stopLcpObserver();
        const lcp = new PerformanceObserver((list) => {
          if (cleared || !hasActiveEntry || current.kind !== 'boot') return;
          const entries = list.getEntries();
          const last = entries[entries.length - 1];
          if (last) {
            current.lcpMs = Math.round(last.startTime);
            dirty = true;
          }
        });
        lcp.observe({ type: 'largest-contentful-paint', buffered: true });
        lcpObserver = lcp;
      }
    } catch {
      /* unsupported on older WebKit */
    }
  }
  // Observe Long Tasks (>= 50ms) where supported (Safari 17+, Chromium) for both boot & resume windows.
  try {
    if (!supported || supported.includes('longtask')) {
      const lt = new PerformanceObserver((list) => {
        if (cleared || !hasActiveEntry) return;
        for (const e of list.getEntries()) {
          const rel = Math.round(e.startTime - entryPerfOrigin);
          if (rel >= -50 && rel <= RESUME_PROBE_MS + 1000 && e.duration >= 50) {
            recordStall(current, Math.max(0, rel), e.duration, 'lt');
          }
        }
      });
      lt.observe({ type: 'longtask', buffered: true });
    }
  } catch {
    /* unsupported on older WebKit */
  }
  // Stream post-resume resources live so Safari's 250-entry Resource Timing buffer cap never drops resume fetches.
  try {
    if (!supported || supported.includes('resource')) {
      const ro = new PerformanceObserver((list) => {
        if (cleared || !hasActiveEntry || current.kind !== 'resume' || !resumeProbeActive) return;
        const winStart = Math.max(0, entryPerfOrigin - 250);
        const winEnd = entryPerfOrigin + RESUME_PROBE_MS + 500;
        for (const e of list.getEntries() as PerformanceResourceTiming[]) {
          if (e.startTime >= winStart && e.startTime <= winEnd) {
            appendUniqueResource(current, e, entryPerfOrigin);
          }
        }
      });
      ro.observe({ type: 'resource', buffered: false });
    }
  } catch {
    /* ignore */
  }
}

function attachLifecycleListeners(): void {
  if (listenersAttached || typeof window === 'undefined' || typeof document === 'undefined') return;
  listenersAttached = true;
  observeWarmHandles();
  observePerformance();
  startHeartbeat();

  // Fold any prior launch quietly after initial paint so later hides don't touch the 100-entry history.
  foldTimer = setTimeout(() => {
    foldTimer = null;
    if (!cleared && hasActiveEntry && !resumeProbeActive) foldIntoHistory();
  }, 600);

  document.addEventListener?.('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistHidden('hide');
    else if (document.visibilityState === 'visible') startResume('vis');
  });
  window.addEventListener?.('pagehide', (e: Event) => {
    persistHidden((e as PageTransitionEvent).persisted ? 'pagehide-bf' : 'pagehide');
  });
  window.addEventListener?.('pageshow', (e: Event) => {
    const persisted = Boolean((e as PageTransitionEvent).persisted);
    if (persisted) startResume('pageshow-bf');
    else if (hiddenAt > 0) startResume('pageshow');
    else if (!cleared && !bootPageshowLogged && hasActiveEntry && current.kind === 'boot') {
      bootPageshowLogged = true;
      noteRuntimeEvent('pageshow');
    }
  });
  // Page Lifecycle `resume` event (fires on browsers supporting freeze/resume).
  document.addEventListener?.('resume', () => startResume('resume'));
  window.addEventListener?.('blur', () => {
    if (cleared) return;
    blurAt = Date.now();
    blurMono = nowMs();
  });
  window.addEventListener?.('focus', () => {
    if (cleared) return;
    if (hiddenAt > 0) {
      startResume('focus');
    } else if (activeResumePerf !== null && nowMs() - activeResumePerf < RESUME_COALESCE_MS) {
      startResume('focus');
    } else if (blurAt > 0) {
      const blurGap = Date.now() - blurAt;
      if (blurGap >= BLUR_RESUME_MIN_MS) {
        startResume('focus-blur');
      } else {
        blurAt = 0;
        blurMono = 0;
        if (blurGap >= BLUR_EVENT_MIN_MS) noteRuntimeEvent(`focus-blur:${Math.round(blurGap / 1000)}s`);
        startHeartbeat();
      }
    } else {
      if (!bootFocusLogged && hasActiveEntry && current.kind === 'boot') {
        bootFocusLogged = true;
        noteRuntimeEvent('focus');
      }
      startHeartbeat();
    }
  });
  window.addEventListener?.('online', () => noteRuntimeEvent('online'));
  window.addEventListener?.('offline', () => noteRuntimeEvent('offline'));

  const bootEntry = current;
  window.addEventListener?.('load', () => {
    setTimeout(() => {
      if (!swProbeStarted && !cleared && current === bootEntry) {
        swProbeStarted = true;
        void probeServiceWorkerAndCaches(bootEntry, true);
      }
    }, 1500);
  });
  window.addEventListener?.('error', (e: Event) => {
    const msg = (e as ErrorEvent).message || 'error';
    pushError('err', msg);
  });
  window.addEventListener?.('unhandledrejection', (e: Event) => {
    const reason = (e as PromiseRejectionEvent).reason;
    pushError('rej', reason instanceof Error ? reason.message : String(reason ?? 'rejected'));
  });
  // Consolidated post-boot save + SW/cache probe (also covers cases where load already fired).
  postBootTimer = setTimeout(() => {
    postBootTimer = null;
    if (cleared || current !== bootEntry) return;
    if (!bootEntry.dom || !bootEntry.dom.some((d) => d.startsWith('2s='))) recordDomSnapshot(bootEntry, '2s', true);
    if (!swProbeStarted) {
      swProbeStarted = true;
      void probeServiceWorkerAndCaches(bootEntry, true);
    } else {
      saveCurrentEntry();
    }
  }, 2000);
  // Schedule opt-in auto-upload AFTER all 8s boot probes settle so upload adds 0ms to startup.
  bootUploadTimer = setTimeout(() => {
    bootUploadTimer = null;
    if (cleared || current !== bootEntry) return;
    stopLcpObserver();
    if (isBootLogAutoSendEnabled()) {
      saveCurrentEntry();
      void uploadSingleEntry(bootEntry, false);
    }
  }, BOOT_UPLOAD_DELAY_MS);
  (bootUploadTimer as unknown as { unref?: () => void }).unref?.();

  const w = window as unknown as { __doselyBootLog?: () => string; __doselyClearBootLog?: () => void };
  w.__doselyBootLog = formatBootLog;
  w.__doselyClearBootLog = () => clearBootLog({ keepLogging: true });
}

export function noteMainStart(): void {
  try {
    attachLifecycleListeners();
    if (current.kind === 'boot' && current.entryMs === null) {
      current.entryMs = nowMs();
      dirty = true;
    }
  } catch {
    /* diagnostics must never affect boot */
  }
}

export function noteKeysLoaded(): void {
  try {
    if (current.kind === 'boot' && current.keysMs === null) {
      current.keysMs = nowMs();
      dirty = true;
    }
  } catch {
    /* ignore */
  }
}

export function notePreloadDone(timedOut: boolean): void {
  try {
    if (current.kind === 'boot' && current.preloadEndMs === null) {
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
    if (current.kind === 'boot' && current.mountMs === null) {
      current.mountMs = nowMs();
      recordDomSnapshot(current, 'mount', true);
      dirty = true;
      if (listenersAttached) {
        startBootWatchdog(current);
        startBootRafProbe(current);
      }
    }
  } catch {
    /* ignore */
  }
}

export function noteMedsLoaded(hydrated: boolean): void {
  try {
    if (current.kind === 'boot') {
      if (current.hydrated === null) current.hydrated = hydrated;
      if (current.medsMs === null) {
        const target = current;
        const medsPerf = nowMs();
        const medsWall = Date.now();
        const hiddenNow = typeof document !== 'undefined' && document.visibilityState === 'hidden';
        target.medsMs = medsPerf;
        recordDomSnapshot(target, 'meds', true);
        dirty = true;
        // Skip double-rAF while page is hidden (WebKit pauses rAF until reveal, which would look like a huge fake paint delay).
        if (hiddenNow) {
          target.medsPaintDom = 'hidden';
        } else if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => {
            if (cleared || current !== target) return;
            requestAnimationFrame(() => {
              if (cleared || current !== target) return;
              const p = nowMs();
              target.rafAfterMedsMs = p;
              target.rafAfterMedsDeltaMs = Math.max(0, p - medsPerf);
              target.rafAfterMedsWallMs = Math.max(0, Date.now() - medsWall);
              target.medsPaintDom = snapshotDom(false);
              dirty = true;
              if (listenersAttached) scheduleSave(400);
            });
          });
        }
        // Ensure slow launches (>2s) still persist medsMs promptly into the small CUR_KEY.
        if (listenersAttached) scheduleSave(400);
      }
    }
  } catch {
    /* ignore */
  }
}

/**
 * Remove every diagnostic key from this device.
 * - Default (`keepLogging: false`, used by sign-out / account deletion / wipe): latches `cleared = true`
 *   permanently for this session so zero post-wipe data can be written back, even if Clear is clicked later.
 * - `keepLogging: true` (used ONLY by the manual Clear button in BootLogPanel): wipes stored logs
 *   cleanly while keeping resume listeners armed (unless a privacy wipe already occurred).
 */
export function clearBootLog(opts?: { keepLogging?: boolean }): void {
  const keepLogging = Boolean(opts?.keepLogging);
  // A privacy wipe (`keepLogging: false`) is one-way for the rest of this session and cannot be undone by manual Clear.
  cleared = cleared || !keepLogging;
  hasActiveEntry = false;
  pendingFold = [];
  observedResourceKeys.clear();
  foldedPrevious = true;
  dirty = false;
  cachedCount = 0;
  activeResumePerf = null;
  resumeSeq++;
  current.provider = 'none';
  current.e2ee = '-';
  stopWatchdog();
  stopBootWatchdog();
  stopBootRafProbe();
  stopLcpObserver();
  readSeed().detachResize?.();
  if (flushTimer !== null) {
    clearTimeout(flushTimer);
    flushTimer = null;
    flushDueAt = 0;
  }
  if (foldTimer !== null) {
    clearTimeout(foldTimer);
    foldTimer = null;
  }
  if (postBootTimer !== null) {
    clearTimeout(postBootTimer);
    postBootTimer = null;
  }
  if (resumeSwTimer !== null) {
    clearTimeout(resumeSwTimer);
    resumeSwTimer = null;
  }
  if (bootUploadTimer !== null) {
    clearTimeout(bootUploadTimer);
    bootUploadTimer = null;
  }
  if (t0TickTimer !== null) {
    clearTimeout(t0TickTimer);
    t0TickTimer = null;
  }
  if (cleared) stopHeartbeat();
  try {
    localStorage.removeItem(LOG_KEY);
    localStorage.removeItem(CUR_KEY);
    localStorage.removeItem(LAST_HIDDEN_KEY);
    localStorage.removeItem(LAST_EXIT_KEY);
    if (cleared) {
      localStorage.removeItem(AUTO_SEND_KEY);
      localStorage.removeItem(BADGE_KEY);
    }
  } catch {
    /* ignore */
  }
  scheduleNotifyUpdates(0);
}

const fmtMs = (v: number | null | undefined) => (typeof v === 'number' && Number.isFinite(v) ? `${v}ms` : '-');
const fmtBytes = (n: number | null | undefined) =>
  typeof n !== 'number' || !Number.isFinite(n) ? '-' : n === 0 ? '0B' : n >= 1024 ? `${(n / 1024).toFixed(1)}KB` : `${n}B`;

function formatEntry(e: BootEntry, index: number, total: number): string {
  const isResume = e.kind === 'resume';
  const kindTag = isResume ? `RESUME(${e.trigger || 'vis'})` : `BOOT(${e.navType || '-'})`;
  const lines: string[] = [
    `#${total - index} ${e.at || '-'} | ${kindTag} | ${e.build || '-'} | ${e.displayMode || '-'} | ${e.ua || '-'}`,
  ];
  if (isResume) {
    const bgWall = typeof e.bgGapSec === 'number' ? `${e.bgGapSec}s` : '-';
    const bgMono = typeof e.bgMonoSec === 'number' ? `${e.bgMonoSec}s` : '-';
    lines.push(
      `  env: online=${e.online ? 'y' : 'n'} acct=${e.provider || '-'}(e2ee:${e.e2ee || '-'}) bgWall=${bgWall} bgMono=${bgMono} prevHide=${e.prevExit || '-'}`,
    );
    const raf1 = `${fmtMs(e.raf1Ms)}(w:${fmtMs(e.raf1WallMs)})`;
    const raf2 = `${fmtMs(e.raf2Ms)}(w:${fmtMs(e.raf2WallMs)})`;
    const stallTail = Array.isArray(e.stalls) && e.stalls.length ? ` stalls=[${e.stalls.join(', ')}]` : '';
    lines.push(`  resume: t0Tick=${fmtMs(e.t0TickMs)} raf1=${raf1} raf2=${raf2} maxStall=${fmtMs(e.maxStallMs)}${stallTail}`);
  } else {
    const stallTail =
      typeof e.maxStallMs === 'number' && e.maxStallMs > 0
        ? ` maxStall=${e.maxStallMs}ms${Array.isArray(e.stalls) && e.stalls.length ? `[${e.stalls.join(',')}]` : ''}`
        : '';
    const foldPart = e.foldInfo ? ` fold=${e.foldInfo}` : '';
    const themePart = e.colorScheme ? ` theme=${e.colorScheme}` : '';
    const rawPart =
      e.rawNav && typeof e.rawNav === 'object'
        ? ` raw(ws=${e.rawNav.ws ?? '-'},fs=${e.rawNav.fs ?? '-'},rq=${e.rawNav.rq ?? '-'},rs=${e.rawNav.rs ?? '-'})`
        : '';
    const medsRafPart =
      typeof e.rafAfterMedsMs === 'number'
        ? ` medsRaf=${e.rafAfterMedsMs}ms(+${e.rafAfterMedsDeltaMs ?? '-'}ms/w:${fmtMs(e.rafAfterMedsWallMs)},${e.medsPaintDom || '-'})`
        : e.medsPaintDom === 'hidden'
          ? ' medsRaf=-(hidden)'
          : '';
    lines.push(
      `  env: online=${e.online ? 'y' : 'n'} vis=${e.visAtBoot || '-'}${themePart} acct=${e.provider || '-'}(e2ee:${e.e2ee || '-'}) bg=${typeof e.bgGapSec === 'number' ? `${e.bgGapSec}s` : 'fresh'} prevExit=${e.prevExit || '-'}`,
      `  nav(${e.navType || '-'}, redir=${e.redirects ?? 0}): proto=${e.proto || '-'} xfer=${fmtBytes(e.xfer)} enc=${fmtBytes(e.encBytes)} dec=${fmtBytes(e.decBytes)}${rawPart}`,
      `  net: swBoot=${fmtMs(e.swBoot)} dns=${fmtMs(e.dns)} tcp=${fmtMs(e.tcp)} tls=${fmtMs(e.tls)} swWait=${fmtMs(e.swWait)} ttfb=${fmtMs(e.ttfb)} dl=${fmtMs(e.htmlDl)} respEnd=${fmtMs(e.respEnd)} dom=${fmtMs(e.domInt)} dcl=${fmtMs(e.dcl)} load=${fmtMs(e.loadEnd)}`,
      `  paint: fcp=${fmtMs(e.fcpMs)}${typeof e.lcpMs === 'number' ? ` lcp=${e.lcpMs}ms` : ''} raf=${fmtMs(e.rafMs)} script=${fmtMs(e.scriptMs)} entry=${fmtMs(e.entryMs)}${stallTail}${foldPart}`,
      `  load: warmData=${fmtMs(e.warmDataMs)} warmKeys=${fmtMs(e.warmKeysMs)} keys=${fmtMs(e.keysMs)} preload=${fmtMs(e.preloadEndMs)}${e.preloadTimedOut ? '(TIMEOUT)' : ''} mount=${fmtMs(e.mountMs)} meds=${fmtMs(e.medsMs)} hydrated=${e.hydrated === null || e.hydrated === undefined ? '-' : e.hydrated ? 'y' : 'n'}${medsRafPart}`,
    );
    if (typeof e.rafFrames === 'number' && e.rafFrames > 0) {
      const gapTail = Array.isArray(e.rafGaps) && e.rafGaps.length ? ` gaps=[${e.rafGaps.join(', ')}]` : '';
      lines.push(`  raf: frames=${e.rafFrames} maxGap=${fmtMs(e.maxRafGapMs)}${gapTail}`);
    }
    if (e.initVp || typeof e.resizeMs === 'number' || (Array.isArray(e.resizes) && e.resizes.length > 0)) {
      const resStr =
        Array.isArray(e.resizes) && e.resizes.length > 0
          ? `[${e.resizes.map((r) => `${r.ms}ms->${r.vp || '-'}(vvH=${r.vvH ?? '-'})`).join(', ')}]`
          : typeof e.resizeMs === 'number'
            ? `${e.resizeMs}ms->${e.resizeVp || '-'}(vvH=${e.resizeVvH ?? '-'})`
            : 'none';
      lines.push(
        `  vp: init=${e.initVp || '-'}(vvH=${e.initVvH ?? '-'},scrH=${e.screenH ?? '-'},dpr=${e.dpr ?? '-'}) resize=${resStr}`,
      );
    }
  }
  if (Array.isArray(e.dom) && e.dom.length) {
    lines.push(`  dom: ${e.dom.join(' ')}`);
  }
  if (e.sw && typeof e.sw === 'object') {
    const cachesList = Array.isArray(e.sw.caches) && e.sw.caches.length ? ` caches=[${e.sw.caches.join(',')}]` : '';
    const htmlPart =
      e.sw.htmlCached === null || e.sw.htmlCached === undefined ? '' : ` htmlCached=${e.sw.htmlCached ? 'y' : 'n'}(${e.sw.shellEntries ?? '-'})`;
    const regMsPart = typeof e.sw.regMs === 'number' ? ` regMs=${e.sw.regMs}ms` : '';
    lines.push(
      `  sw: ctrl=${e.sw.ctrl || '-'}(api=${e.sw.ctrlHasApi ? 'y' : 'n'}) reg=${e.sw.regActive || '-'}/${e.sw.regWaiting || '-'}/${e.sw.regInstalling || '-'}${regMsPart} preload=${e.sw.navPreload || '-'}${htmlPart}${cachesList}`,
    );
  }
  if (Array.isArray(e.resources) && e.resources.length) {
    lines.push(
      `  res: ${e.resources
        .filter((r) => r && typeof r === 'object')
        .map((r) => `${r.name || '-'}@${r.start >= 0 ? `+${r.start}` : r.start}+${r.dur ?? 0}ms(${fmtBytes(r.xfer)},${r.proto || '-'})`)
        .join(', ')}`,
    );
  }
  if (Array.isArray(e.events) && e.events.length) lines.push(`  events: ${e.events.join(' -> ')}`);
  if (Array.isArray(e.errors) && e.errors.length) lines.push(`  errors: ${e.errors.join(' | ')}`);
  return lines.join('\n');
}

/** Number of recorded launches & background resumes (cached in memory so AccountMenu renders never re-parse localStorage). */
export function bootLogCount(): number {
  if (cachedCount !== null) return cachedCount;
  try {
    const entries = readBootLog();
    cachedCount = Math.min(MAX_ENTRIES, entries.length);
    return cachedCount;
  } catch {
    return cleared || !hasActiveEntry ? 0 : 1;
  }
}

/** Read-only formatter for the full chronological log (newest first); never writes to localStorage. */
export function formatBootLog(): string {
  try {
    if (!cleared && hasActiveEntry) capturePerformanceSnapshot();
    const entries = readBootLog();
    if (!entries.length) {
      if (cleared) return 'Log cleared.';
      return hasActiveEntry ? formatEntry(current, 0, 1) : 'Log cleared. Next launch or background reopen will appear here.';
    }
    const newestFirst = [...entries].reverse();
    return newestFirst.map((e, i) => formatEntry(e, i, newestFirst.length)).join('\n\n');
  } catch {
    return 'Startup log unavailable.';
  }
}

/** Reset module state for unit tests. */
export function _resetBootTimingForTest(): void {
  stopHeartbeat();
  stopWatchdog();
  stopBootWatchdog();
  stopBootRafProbe();
  stopLcpObserver();
  readSeed().detachResize?.();
  bootWatchdogStarted = false;
  bootRafStarted = false;
  bootFocusLogged = false;
  bootPageshowLogged = false;
  badgeOriginWall = Date.now();
  if (flushTimer !== null) clearTimeout(flushTimer);
  if (foldTimer !== null) clearTimeout(foldTimer);
  if (postBootTimer !== null) clearTimeout(postBootTimer);
  if (resumeSwTimer !== null) clearTimeout(resumeSwTimer);
  if (bootUploadTimer !== null) clearTimeout(bootUploadTimer);
  if (t0TickTimer !== null) clearTimeout(t0TickTimer);
  if (notifyTimer !== null) clearTimeout(notifyTimer);
  flushTimer = null;
  flushDueAt = 0;
  foldTimer = null;
  postBootTimer = null;
  resumeSwTimer = null;
  bootUploadTimer = null;
  t0TickTimer = null;
  notifyTimer = null;
  lastUploadedById.clear();
  hiddenAt = 0;
  hiddenMono = 0;
  hiddenReason = '-';
  blurAt = 0;
  blurMono = 0;
  lastHiddenPersistMs = 0;
  activeResumePerf = null;
  resumeProbeActive = false;
  resumeSeq = 0;
  pendingFold = [];
  observedResourceKeys.clear();
  hasActiveEntry = true;
  entryPerfOrigin = 0;
  dirty = true;
  foldedPrevious = false;
  cleared = false;
  listenersAttached = false;
  swProbeStarted = false;
  cachedCount = null;
  updateListeners.clear();
  current = makeBootEntry();
}
