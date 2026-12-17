// TEMP_BOOT_LOG: remove with src/lib/bootTiming.ts after iOS startup diagnosis.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetBootTimingForTest,
  _shortUaForTest,
  bootLogCount,
  clearBootLog,
  formatBootLog,
  getBootBadgeState,
  isBootLogAutoSendEnabled,
  isBootLogBadgeEnabled,
  noteKeysLoaded,
  noteMainStart,
  noteMedsLoaded,
  notePreloadDone,
  noteReactMount,
  noteRuntimeEvent,
  onBootLogUpdate,
  readBootLog,
  setBootLogAutoSendEnabled,
  setBootLogBadgeEnabled,
} from './bootTiming';

function makeStorage() {
  const map = new Map<string, string>();
  const setCalls: string[] = [];
  return {
    map,
    setCalls,
    api: {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        setCalls.push(k);
        map.set(k, v);
      },
      removeItem: (k: string) => map.delete(k),
    },
  };
}

function makeFakeRoot(screen: 'app+tiles' | 'loading' | 'empty' = 'app+tiles', height = 844, onRect?: () => void) {
  return {
    childNodes: screen === 'empty' ? [] : [{}],
    getBoundingClientRect: () => {
      onRect?.();
      return { height };
    },
    querySelector: (sel: string) => {
      if (screen === 'app+tiles') return sel === '.app' || sel === '.tile' ? {} : null;
      if (screen === 'loading') return sel === '.app' || sel === '.sync-note .spinner' ? {} : null;
      return null;
    },
  };
}

describe('bootTiming', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.unstubAllGlobals();
    _resetBootTimingForTest();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    _resetBootTimingForTest();
  });

  it('reports the real iOS version when Safari 26+ freezes the UA OS version at 18.x', () => {
    vi.stubGlobal('navigator', {
      userAgent:
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/27.3 Mobile/15E148 Safari/604.1',
    });
    expect(_shortUaForTest()).toBe('iPhone iOS/27.3(ua:18.7) Safari/27.3');
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 Version/18.4 Mobile/15E148 Safari/604.1',
    });
    expect(_shortUaForTest()).toBe('iPhone iOS/18.4 Safari/18.4');
  });

  it('writes only the small CUR_KEY during a launch, folds once on the next launch, and redacts cross-origin paths', async () => {
    const store = makeStorage();
    store.api.setItem('medtracker.session', JSON.stringify({ id: 'firebase:u1', provider: 'google' }));
    store.api.setItem('medtracker.e2ee.u1', '1');
    vi.stubGlobal('localStorage', store.api);

    let now = 40;
    const navEntry = {
      type: 'navigate',
      redirectCount: 0,
      workerStart: 10,
      fetchStart: 35,
      domainLookupStart: 0,
      domainLookupEnd: 0,
      connectStart: 0,
      connectEnd: 0,
      secureConnectionStart: 0,
      requestStart: 36,
      responseStart: 42,
      responseEnd: 46,
      domInteractive: 52,
      domContentLoadedEventEnd: 54,
      loadEventEnd: 88,
      transferSize: 0,
      encodedBodySize: 7000,
      decodedBodySize: 23500,
      nextHopProtocol: 'h3',
      startTime: 0,
    };
    const resEntry = {
      name: 'https://dosely-meds.pages.dev/assets/index-abc.js',
      startTime: 22,
      duration: 14,
      fetchStart: 22,
      responseStart: 30,
      transferSize: 0,
      nextHopProtocol: 'h3',
    };
    const avatarEntry = {
      name: 'https://lh3.googleusercontent.com/a/ACg8ocSecretPhotoId123456=s128-c',
      startTime: 30,
      duration: 12,
      fetchStart: 30,
      responseStart: 40,
      transferSize: 4096,
      nextHopProtocol: 'h3',
    };
    const dataUrlEntry = {
      name: 'data:image/webp;base64,SECRET_AVATAR_BYTES_SHOULD_NOT_BE_LOGGED',
      startTime: 25,
      duration: 1,
      fetchStart: 25,
      responseStart: 26,
      transferSize: 0,
      nextHopProtocol: '',
    };
    const mockCache = {
      match: vi.fn(async () => new Response('ok')),
      keys: vi.fn(async () => [{ url: 'https://dosely-meds.pages.dev/' }, { url: 'https://dosely-meds.pages.dev/a.js' }]),
    };
    vi.stubGlobal('caches', {
      keys: vi.fn(async () => ['dosely-shell-/-abc123']),
      open: vi.fn(async () => mockCache),
    });
    vi.stubGlobal('location', { href: 'https://dosely-meds.pages.dev/', origin: 'https://dosely-meds.pages.dev' });
    vi.stubGlobal('window', {
      innerWidth: 393,
      innerHeight: 852,
      __doselyPerf: {
        scriptMs: 38,
        rafMs: 49,
        timeOrigin: 1_700_000_120_000,
        lastHiddenAt: 1_700_000_000_000,
        lastExit: 'hide',
        visAtBoot: 'visible',
      },
      __doselyWarm: {
        data: { promise: Promise.resolve({}) },
        keys: { promise: Promise.resolve({}) },
      },
      addEventListener() {},
      removeEventListener() {},
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      hasFocus: () => true,
      getElementById: () => makeFakeRoot('app+tiles'),
      addEventListener() {},
      removeEventListener() {},
    });
    vi.stubGlobal('navigator', {
      userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_4 like Mac OS X) AppleWebKit/605.1.15 Version/18.4 Mobile/15E148 Safari/604.1',
      standalone: true,
      onLine: true,
      serviceWorker: {
        controller: { state: 'activated', scriptURL: 'https://dosely-meds.pages.dev/sw.js?api=https%3A%2F%2Fexample.com' },
        getRegistration: vi.fn(async () => ({
          active: { state: 'activated' },
          waiting: null,
          installing: null,
          navigationPreload: { getState: async () => ({ enabled: false }) },
        })),
      },
    });
    vi.stubGlobal('performance', {
      timeOrigin: 1_700_000_120_000,
      now: () => now,
      getEntriesByType: (t: string) => (t === 'navigation' ? [navEntry] : t === 'resource' ? [resEntry, avatarEntry, dataUrlEntry] : []),
      getEntriesByName: (n: string) => (n === 'first-contentful-paint' ? [{ startTime: 48.4 }] : []),
    });

    _resetBootTimingForTest();
    noteMainStart();
    await Promise.resolve();
    now = 55;
    noteKeysLoaded();
    now = 68;
    notePreloadDone(false);
    now = 70;
    noteReactMount();
    now = 84;
    noteMedsLoaded(true);

    // Auto-save + SW/cache probe write only the small CUR_KEY (never rewriting history during launch #1).
    await vi.advanceTimersByTimeAsync(2200);
    expect(store.setCalls.filter((k) => k === 'medtracker.bootLog')).toHaveLength(0);
    expect(store.setCalls.filter((k) => k === 'medtracker.bootLog.cur').length).toBeGreaterThanOrEqual(1);
    expect(readBootLog()).toHaveLength(1);
    expect(bootLogCount()).toBe(1);

    // formatBootLog() is strictly read-only and never writes to localStorage (M3/L7).
    const writesBeforeFormat = store.setCalls.length;
    const log = formatBootLog();
    expect(store.setCalls.length).toBe(writesBeforeFormat);
    expect(log).toContain('BOOT(navigate) | ');
    expect(log).toContain('ios-standalone | iPhone iOS/18.4 Safari/18.4');
    expect(log).toContain('acct=google(e2ee:on) bg=120s prevExit=hide');
    expect(log).toContain('swBoot=25ms');
    expect(log).toContain('fcp=48ms raf=49ms script=38ms entry=40ms');
    expect(log).toContain('keys=55ms preload=68ms mount=70ms meds=84ms hydrated=y');
    expect(log).toContain('dom: mount=app+tiles(h=844,vp=393x852,v=v,f=y)');
    expect(log).toContain('ctrl=activated(api=y) reg=activated/none/none regMs=0ms preload=off htmlCached=y(2)');
    expect(log).toContain('index-abc.js@+22+14ms(0B,h3)');
    // Cross-origin resources log hostname only (never Google photo IDs), and data: URLs / UIDs are excluded.
    expect(log).toContain('lh3.googleusercontent.com@+30+12ms(4.0KB,h3)');
    expect(log).not.toContain('ACg8ocSecretPhotoId');
    expect(log).not.toContain('firebase:u1');
    expect(log).not.toContain('SECRET_AVATAR_BYTES');

    // Second launch folds launch #1 into LOG_KEY once and writes launch #2 to CUR_KEY.
    store.setCalls.length = 0;
    vi.stubGlobal('window', {
      innerWidth: 393,
      innerHeight: 852,
      __doselyPerf: { scriptMs: 12, rafMs: 18, timeOrigin: 1_700_000_300_000, lastHiddenAt: 0, lastExit: '', visAtBoot: 'visible' },
      addEventListener() {},
      removeEventListener() {},
    });
    _resetBootTimingForTest();
    noteMainStart();
    // Simulate a slow launch where meds arrive after the 2s timer: noteMedsLoaded still saves medsMs (L3).
    await vi.advanceTimersByTimeAsync(2200);
    now = 3400;
    noteMedsLoaded(false);
    await vi.advanceTimersByTimeAsync(500);

    expect(store.setCalls.filter((k) => k === 'medtracker.bootLog')).toHaveLength(1);
    expect(readBootLog()).toHaveLength(2);
    expect(formatBootLog()).toContain('#2 ');
    expect(formatBootLog()).toContain('meds=3400ms');
    expect(formatBootLog()).toContain('#1 ');

    // Privacy wipe (`clearBootLog()`) removes all 4 keys and permanently blocks further logging,
    // even if manual Clear (`keepLogging: true`) is called afterwards (M1).
    clearBootLog();
    clearBootLog({ keepLogging: true });
    noteRuntimeEvent('after-wipe');
    expect(readBootLog()).toHaveLength(0);
    expect(store.map.has('medtracker.bootLog')).toBe(false);
    expect(store.map.has('medtracker.bootLog.cur')).toBe(false);
    expect(store.map.has('medtracker.lastHiddenAt')).toBe(false);
    expect(store.map.has('medtracker.lastExit')).toBe(false);
    expect(bootLogCount()).toBe(0);
    expect(formatBootLog()).toBe('Log cleared.');
  });

  it('logs iOS background reopens as RESUME entries with deferred fold (M2), async panel notify (M3), non-layout t0 (L6), and ID redaction (L8)', async () => {
    const store = makeStorage();
    vi.stubGlobal('localStorage', store.api);
    vi.setSystemTime(new Date('2026-12-17T10:00:00.000Z'));

    let now = 100;
    let screenState: 'app+tiles' | 'loading' | 'empty' = 'app+tiles';
    let rectCalls = 0;
    const resources: Array<{
      name: string;
      startTime: number;
      duration: number;
      fetchStart: number;
      responseStart: number;
      transferSize: number;
      nextHopProtocol: string;
    }> = [];
    const docListeners = new Map<string, (e?: unknown) => void>();
    const winListeners = new Map<string, (e?: unknown) => void>();
    const doc = {
      visibilityState: 'visible',
      hasFocus: () => true,
      getElementById: () => makeFakeRoot(screenState, 844, () => rectCalls++),
      addEventListener: (ev: string, fn: (e?: unknown) => void) => docListeners.set(ev, fn),
      removeEventListener() {},
    };
    vi.stubGlobal('location', { href: 'https://dosely-meds.pages.dev/', origin: 'https://dosely-meds.pages.dev' });
    vi.stubGlobal('window', {
      innerWidth: 393,
      innerHeight: 852,
      __doselyPerf: { scriptMs: 20, rafMs: 25, timeOrigin: Date.now(), lastHiddenAt: 0, lastExit: '', visAtBoot: 'visible' },
      addEventListener: (ev: string, fn: (e?: unknown) => void) => winListeners.set(ev, fn),
      removeEventListener() {},
    });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('navigator', {
      onLine: true,
      userAgent: 'iPhone',
      serviceWorker: {
        controller: { state: 'activated', scriptURL: 'https://dosely-meds.pages.dev/sw.js' },
        getRegistration: vi.fn(async () => ({
          active: { state: 'activated' },
          waiting: null,
          installing: null,
        })),
      },
    });
    let rafNextId = 1;
    let rafTimer: ReturnType<typeof setTimeout> | null = null;
    const rafPending = new Map<number, () => void>();
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      const id = rafNextId++;
      rafPending.set(id, cb);
      if (rafTimer === null) {
        rafTimer = setTimeout(() => {
          rafTimer = null;
          now += 16;
          const batch = [...rafPending.values()];
          rafPending.clear();
          for (const fn of batch) fn();
        }, 16);
      }
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafPending.delete(id);
      if (rafPending.size === 0 && rafTimer !== null) {
        clearTimeout(rafTimer);
        rafTimer = null;
      }
    });
    vi.stubGlobal('performance', {
      timeOrigin: Date.now(),
      now: () => now,
      getEntriesByType: (t: string) => (t === 'resource' ? resources : []),
      getEntriesByName: () => [],
    });

    _resetBootTimingForTest();
    noteMainStart();
    now = 1220;
    notePreloadDone(true);
    noteReactMount();
    now = 1850;
    noteMedsLoaded(false);
    await vi.advanceTimersByTimeAsync(700); // quiet initial fold

    // Back-to-back visibilitychange:hidden + pagehide within 250ms coalesce into one CUR_KEY write (zero LOG_KEY writes).
    store.setCalls.length = 0;
    doc.visibilityState = 'hidden';
    docListeners.get('visibilitychange')?.();
    winListeners.get('pagehide')?.({ persisted: true });
    expect(store.api.getItem('medtracker.lastExit')).toBe('pagehide-bf');
    expect(store.setCalls.filter((k) => k === 'medtracker.bootLog.cur')).toHaveLength(1);
    expect(store.setCalls.filter((k) => k === 'medtracker.bootLog')).toHaveLength(0);

    // Subscribe as if BootLogPanel is already open when the user returns (M3).
    const onUpdate = vi.fn();
    onBootLogUpdate(onUpdate);

    // Simulate 15 minutes suspended in iOS background (wall clock advances ~900s, monotonic performance.now freezes).
    vi.setSystemTime(new Date('2026-12-17T10:15:00.000Z'));
    now += 5000;
    screenState = 'loading';
    doc.visibilityState = 'visible';

    // Coalesce pageshow(persisted) + visibilitychange:visible + focus into a SINGLE RESUME entry.
    store.setCalls.length = 0;
    rectCalls = 0;
    winListeners.get('pageshow')?.({ persisted: true });
    now += 4;
    docListeners.get('visibilitychange')?.();
    now += 6;
    winListeners.get('focus')?.();

    // Zero synchronous localStorage writes, zero layout reads (L6), and zero synchronous panel notifications (M3) at t0!
    expect(store.setCalls).toHaveLength(0);
    expect(rectCalls).toBe(0);
    expect(onUpdate).toHaveBeenCalledTimes(0);
    expect(bootLogCount()).toBe(2);

    // Runtime milestones, post-resume resource, and error containing both an email and a Firebase UID (L8).
    noteRuntimeEvent('idb-reopen');
    noteRuntimeEvent('sync:synced/unlocked');
    resources.push({
      name: 'https://firestore.googleapis.com/google.firestore.v1.Firestore/Listen?secret=1',
      startTime: now + 40,
      duration: 180,
      fetchStart: now + 40,
      responseStart: now + 120,
      transferSize: 512,
      nextHopProtocol: 'h2',
    });
    winListeners.get('error')?.({ message: 'denied users/AbCdEf1234567890GhIjKlMn/meds for user@example.com' });

    // Even after raf2 + SW probe + 1s DOM tick, ZERO LOG_KEY/CUR_KEY writes occur inside the 4s probe window (M2)!
    await vi.advanceTimersByTimeAsync(250);
    expect(rectCalls).toBeGreaterThan(0); // paint snapshot measures layout after raf2
    expect(onUpdate).toHaveBeenCalled(); // async notification fired after paint
    expect(store.setCalls).toHaveLength(0);

    screenState = 'app+tiles';
    now += 1000;
    await vi.advanceTimersByTimeAsync(200);
    expect(store.setCalls).toHaveLength(0);

    // Once the 4s probe finishes, fold + CUR_KEY persist cleanly ONCE outside the measured window.
    now += 3500;
    await vi.advanceTimersByTimeAsync(4000);
    expect(store.setCalls.filter((k) => k === 'medtracker.bootLog')).toHaveLength(1);
    expect(store.setCalls.filter((k) => k === 'medtracker.bootLog.cur')).toHaveLength(1);

    const entries = readBootLog();
    expect(entries).toHaveLength(2);
    expect(entries[0]?.kind).toBe('boot');
    expect(entries[1]?.kind).toBe('resume');
    expect(entries[1]?.trigger).toBe('pageshow-bf');

    const report = formatBootLog();
    expect(report.startsWith('#2 ')).toBe(true);
    expect(report).toContain('RESUME(pageshow-bf)');
    expect(report).toContain('bgWall=899s bgMono=5s prevHide=pagehide-bf');
    expect(report).toContain('raf1=26ms(w:16ms)');
    expect(report).toContain('raf2=42ms(w:32ms)');
    expect(report).toContain('maxStall=');
    expect(report).toContain('t0=loading(v=v,f=y)');
    expect(report).toContain('1s=app+tiles(h=844,vp=393x852,v=v,f=y)');
    expect(report).toContain('firestore.googleapis.com@+');
    expect(report).not.toContain('secret=1');
    expect(report).toContain('pageshow-bf@+0ms -> vis@+4ms -> focus@+10ms -> idb-reopen@+10ms -> sync:synced/unlocked@+10ms');
    expect(report).toContain('err@+10ms:denied users/[id]/meds for [email]');
    expect(report).not.toContain('AbCdEf1234567890GhIjKlMn');
    expect(report).not.toContain('user@example.com');
    expect(report).toContain('#1 ');
    expect(report).toContain('preload=1220ms(TIMEOUT)');
  });

  it('prevents H1 main-thread freeze mislabeling, M4 hidden-boot splitting, L1 rapid hide-show-hide drops, L2 blur noise, and L4 t0 event eviction', async () => {
    const store = makeStorage();
    vi.stubGlobal('localStorage', store.api);
    let wall = Date.parse('2026-12-17T12:00:00.000Z');
    vi.setSystemTime(wall);
    let now = 50;

    const docListeners = new Map<string, (e?: unknown) => void>();
    const winListeners = new Map<string, (e?: unknown) => void>();
    // Start hidden (M4: prerendered/hidden boot).
    const doc = {
      visibilityState: 'hidden',
      hasFocus: () => true,
      getElementById: () => makeFakeRoot('app+tiles'),
      addEventListener: (ev: string, fn: (e?: unknown) => void) => docListeners.set(ev, fn),
      removeEventListener() {},
    };
    vi.stubGlobal('window', {
      innerWidth: 393,
      innerHeight: 852,
      __doselyPerf: { scriptMs: 10, timeOrigin: wall, visAtBoot: 'hidden' },
      addEventListener: (ev: string, fn: (e?: unknown) => void) => winListeners.set(ev, fn),
      removeEventListener() {},
    });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('navigator', { onLine: true, userAgent: 'iPhone' });
    vi.stubGlobal('performance', {
      timeOrigin: wall,
      now: () => now,
      getEntriesByType: () => [],
      getEntriesByName: () => [],
    });

    _resetBootTimingForTest();
    noteMainStart();

    // M4: first visibilitychange:visible on a boot that started hidden must NOT split into a RESUME entry.
    doc.visibilityState = 'visible';
    docListeners.get('visibilitychange')?.();
    expect(readBootLog()).toHaveLength(1);
    expect(readBootLog()[0]?.kind).toBe('boot');

    // H1: a 6s main-thread freeze (BOTH wall AND monotonic jump 6000ms) during boot records an `hb` stall, NOT a fake thaw!
    wall += 6000;
    now += 6000;
    vi.setSystemTime(wall);
    await vi.advanceTimersByTimeAsync(2000);
    expect(readBootLog()).toHaveLength(1);
    expect(readBootLog()[0]?.kind).toBe('boot');
    expect(formatBootLog()).toContain('maxStall=');
    expect(formatBootLog()).toContain('hb+');

    noteMedsLoaded(true);
    wall = Date.now();

    // L2: a 5s blur->focus (e.g. Share Sheet or Control Center) logs a runtime event only, NOT a fake RESUME entry.
    winListeners.get('blur')?.();
    wall += 5000;
    now += 5000;
    vi.setSystemTime(wall);
    winListeners.get('focus')?.();
    expect(readBootLog()).toHaveLength(1);
    expect(formatBootLog()).toContain('focus-blur:5s');

    // L2: a >=10s blur->focus without visibilitychange DOES record a RESUME(focus-blur) entry.
    winListeners.get('blur')?.();
    wall += 12_000;
    now += 100;
    vi.setSystemTime(wall);
    winListeners.get('focus')?.();
    expect(readBootLog()).toHaveLength(2);
    expect(readBootLog()[1]?.trigger).toBe('focus-blur');

    // L4: pushing 25 runtime events keeps the first 6 pinned (`focus-blur@+0ms`) while rotating the tail.
    for (let i = 0; i < 25; i++) noteRuntimeEvent(`sync:${i}`);
    expect(readBootLog()[1]?.events[0]).toBe('focus-blur@+0ms');
    expect(readBootLog()[1]?.events).toHaveLength(20);
    expect(readBootLog()[1]?.events[19]).toContain('sync:24@');

    // L1: rapid hide -> show -> hide within 250ms must NOT drop the second hide!
    wall += 1000;
    now += 1000;
    vi.setSystemTime(wall);
    doc.visibilityState = 'hidden';
    docListeners.get('visibilitychange')?.(); // hide #1
    wall += 50;
    now += 50;
    vi.setSystemTime(wall);
    doc.visibilityState = 'visible';
    docListeners.get('visibilitychange')?.(); // quick show -> entry #3
    wall += 50;
    now += 50;
    vi.setSystemTime(wall);
    doc.visibilityState = 'hidden';
    docListeners.get('visibilitychange')?.(); // hide #2 within 100ms of hide #1!
    expect(readBootLog()).toHaveLength(3);
    expect(readBootLog()[2]?.events.some((e) => e.startsWith('hide@'))).toBe(true);

    // Manual Clear (`keepLogging: true`) wipes stored logs while letting a true silent OS thaw
    // (wall jumped 30s while monotonic froze!) record cleanly as #1 RESUME(thaw).
    doc.visibilityState = 'visible';
    docListeners.get('visibilitychange')?.();
    await vi.advanceTimersByTimeAsync(4200); // finish resume probe
    wall = Date.now();
    clearBootLog({ keepLogging: true });
    expect(readBootLog()).toHaveLength(0);
    expect(bootLogCount()).toBe(0);
    expect(formatBootLog()).toContain('Next launch or background reopen will appear here');

    // True silent OS freeze/thaw: wall clock jumps 30s, monotonic only moves 50ms -> clockDrift = 29950ms >= 3000ms.
    wall += 30_000;
    now += 50;
    vi.setSystemTime(wall);
    await vi.advanceTimersByTimeAsync(2000);
    expect(readBootLog()).toHaveLength(1);
    expect(readBootLog()[0]?.kind).toBe('resume');
    expect(readBootLog()[0]?.trigger).toBe('thaw');
    expect(formatBootLog()).toContain('#1 ');
    expect(formatBootLog()).toContain('RESUME(thaw)');
  });

  it('retains up to 100 launches, handles QuotaExceededError by trimming oldest history, and survives corrupt storage', async () => {
    const store = makeStorage();
    // Seed 99 history launches + 1 previous CUR_KEY + corrupt items to verify filtering and 100-entry cap.
    const existing = Array.from({ length: 99 }, (_, i) => ({
      id: `old-${i}`,
      at: `2026-12-16T00:00:${String(i % 60).padStart(2, '0')}Z`,
    }));
    store.api.setItem('medtracker.bootLog', JSON.stringify([null, { bad: true }, ...existing]));
    store.api.setItem('medtracker.bootLog.cur', JSON.stringify({ id: 'prev-cur', at: '2026-12-16T01:00:00Z' }));
    vi.stubGlobal('localStorage', store.api);
    vi.stubGlobal('window', {
      __doselyPerf: { scriptMs: 5, timeOrigin: NaN },
      addEventListener() {},
      removeEventListener() {},
    });
    vi.stubGlobal('document', { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} });
    vi.stubGlobal('navigator', { onLine: true, userAgent: 'iPhone' });
    vi.stubGlobal('performance', { now: () => 10, getEntriesByType: () => [], getEntriesByName: () => [] });

    _resetBootTimingForTest();
    // Formatting with partial/corrupt stored entries must never throw and keeps newest 100 launches.
    const out = formatBootLog();
    expect(out).toContain('#100 ');
    expect(readBootLog()).toHaveLength(100);
    expect(readBootLog()[0]?.id).toBe('old-1');
    expect(bootLogCount()).toBe(100);

    // QuotaExceededError on history fold drops oldest entries until it fits, never throwing.
    let savedHistoryLen = 0;
    vi.stubGlobal('localStorage', {
      getItem: store.api.getItem,
      removeItem: store.api.removeItem,
      setItem: (k: string, v: string) => {
        if (k === 'medtracker.bootLog' && v.length > 1500) throw new Error('QuotaExceededError');
        if (k === 'medtracker.bootLog') savedHistoryLen = v.length;
        store.api.setItem(k, v);
      },
    });
    // Next launch triggers quiet foldTimer at 600ms under tight quota.
    _resetBootTimingForTest();
    noteMainStart();
    await vi.advanceTimersByTimeAsync(700);
    expect(savedHistoryLen).toBeGreaterThan(0);
    expect(savedHistoryLen).toBeLessThanOrEqual(1500);
    expect(readBootLog().length).toBeGreaterThan(0);
    expect(readBootLog().length).toBeLessThan(100);
  });

  it('captures Phase 1 boot precision fields (initVp, late resize, colorScheme, rawNav, rafAfterMeds, isolated boot watchdog, full fold timing)', async () => {
    const store = makeStorage();
    // Seed a previous CUR_KEY so the 600ms fold runs and logs fold=+Xms:Yms on paint (never polluting events).
    store.api.setItem('medtracker.bootLog.cur', JSON.stringify({ id: 'prev-boot', at: '2026-12-17T10:00:00Z' }));
    let now = 200;
    // Simulate readHistory() JSON.parse taking 35ms (M2: t0 must start BEFORE readHistory).
    vi.stubGlobal('localStorage', {
      ...store.api,
      getItem: (k: string) => {
        if (k === 'medtracker.bootLog') now += 35;
        return store.api.getItem(k);
      },
    });
    vi.setSystemTime(new Date('2026-12-17T11:00:00.000Z'));

    let rectCalls = 0;
    const seed: Record<string, unknown> = {
      scriptMs: 195,
      rafMs: 210,
      timeOrigin: Date.now(),
      visAtBoot: 'visible',
      colorScheme: 'dark',
      initVp: '393x852',
      initVvH: 852,
      screenH: 852,
      dpr: 3,
      resizeMs: null,
      resizeVp: '',
      resizeVvH: null,
    };
    const doc = {
      visibilityState: 'visible',
      hasFocus: () => true,
      getElementById: () => makeFakeRoot('app+tiles', 844, () => rectCalls++),
      addEventListener() {},
      removeEventListener() {},
    };
    vi.stubGlobal('window', {
      innerWidth: 393,
      innerHeight: 793,
      __doselyPerf: seed,
      addEventListener() {},
      removeEventListener() {},
    });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('navigator', { onLine: true, userAgent: 'iPhone' });
    let rafNextId = 1;
    let rafTimer: ReturnType<typeof setTimeout> | null = null;
    const rafPending = new Map<number, () => void>();
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      const id = rafNextId++;
      rafPending.set(id, cb);
      if (rafTimer === null) {
        rafTimer = setTimeout(() => {
          rafTimer = null;
          now += 16;
          const batch = [...rafPending.values()];
          rafPending.clear();
          for (const fn of batch) fn();
        }, 16);
      }
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafPending.delete(id);
      if (rafPending.size === 0 && rafTimer !== null) {
        clearTimeout(rafTimer);
        rafTimer = null;
      }
    });
    vi.stubGlobal('performance', {
      timeOrigin: Date.now(),
      now: () => now,
      getEntriesByType: (t: string) =>
        t === 'navigation'
          ? [{ type: 'navigate', workerStart: 0, fetchStart: 12, requestStart: 98, responseStart: 100, responseEnd: 190 }]
          : [],
      getEntriesByName: () => [{ startTime: 220 }],
    });

    _resetBootTimingForTest();
    noteMainStart();
    now = 240;
    noteReactMount();

    // Simulate Dynamic Island resize occurring AFTER module load (re-read by capturePerformanceSnapshot).
    seed.resizeMs = 265;
    seed.resizeVp = '393x793';
    seed.resizeVvH = 793;

    now = 290;
    noteMedsLoaded(true);

    // Advance past double-rAF (non-layout DOM check on frame 2) and 600ms quiet fold.
    rectCalls = 0;
    await vi.advanceTimersByTimeAsync(50);
    expect(rectCalls).toBe(0); // rafAfterMeds uses snapshotDom(false), never forcing layout!

    // Simulate a 450ms post-meds Firebase stall caught by the isolated boot watchdog (`bw+`).
    await vi.advanceTimersByTimeAsync(600); // triggers fold + boot watchdog ticks
    now += 450;
    await vi.advanceTimersByTimeAsync(200);

    const report = formatBootLog();
    expect(report).toContain('theme=dark');
    expect(report).toContain('raw(ws=0,fs=12,rq=98,rs=100)');
    expect(report).toContain('vp: init=393x852(vvH=852,scrH=852,dpr=3) resize=265ms->393x793(vvH=793)');
    expect(report).toContain('medsRaf=322ms(+32ms/w:32ms,app+tiles(v=v,f=y))');
    expect(report).toContain('bw+');
    // M2 + L3: fold timing includes readHistory() (35ms) and lives on paint:, not in pinned events:.
    expect(report).toMatch(/fold=\+\d+ms:35ms/);
    expect(report).not.toContain('fold@+');
  });

  it('handles slow-launch boot watchdog deadline (M1), hidden boots (L1), stop/timer cleanup, double-rAF cancel, and legacy entries (M3)', async () => {
    const store = makeStorage();
    // Seed a legacy entry with none of the Phase 1 fields to verify backward-compatible formatting.
    store.api.setItem(
      'medtracker.bootLog',
      JSON.stringify([{ id: 'legacy-1', at: '2026-12-16T00:00:00Z', build: 'fdb6bab', navType: 'navigate' }]),
    );
    vi.stubGlobal('localStorage', store.api);
    let wall = Date.parse('2026-12-17T13:00:00.000Z');
    vi.setSystemTime(wall);
    let now = 100;

    const docListeners = new Map<string, (e?: unknown) => void>();
    const winListeners = new Map<string, (e?: unknown) => void>();
    const rafQueue: Array<() => void> = [];
    const doc = {
      visibilityState: 'hidden',
      hasFocus: () => true,
      getElementById: () => makeFakeRoot('app+tiles'),
      addEventListener: (ev: string, fn: (e?: unknown) => void) => docListeners.set(ev, fn),
      removeEventListener() {},
    };
    vi.stubGlobal('window', {
      innerWidth: 393,
      innerHeight: 852,
      __doselyPerf: { scriptMs: 50, timeOrigin: wall, visAtBoot: 'hidden' },
      addEventListener: (ev: string, fn: (e?: unknown) => void) => winListeners.set(ev, fn),
      removeEventListener() {},
    });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('navigator', { onLine: true, userAgent: 'iPhone' });
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('performance', {
      timeOrigin: wall,
      now: () => now,
      getEntriesByType: () => [],
      getEntriesByName: () => [],
    });

    _resetBootTimingForTest();
    noteMainStart();
    now = 1000;
    noteReactMount();
    // Hidden boot: watchdog must NOT start while hidden, and noteMedsLoaded while hidden records medsRaf=-(hidden) (L1).
    await vi.advanceTimersByTimeAsync(700);
    const bootWhileHidden = formatBootLog().split('\n\n')[0]!;
    expect(bootWhileHidden).not.toContain('bw+');
    // No candidates in CUR_KEY and fast fold (0ms): no fold= noise.
    expect(bootWhileHidden).not.toContain('fold=');

    // Verify legacy entry formats cleanly without new fields.
    const legacyBlock = formatBootLog().split('\n\n')[1]!;
    expect(legacyBlock).toContain('#1 2026-12-16T00:00:00Z');
    expect(legacyBlock).not.toContain('theme=');
    expect(legacyBlock).not.toContain('raw(');
    expect(legacyBlock).not.toContain('vp:');
    expect(legacyBlock).not.toContain('medsRaf=');
    expect(legacyBlock).not.toContain('fold=');

    // First reveal on hidden boot starts watchdog ONCE (across vis + focus + pageshow) and keeps ticking until meds arrive (M1).
    doc.visibilityState = 'visible';
    docListeners.get('visibilitychange')?.();
    winListeners.get('focus')?.();
    winListeners.get('pageshow')?.({ persisted: false });
    expect(readBootLog().filter((e) => e.id !== 'legacy-1')).toHaveLength(1);

    // M1: slow launch where mount=1000ms and meds arrive at 4500ms (past mount+3s=4000ms!).
    // Watchdog MUST still be alive after 4000ms and catch a post-meds stall at 5200ms!
    for (let i = 0; i < 35; i++) {
      now += 100;
      await vi.advanceTimersByTimeAsync(100);
    }
    expect(now).toBe(4500);
    const preMedsRafLen = rafQueue.length;
    noteMedsLoaded(false); // schedules frame 1 of double-rAF
    expect(rafQueue.length).toBe(preMedsRafLen + 1);

    // Inject a 300ms post-meds stall at 5200ms (within meds+2s=6500ms <= 8000ms).
    for (let i = 0; i < 7; i++) {
      now += 100;
      await vi.advanceTimersByTimeAsync(100);
    }
    now += 300;
    await vi.advanceTimersByTimeAsync(100);
    expect(formatBootLog()).toContain('bw+');

    // Run frame 1 of double-rAF (last queued), then switch to a real RESUME entry before frame 2 -> old boot entry must NOT get medsRaf!
    rafQueue.pop()?.();
    doc.visibilityState = 'hidden';
    docListeners.get('visibilitychange')?.();
    doc.visibilityState = 'visible';
    docListeners.get('visibilitychange')?.();
    while (rafQueue.length) rafQueue.shift()?.(); // frame 2 fires AFTER current switched to RESUME
    const bootEntry = readBootLog().find((e) => e.kind === 'boot' && e.id !== 'legacy-1');
    expect(bootEntry?.rafAfterMedsMs).toBeNull();

    // Privacy clearBootLog() cancels all timers (0 leaked timers!).
    clearBootLog();
    expect(vi.getTimerCount()).toBe(0);

    // Hidden noteMedsLoaded directly sets medsRaf=-(hidden) without scheduling rAF (L1).
    _resetBootTimingForTest();
    rafQueue.length = 0;
    doc.visibilityState = 'hidden';
    noteMainStart();
    noteReactMount();
    noteMedsLoaded(true);
    expect(rafQueue).toHaveLength(0);
    expect(formatBootLog()).toContain('medsRaf=-(hidden)');
    clearBootLog({ keepLogging: true });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('index.html inline TEMP_BOOT_LOG IIFE records multi-step resize timeline (852->793) and detaches at 10s cutoff with zero leaked globals', () => {
    const html = readFileSync(resolve(process.cwd(), 'index.html'), 'utf8');
    const match = html.match(/\/\/ TEMP_BOOT_LOG:[\s\S]*?\}\)\(\);\s*\} catch \(e\) \{\}/);
    expect(match).not.toBeNull();
    const snippet = match![0];

    const runSnippet = (resizes: Array<{ ms: number; h: number }>) => {
      let now = 15;
      const winListeners = new Map<string, Set<() => void>>();
      const vvListeners = new Map<string, Set<() => void>>();
      const vv = {
        height: 852,
        addEventListener: (ev: string, fn: () => void) => {
          if (!vvListeners.has(ev)) vvListeners.set(ev, new Set());
          vvListeners.get(ev)!.add(fn);
        },
        removeEventListener: (ev: string, fn: () => void) => vvListeners.get(ev)?.delete(fn),
      };
      const fakeWin: Record<string, unknown> = {
        innerWidth: 393,
        innerHeight: 852,
        visualViewport: vv,
        matchMedia: (q: string) => ({ matches: q.includes('dark') }),
        addEventListener: (ev: string, fn: () => void) => {
          if (!winListeners.has(ev)) winListeners.set(ev, new Set());
          winListeners.get(ev)!.add(fn);
        },
        removeEventListener: (ev: string, fn: () => void) => winListeners.get(ev)?.delete(fn),
      };
      const fakeDoc = { visibilityState: 'visible' };
      const fakePerf = { timeOrigin: 1_700_000_000_000, now: () => now };
      const fakeStorage = { getItem: () => null };
      const runner = new Function(
        'window',
        'document',
        'performance',
        'localStorage',
        'screen',
        'devicePixelRatio',
        'requestAnimationFrame',
        'setTimeout',
        'clearTimeout',
        snippet,
      );
      runner(fakeWin, fakeDoc, fakePerf, fakeStorage, { height: 852 }, 3, undefined, setTimeout, clearTimeout);

      // Zero leaked globals on fakeWin beyond __doselyPerf (L4).
      expect(Object.keys(fakeWin)).not.toContain('perfSeed');
      expect(Object.keys(fakeWin)).not.toContain('detachResize');
      expect(winListeners.get('resize')?.size).toBe(1);
      expect(vvListeners.get('resize')?.size).toBe(1);

      for (const step of resizes) {
        now = step.ms;
        fakeWin.innerHeight = step.h;
        vv.height = step.h;
        for (const fn of [...(winListeners.get('resize') ?? [])]) fn();
      }
      vi.advanceTimersByTime(10_000);
      expect(winListeners.get('resize')?.size).toBe(0);
      expect(vvListeners.get('resize')?.size).toBe(0);
      return fakeWin.__doselyPerf as Record<string, unknown>;
    };

    const multi = runSnippet([
      { ms: 408, h: 852 },
      { ms: 420, h: 852 }, // duplicate ignored
      { ms: 1840, h: 793 },
    ]);
    expect(multi.colorScheme).toBe('dark');
    expect(multi.initVp).toBe('393x852');
    expect(multi.resizeMs).toBe(408);
    expect(multi.resizes).toEqual([
      { ms: 408, vp: '393x852', vvH: 852 },
      { ms: 1840, vp: '393x793', vvH: 793 },
    ]);

    const withoutResize = runSnippet([]);
    expect(withoutResize.initVp).toBe('393x852');
    expect(withoutResize.resizeMs).toBeNull();
    expect(withoutResize.resizes).toEqual([]);
  });

  it('records rAF frame freezes, LCP, and opt-in auto-upload with deduplication and privacy cleanup', async () => {
    const store = makeStorage();
    vi.stubGlobal('localStorage', store.api);
    vi.setSystemTime(new Date('2026-12-17T10:00:00.000Z'));

    let now = 100;
    const rafCallbacks = new Map<number, () => void>();
    let nextRafId = 1;
    const lcpRef: { cb: ((list: { getEntries: () => Array<{ startTime: number }> }) => void) | null } = { cb: null };
    class FakePO {
      static supportedEntryTypes = ['paint', 'largest-contentful-paint'];
      private cb: (list: { getEntries: () => Array<{ startTime: number }> }) => void;
      constructor(cb: (list: { getEntries: () => Array<{ startTime: number }> }) => void) {
        this.cb = cb;
      }
      observe(opts: { type: string }) {
        if (opts.type === 'largest-contentful-paint') lcpRef.cb = this.cb;
      }
      disconnect() {}
    }

    const fetchMock = vi.fn(async () => ({ ok: true, status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('PerformanceObserver', FakePO);
    vi.stubGlobal('location', { href: 'https://dosely-meds.pages.dev/', origin: 'https://dosely-meds.pages.dev' });
    vi.stubGlobal('window', {
      innerWidth: 393,
      innerHeight: 852,
      __doselyPerf: {
        scriptMs: 20,
        rafMs: 25,
        timeOrigin: Date.now(),
        initVp: '393x852',
        initVvH: 852,
        screenH: 852,
        dpr: 3,
        resizes: [
          { ms: 408, vp: '393x852', vvH: 852 },
          { ms: 1840, vp: '393x793', vvH: 793 },
        ],
      },
      addEventListener() {},
      removeEventListener() {},
    });
    vi.stubGlobal('document', {
      visibilityState: 'visible',
      hasFocus: () => true,
      getElementById: () => makeFakeRoot('app+tiles'),
      addEventListener() {},
      removeEventListener() {},
    });
    vi.stubGlobal('navigator', { onLine: true, userAgent: 'iPhone' });
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      const id = nextRafId++;
      rafCallbacks.set(id, cb);
      return id;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      rafCallbacks.delete(id);
    });
    vi.stubGlobal('performance', {
      timeOrigin: Date.now(),
      now: () => now,
      getEntriesByType: () => [],
      getEntriesByName: () => [],
    });

    _resetBootTimingForTest();
    expect(isBootLogAutoSendEnabled()).toBe(false);
    expect(isBootLogBadgeEnabled()).toBe(false);
    noteMainStart();
    noteReactMount();

    // Deliver LCP and simulate a 2400ms WebKit compositor freeze between rAF frames.
    lcpRef.cb?.({ getEntries: () => [{ startTime: 310 }] });
    const runNextRaf = () => {
      const first = rafCallbacks.entries().next().value as [number, () => void] | undefined;
      if (!first) return;
      rafCallbacks.delete(first[0]);
      first[1]();
    };
    now = 116;
    runNextRaf();
    now = 2516; // 2400ms rAF freeze!
    vi.setSystemTime(new Date(Date.now() + 2400));
    runNextRaf();

    const report = formatBootLog();
    expect(report).toContain('lcp=310ms');
    expect(report).toContain('raf: frames=2 maxGap=2400ms gaps=[+116..+2516(2400ms)]');
    expect(report).toContain('resize=[408ms->393x852(vvH=852), 1840ms->393x793(vvH=793)]');

    // Off by default: advancing past 8.5s sends ZERO network requests.
    await vi.advanceTimersByTimeAsync(9000);
    expect(fetchMock).not.toHaveBeenCalled();

    // Turning Auto-send ON uploads once and deduplicates identical payloads.
    setBootLogAutoSendEnabled(true);
    setBootLogBadgeEnabled(true);
    await Promise.resolve();
    expect(isBootLogAutoSendEnabled()).toBe(true);
    expect(getBootBadgeState().enabled).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/debug/boot-log');
    expect(init.method).toBe('POST');

    // Manual clear preserves user's toggles; privacy clear removes them too.
    clearBootLog({ keepLogging: true });
    expect(isBootLogAutoSendEnabled()).toBe(true);
    expect(isBootLogBadgeEnabled()).toBe(true);
    clearBootLog();
    expect(isBootLogAutoSendEnabled()).toBe(false);
    expect(isBootLogBadgeEnabled()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});
