import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { User } from '../lib/auth';

const mocks = vi.hoisted(() => ({
  readCachedAvatar: vi.fn<(userId: string | undefined, url: string | undefined) => string | null>(() => null),
  warmCachedAvatar: vi.fn<(userId: string, url: string) => Promise<string | null>>(async () => null),
  clearCachedAvatar: vi.fn(),
  evictAvatarSwEntry: vi.fn(),
}));

vi.mock('../lib/avatarCache', () => mocks);

import { Avatar } from './AccountMenu';
import { createFakeDoc, walkEls as findAll, type FakeEl } from '../test/fakeDom';

function installDom(): FakeEl {
  const doc = createFakeDoc();
  class FakeIFrame {}
  const win = {
    document: doc,
    HTMLIFrameElement: FakeIFrame,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win as unknown as typeof globalThis;

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('HTMLIFrameElement', FakeIFrame);
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);

  return doc.createElement('div');
}

const hasClass = (n: FakeEl, cls: string) => n.className.split(/\s+/).includes(cls);
const fire = (el: FakeEl, type: string) => el.dispatchEvent({ type, bubbles: false, cancelable: false });

const USER: User = {
  id: 'firebase:u1',
  name: 'Alex Morgan',
  email: 'alex@example.com',
  provider: 'google',
  picture: 'https://lh3.googleusercontent.com/a/photo1=s128-c',
};

let container: FakeEl;
let root: Root;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readCachedAvatar.mockReturnValue(null);
  container = installDom();
  root = createRoot(container as unknown as Element);
});

afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

describe('Avatar', () => {
  it('renders a cached data: URL synchronously on frame 1 and falls back to remote once on error', () => {
    mocks.readCachedAvatar.mockReturnValue('data:image/png;base64,AAA');
    act(() => root.render(<Avatar user={USER} size={36} />));

    const imgs = findAll(container, (n) => n.tagName === 'IMG');
    expect(imgs).toHaveLength(1);
    expect(imgs[0].getAttribute?.('src')).toBe('data:image/png;base64,AAA');
    expect(imgs[0].getAttribute?.('decoding')).toBe('sync');
    expect(findAll(container, (n) => hasClass(n, 'avatar-wrap'))).toHaveLength(0);
    expect(findAll(container, (n) => hasClass(n, 'avatar-fallback'))).toHaveLength(0);

    // Corrupt cached data URL clears cache and falls back to the remote URL with initials underneath.
    act(() => {
      fire(imgs[0], 'error');
    });
    expect(mocks.clearCachedAvatar).toHaveBeenCalledTimes(1);
    const remotes = findAll(container, (n) => n.tagName === 'IMG' && hasClass(n, 'avatar-remote'));
    expect(remotes).toHaveLength(1);
    expect(remotes[0].getAttribute?.('src')).toBe(USER.picture);
    expect(findAll(container, (n) => hasClass(n, 'avatar-fallback'))[0]?.textContent).toBe('AM');
  });

  it('shows initials while an uncached remote photo loads, warms cache on load, and evicts SW entry on error', () => {
    act(() => root.render(<Avatar user={USER} size={44} />));

    expect(findAll(container, (n) => hasClass(n, 'avatar-fallback'))[0]?.textContent).toBe('AM');
    const img = findAll(container, (n) => n.tagName === 'IMG' && hasClass(n, 'avatar-remote'))[0];
    expect(hasClass(img, 'loaded')).toBe(false);

    act(() => {
      fire(img, 'load');
    });
    expect(hasClass(img, 'loaded')).toBe(true);
    expect(findAll(container, (n) => hasClass(n, 'avatar-fallback'))).toHaveLength(0);
    expect(mocks.warmCachedAvatar).toHaveBeenCalledWith(USER.id, USER.picture);

    // Remote error evicts the broken URL from SW cache and shows initials fallback.
    act(() => {
      fire(img, 'error');
    });
    expect(mocks.evictAvatarSwEntry).toHaveBeenCalledWith(USER.picture);
    expect(findAll(container, (n) => n.tagName === 'IMG')).toHaveLength(0);
    expect(findAll(container, (n) => hasClass(n, 'avatar-fallback'))[0]?.textContent).toBe('AM');
  });

  it('updates synchronously when user.picture changes without showing the previous cached photo', () => {
    const pic2 = 'https://lh3.googleusercontent.com/a/photo2=s128-c';
    mocks.readCachedAvatar.mockImplementation((_uid, url) =>
      url === USER.picture ? 'data:image/png;base64,OLD' : 'data:image/png;base64,NEW',
    );
    act(() => root.render(<Avatar user={USER} />));
    expect(findAll(container, (n) => n.tagName === 'IMG')[0]?.getAttribute?.('src')).toBe('data:image/png;base64,OLD');

    act(() => root.render(<Avatar user={{ ...USER, picture: pic2 }} />));
    expect(findAll(container, (n) => n.tagName === 'IMG')[0]?.getAttribute?.('src')).toBe('data:image/png;base64,NEW');
  });
});
