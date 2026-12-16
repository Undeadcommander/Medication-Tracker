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

interface FakeNode {
  nodeType: number;
  tagName?: string;
  nodeName: string;
  nodeValue?: string;
  className?: string;
  ownerDocument: unknown;
  parentNode: FakeNode | null;
  childNodes: FakeNode[];
  firstChild?: FakeNode | null;
  style?: Record<string, string>;
  attrs?: Map<string, string>;
  listeners?: Map<string, Set<(e: unknown) => void>>;
  setAttribute?: (k: string, v: string) => void;
  getAttribute?: (k: string) => string | null;
  removeAttribute?: (k: string) => void;
  appendChild?: (c: FakeNode) => FakeNode;
  insertBefore?: (c: FakeNode, ref: FakeNode | null) => FakeNode;
  removeChild?: (c: FakeNode) => FakeNode;
  addEventListener?: (t: string, fn: (e: unknown) => void) => void;
  removeEventListener?: (t: string, fn: (e: unknown) => void) => void;
  fire?: (type: string) => void;
  textContent?: string;
}

function installDom() {
  const makeEl = (tag: string, doc: unknown): FakeNode => {
    const attrs = new Map<string, string>();
    const listeners = new Map<string, Set<(e: unknown) => void>>();
    const el: FakeNode = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      nodeName: tag.toUpperCase(),
      className: '',
      ownerDocument: doc,
      parentNode: null,
      childNodes: [],
      style: {},
      attrs,
      listeners,
      get firstChild() {
        return this.childNodes[0] ?? null;
      },
      get textContent(): string {
        return this.childNodes.map((c) => (c.nodeType === 3 ? (c.nodeValue ?? '') : (c.textContent ?? ''))).join('');
      },
      set textContent(v: string) {
        this.childNodes = v
          ? [{ nodeType: 3, nodeName: '#text', nodeValue: v, ownerDocument: doc, parentNode: this, childNodes: [] }]
          : [];
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
        if (k === 'class') this.className = String(v);
      },
      getAttribute(k) {
        if (k === 'class') return this.className || null;
        return attrs.get(k) ?? null;
      },
      removeAttribute(k) {
        attrs.delete(k);
        if (k === 'class') this.className = '';
      },
      appendChild(c) {
        c.parentNode = this;
        this.childNodes.push(c);
        return c;
      },
      insertBefore(c, ref) {
        c.parentNode = this;
        const idx = ref ? this.childNodes.indexOf(ref) : -1;
        if (idx >= 0) this.childNodes.splice(idx, 0, c);
        else this.childNodes.push(c);
        return c;
      },
      removeChild(c) {
        const idx = this.childNodes.indexOf(c);
        if (idx >= 0) this.childNodes.splice(idx, 1);
        c.parentNode = null;
        return c;
      },
      addEventListener(t, fn) {
        let set = listeners.get(t);
        if (!set) listeners.set(t, (set = new Set()));
        set.add(fn);
      },
      removeEventListener(t, fn) {
        listeners.get(t)?.delete(fn);
      },
      fire(type) {
        const ev = { type, target: this, currentTarget: this, bubbles: false, cancelable: false, preventDefault() {}, stopPropagation() {} };
        for (const fn of [...(listeners.get(type) ?? [])]) fn(ev);
      },
    };
    return el;
  };

  const doc: Record<string, unknown> = {
    nodeType: 9,
    createElement: (tag: string) => makeEl(tag, doc),
    createTextNode: (t: string): FakeNode => ({ nodeType: 3, nodeName: '#text', nodeValue: t, ownerDocument: doc, parentNode: null, childNodes: [] }),
    createComment: (t: string): FakeNode => ({ nodeType: 8, nodeName: '#comment', nodeValue: t, ownerDocument: doc, parentNode: null, childNodes: [] }),
    addEventListener() {},
    removeEventListener() {},
    activeElement: null,
  };
  doc.documentElement = makeEl('html', doc);
  doc.body = makeEl('body', doc);

  class FakeIFrame {}
  const win = {
    document: doc,
    HTMLIFrameElement: FakeIFrame,
    addEventListener() {},
    removeEventListener() {},
  };
  doc.defaultView = win;

  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('HTMLIFrameElement', FakeIFrame);
  vi.stubGlobal('window', win);
  vi.stubGlobal('document', doc);

  return makeEl('div', doc);
}

function findAll(root: FakeNode, pred: (n: FakeNode) => boolean): FakeNode[] {
  const out: FakeNode[] = [];
  const walk = (n: FakeNode) => {
    if (pred(n)) out.push(n);
    for (const c of n.childNodes) walk(c);
  };
  walk(root);
  return out;
}

const hasClass = (n: FakeNode, cls: string) => (n.className ?? '').split(/\s+/).includes(cls);

const USER: User = {
  id: 'firebase:u1',
  name: 'Alex Morgan',
  email: 'alex@example.com',
  provider: 'google',
  picture: 'https://lh3.googleusercontent.com/a/photo1=s128-c',
};

let container: FakeNode;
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
    act(() => imgs[0].fire?.('error'));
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

    act(() => img.fire?.('load'));
    expect(hasClass(img, 'loaded')).toBe(true);
    expect(findAll(container, (n) => hasClass(n, 'avatar-fallback'))).toHaveLength(0);
    expect(mocks.warmCachedAvatar).toHaveBeenCalledWith(USER.id, USER.picture);

    // Remote error evicts the broken URL from SW cache and shows initials fallback.
    act(() => img.fire?.('error'));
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
