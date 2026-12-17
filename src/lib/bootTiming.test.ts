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

    const log = formatBootLog();
    expect(log).toContain('ios-standalone | iPhone iOS/18.4 Safari/18.4');
    expect(log).toContain('acct=google(e2ee:on) bg=120s prevExit=hide');
    expect(log).toContain('swBoot=25ms');
    expect(log).toContain('fcp=48ms raf=49ms script=38ms entry=40ms');
    expect(log).toContain('keys=55ms preload=68ms mount=70ms meds=84ms hydrated=y');
    expect(log).toContain('ctrl=activated(api=y) reg=activated/none/none preload=off htmlCached=y(2)');
    expect(log).toContain('index-abc.js@22+14ms(0B,h3)');
    // Cross-origin resources log hostname only (never Google photo IDs), and data: URLs / UIDs are excluded.
    expect(log).toContain('lh3.googleusercontent.com@30+12ms(4.0KB,h3)');
    expect(log).not.toContain('ACg8ocSecretPhotoId');
    expect(log).not.toContain('firebase:u1');
    expect(log).not.toContain('SECRET_AVATAR_BYTES');

    // Second launch folds launch #1 into LOG_KEY once and writes launch #2 to CUR_KEY.
    store.setCalls.length = 0;
    vi.stubGlobal('window', {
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

    clearBootLog();
    expect(readBootLog()).toHaveLength(0);
    expect(store.map.has('medtracker.bootLog')).toBe(false);
    expect(store.map.has('medtracker.bootLog.cur')).toBe(false);
    expect(store.map.has('medtracker.lastHiddenAt')).toBe(false);
    expect(store.map.has('medtracker.lastExit')).toBe(false);
    expect(bootLogCount()).toBe(0);
    expect(formatBootLog()).toBe('Log cleared.');
  });

  it('coalesces hide/pagehide writes to only CUR_KEY, records resumes and redacted errors', async () => {
    const store = makeStorage();
    vi.stubGlobal('localStorage', store.api);

    let now = 100;
    const docListeners = new Map<string, (e?: unknown) => void>();
    const winListeners = new Map<string, (e?: unknown) => void>();
    const doc = {
      visibilityState: 'visible',
      getElementById: () => ({ childNodes: [{}] }),
      addEventListener: (ev: string, fn: (e?: unknown) => void) => docListeners.set(ev, fn),
      removeEventListener() {},
    };
    vi.stubGlobal('window', {
      __doselyPerf: { scriptMs: 20, rafMs: 25, timeOrigin: 1_700_000_000_000, lastHiddenAt: 0, lastExit: '', visAtBoot: 'visible' },
      addEventListener: (ev: string, fn: (e?: unknown) => void) => winListeners.set(ev, fn),
      removeEventListener() {},
    });
    vi.stubGlobal('document', doc);
    vi.stubGlobal('navigator', { onLine: false, userAgent: 'TestUA' });
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => {
      now += 14;
      cb();
      return 1;
    });
    vi.stubGlobal('performance', {
      timeOrigin: 1_700_000_000_000,
      now: () => now,
      getEntriesByType: () => [],
      getEntriesByName: () => [],
    });

    _resetBootTimingForTest();
    noteMainStart();
    now = 1220;
    notePreloadDone(true);
    noteReactMount();
    now = 1850;
    noteMedsLoaded(false);

    // Back-to-back visibilitychange:hidden + pagehide within 250ms coalesce into one CUR_KEY write (zero LOG_KEY writes).
    store.setCalls.length = 0;
    doc.visibilityState = 'hidden';
    docListeners.get('visibilitychange')?.();
    winListeners.get('pagehide')?.({ persisted: false });
    expect(store.api.getItem('medtracker.lastExit')).toBe('pagehide');
    expect(store.setCalls.filter((k) => k === 'medtracker.bootLog.cur')).toHaveLength(1);
    expect(store.setCalls.filter((k) => k === 'medtracker.bootLog')).toHaveLength(0);

    doc.visibilityState = 'visible';
    docListeners.get('visibilitychange')?.();
    await vi.advanceTimersByTimeAsync(500);
    expect(store.setCalls.filter((k) => k === 'medtracker.bootLog')).toHaveLength(0);

    winListeners.get('error')?.({ message: 'boom for user@example.com' });

    const report = formatBootLog();
    expect(report).toContain('preload=1220ms(TIMEOUT)');
    expect(report).toContain('events: hide@2s -> vis@2s(gap=0s,raf=14ms,kids=1)');
    expect(report).toContain('errors: err@1864ms:boom for [email]');
    expect(report).not.toContain('user@example.com');
  });

  it('retains up to 100 launches, handles QuotaExceededError by trimming oldest history, and survives corrupt storage', () => {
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
    // Next launch triggers folding CUR_KEY into history under tight quota.
    _resetBootTimingForTest();
    expect(() => formatBootLog()).not.toThrow();
    expect(savedHistoryLen).toBeGreaterThan(0);
    expect(savedHistoryLen).toBeLessThanOrEqual(1500);
    expect(readBootLog().length).toBeGreaterThan(0);
    expect(readBootLog().length).toBeLessThan(100);
  });
});
