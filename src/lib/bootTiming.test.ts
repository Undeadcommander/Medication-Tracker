// TEMP_BOOT_LOG: remove with src/lib/bootTiming.ts after iOS startup diagnosis.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  _resetBootTimingForTest,
  bootLogCount,
  clearBootLog,
  formatBootLog,
  noteKeysLoaded,
  noteMainStart,
  noteMedsLoaded,
  notePreloadDone,
  noteReactMount,
  noteRuntimeEvent,
  onBootLogUpdate,
  readBootLog,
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
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      setTimeout(() => {
        now += 16;
        cb();
      }, 16);
      return 1;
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
});
