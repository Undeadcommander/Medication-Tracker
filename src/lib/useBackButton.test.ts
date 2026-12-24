import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** A browser history: `go` takes effect later, like the real one. Entry 0 is another site. */
function fakeBrowser(entries: unknown[]) {
  const stack = ['other site', ...entries];
  let at = stack.length - 1;
  let onPop = () => {};
  const move = (by: number) => {
    if (!(at + by in stack)) return; // no such entry: nothing happens
    at += by;
    onPop();
  };
  const history = {
    get state() {
      return typeof stack[at] === 'string' ? null : stack[at];
    },
    pushState: (s: unknown) => {
      stack.splice(at + 1, Infinity, s);
      at++;
    },
    replaceState: (s: unknown) => void (stack[at] = s),
    go: (by: number) => void setTimeout(() => move(by), 20),
  };
  vi.stubGlobal('history', history);
  vi.stubGlobal('window', { addEventListener: (_: string, f: () => void) => (onPop = f) });
  vi.stubGlobal('document', { querySelectorAll: () => [], querySelector: () => null });
  return { back: () => move(-1), forward: () => move(1), left: () => at === 0, at: () => at };
}

/** The app: `level` views open, each closing to the one below. */
async function app(entries: unknown[] = [null]) {
  vi.resetModules();
  const browser = fakeBrowser(entries);
  const { setOpenViews, startBackButton } = await import('./useBackButton');
  const a = {
    ...browser,
    level: 0,
    asks: false,
    show: (n: number) => {
      a.level = n;
      setOpenViews(n, () => !a.asks && a.show(a.level - 1));
    },
    start: startBackButton,
  };
  return a;
}
const settled = () => vi.advanceTimersByTime(200);

describe('back button', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('closes one view at a time, then leaves', async () => {
    const a = await app();
    a.show(1);
    a.show(2);
    a.back();
    settled();
    expect(a.level).toBe(1);
    a.back();
    settled();
    expect(a.level).toBe(0);
    expect(a.left()).toBe(false);
    a.back();
    expect(a.left()).toBe(true);
  });

  it('keeps a view opened right after another closed', async () => {
    const a = await app();
    a.show(2);
    a.show(1);
    a.show(2);
    settled();
    expect(a.level).toBe(2);
    a.show(0);
    a.show(1);
    settled();
    expect(a.level).toBe(1);
    a.back();
    settled();
    expect(a.level).toBe(0);
    expect(a.at()).toBe(1);
  });

  it('stays for a view that asks first', async () => {
    const a = await app();
    a.show(1);
    a.asks = true;
    for (let i = 0; i < 3; i++) {
      a.back();
      settled();
      expect(a.level).toBe(1);
      expect(a.left()).toBe(false);
    }
  });

  it('drops entries left from before a reload once, however often it starts', async () => {
    const a = await app([null, { doselyDepth: 1 }, { doselyDepth: 2 }]);
    a.start();
    a.show(0);
    a.start();
    settled();
    expect(a.at()).toBe(1);
  });

  it("recovers when the entries behind it are gone", async () => {
    const a = await app([{ doselyDepth: 5 }]);
    a.start();
    a.show(1); // while it's still waiting
    vi.advanceTimersByTime(1500);
    a.show(2);
    for (const left of [1, 0]) {
      a.back();
      settled();
      expect(a.level).toBe(left);
      expect(a.left()).toBe(false);
    }
  });

  it("doesn't go forward to a view that's gone", async () => {
    const a = await app();
    a.show(1);
    a.back();
    settled();
    a.forward();
    settled();
    expect(a.level).toBe(0);
    expect(a.at()).toBe(1);
  });
});
