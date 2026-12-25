// Regression tests for SignInScreen (#3 iOS standalone return/stall handling, #7 waiting-box focus).
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/auth', () => ({
  BUILD_ID: 'test-build',
  FIREBASE_CONFIGURED: true,
  GUEST_USER: { id: 'guest', name: 'Guest', provider: 'guest' as const },
  isStandaloneIOS: vi.fn(() => true),
  preloadFirebaseAuth: vi.fn(async () => {}),
  signInWithGoogle: vi.fn(async () => null),
  currentGoogleUser: vi.fn(async () => null),
  lastSignInAttempt: vi.fn(() => null),
  noteSignInStalled: vi.fn(),
}));

vi.mock('../lib/sync', () => ({
  preloadSync: vi.fn(),
}));

import { SignInScreen } from './SignInScreen';
import * as auth from '../lib/auth';
import { createFakeDoc, walkEls, type FakeDoc } from '../test/fakeDom';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const GOOGLE_USER: auth.User = {
  id: 'firebase:u1',
  name: 'Ada Lovelace',
  email: 'ada@example.com',
  provider: 'google',
};

let fakeDoc: FakeDoc;
let winListeners: Map<string, Set<(e: unknown) => void>>;
let root: Root | null = null;

const buttonsContaining = (part: string) =>
  walkEls(fakeDoc.documentElement, (el) => el.tagName === 'BUTTON' && el.textContent.includes(part));
const buttons = (label: string) =>
  walkEls(fakeDoc.documentElement, (el) => el.tagName === 'BUTTON' && el.textContent.trim() === label);
const text = () => fakeDoc.body.textContent;

async function flushMicrotasks(rounds = 4) {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function fireWindowEvent(type: string) {
  const ev = { type };
  for (const fn of [...(winListeners.get(type) ?? [])]) fn.call(globalThis, ev);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(auth.currentGoogleUser).mockResolvedValue(null);

  fakeDoc = createFakeDoc();
  const rootDiv = fakeDoc.createElement('div');
  rootDiv.setAttribute('id', 'root');
  fakeDoc.body.appendChild(rootDiv);

  winListeners = new Map();
  (globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('document', fakeDoc);
  vi.stubGlobal('addEventListener', (t: string, fn: (e: unknown) => void) => {
    if (!winListeners.has(t)) winListeners.set(t, new Set());
    winListeners.get(t)!.add(fn);
  });
  vi.stubGlobal('removeEventListener', (t: string, fn: (e: unknown) => void) => {
    winListeners.get(t)?.delete(fn);
  });
  vi.stubGlobal('dispatchEvent', (ev: { type: string }) => {
    fireWindowEvent(ev.type);
    return true;
  });
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('HTMLElement', function () {});
  vi.stubGlobal('HTMLIFrameElement', function () {});
  vi.stubGlobal('Element', function () {});
  vi.stubGlobal('Node', function () {});
  vi.stubGlobal('location', { reload: vi.fn() });
});

afterEach(async () => {
  vi.useRealTimers();
  try {
    if (root) {
      await act(async () => root!.unmount());
    }
  } finally {
    root = null;
    vi.unstubAllGlobals();
  }
});

async function mountScreen(props: React.ComponentProps<typeof SignInScreen>) {
  root ??= createRoot(fakeDoc.getElementById('root') as unknown as Element);
  await act(async () => root!.render(React.createElement(SignInScreen, props)));
  await flushMicrotasks();
}

describe('#3 SignInScreen iOS standalone return & stall handling', () => {
  it('delivers at most once across repeated return events, clears busy state, and ignores late signInWithGoogle resolution', async () => {
    const signInDeferred = deferred<auth.User | null>();
    vi.mocked(auth.signInWithGoogle).mockReturnValueOnce(signInDeferred.promise);
    vi.mocked(auth.currentGoogleUser).mockResolvedValue(GOOGLE_USER);
    const onSignIn = vi.fn();

    await mountScreen({ onSignIn });
    const googleBtn = buttonsContaining('Sign in with Google')[0]!;
    expect(googleBtn).toBeDefined();

    await act(async () => googleBtn.click());
    expect(googleBtn.hasAttribute('disabled')).toBe(true);
    expect(googleBtn.textContent).toContain('Signing in…');

    // Simulate returning to the iOS home-screen app multiple times (visibilitychange, focus, pageshow).
    await act(async () => {
      fakeDoc.dispatchEvent({ type: 'visibilitychange' });
      fireWindowEvent('focus');
      fireWindowEvent('pageshow');
      fakeDoc.dispatchEvent({ type: 'visibilitychange' });
      fireWindowEvent('focus');
    });
    await flushMicrotasks(6);

    expect(onSignIn).toHaveBeenCalledTimes(1);
    expect(onSignIn).toHaveBeenCalledWith(GOOGLE_USER);

    // Button is no longer stuck busy / "Signing in…".
    expect(googleBtn.hasAttribute('disabled')).toBe(false);
    expect(googleBtn.getAttribute('aria-busy')).toBe('false');
    expect(googleBtn.textContent).toContain('Sign in with Google');
    expect(googleBtn.textContent).not.toContain('Signing in…');

    // A late resolution of the original signInWithGoogle() call must not deliver a second time.
    await act(async () => signInDeferred.resolve(GOOGLE_USER));
    await flushMicrotasks(4);
    expect(onSignIn).toHaveBeenCalledTimes(1);
  });

  it('hides the "taking longer" stall alert while waiting is set even past 8s and 60s', async () => {
    vi.useFakeTimers();
    const signInDeferred = deferred<auth.User | null>();
    vi.mocked(auth.signInWithGoogle).mockReturnValueOnce(signInDeferred.promise);
    vi.mocked(auth.currentGoogleUser).mockResolvedValue(null);
    const onSignIn = vi.fn();

    await mountScreen({ onSignIn, waiting: null });
    const googleBtn = buttonsContaining('Sign in with Google')[0]!;
    await act(async () => googleBtn.click());

    // Waiting box becomes active while the Google attempt is still busy.
    await mountScreen({ onSignIn, waiting: GOOGLE_USER });
    expect(text()).toContain("Removing this account's old data");

    // Advance past 8s return stall timer and past 60s start stall timer.
    await act(async () => {
      fakeDoc.dispatchEvent({ type: 'visibilitychange' });
      await vi.advanceTimersByTimeAsync(9_000);
      await vi.advanceTimersByTimeAsync(61_000);
    });

    expect(text()).toContain("Removing this account's old data");
    expect(text()).not.toContain('This is taking longer than it should');
  });
});

describe('#7 Focus management around the waiting box', () => {
  it('moves focus to the waiting Cancel button and returns it to the Google button when waiting clears', async () => {
    const signInDeferred = deferred<auth.User | null>();
    vi.mocked(auth.signInWithGoogle).mockReturnValueOnce(signInDeferred.promise);
    const onSignIn = vi.fn();

    await mountScreen({ onSignIn, waiting: null });
    const googleBtn = buttonsContaining('Sign in with Google')[0]!;
    await act(async () => googleBtn.click());
    await act(async () => signInDeferred.resolve(GOOGLE_USER));
    await flushMicrotasks();

    await mountScreen({ onSignIn, waiting: GOOGLE_USER });
    const cancelBtn = buttons('Cancel')[0]!;
    expect(cancelBtn).toBeDefined();
    expect(fakeDoc.activeElement).toBe(cancelBtn);

    await mountScreen({ onSignIn, waiting: null });
    expect(fakeDoc.activeElement).toBe(googleBtn);
  });

  it('moves focus to the waiting Cancel button and returns it to the guest button when a guest wait clears', async () => {
    const onSignIn = vi.fn();

    await mountScreen({ onSignIn, waiting: null });
    const guestBtn = buttons('Continue without an account')[0]!;
    await act(async () => guestBtn.click());

    await mountScreen({ onSignIn, waiting: auth.GUEST_USER });
    const cancelBtn = buttons('Cancel')[0]!;
    expect(cancelBtn).toBeDefined();
    expect(fakeDoc.activeElement).toBe(cancelBtn);

    await mountScreen({ onSignIn, waiting: null });
    expect(fakeDoc.activeElement).toBe(guestBtn);
  });
});
