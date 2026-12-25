// Shared minimal DOM + localStorage shims for React 19 createRoot tests in Node.

export interface FakeEl {
  nodeType: number;
  tagName: string;
  nodeName: string;
  id: string;
  className: string;
  childNodes: FakeNode[];
  children: FakeEl[];
  style: Record<string, string> & { setProperty(k: string, v: string): void; removeProperty(k: string): void };
  dataset: Record<string, string>;
  ownerDocument: FakeDoc;
  parentNode: FakeNode | null;
  offsetParent: object | null;
  offsetWidth: number;
  _attrs: Map<string, string>;
  _listeners: Map<string, Set<(e: unknown) => void>>;
  setAttribute(k: string, v: string): void;
  getAttribute(k: string): string | null;
  removeAttribute(k: string): void;
  hasAttribute(k: string): boolean;
  addEventListener(t: string, fn: (e: unknown) => void): void;
  removeEventListener(t: string, fn: (e: unknown) => void): void;
  dispatchEvent(ev: Record<string, unknown>): boolean;
  click(): void;
  focus(): void;
  contains(other: FakeNode | null): boolean;
  closest(sel: string): FakeEl | null;
  getBoundingClientRect(): { top: number; right: number; bottom: number; left: number; width: number; height: number };
  scrollIntoView(arg?: unknown): void;
  querySelectorAll(sel: string): FakeEl[];
  querySelector(sel: string): FakeEl | null;
  appendChild<T extends FakeNode>(c: T): T;
  insertBefore<T extends FakeNode>(c: T, ref: FakeNode | null): T;
  removeChild<T extends FakeNode>(c: T): T;
  readonly firstChild: FakeNode | null;
  textContent: string;
}

export type FakeNode =
  | FakeEl
  | {
      nodeType: 3 | 8;
      nodeName?: string;
      data: string;
      nodeValue?: string;
      textContent?: string;
      parentNode: FakeNode | null;
      ownerDocument: FakeDoc;
    };

export interface FakeDoc {
  nodeType: 9;
  defaultView: typeof globalThis;
  documentElement: FakeEl;
  head: FakeEl;
  body: FakeEl;
  parentNode: null;
  visibilityState: string;
  activeElement: FakeEl | null;
  _listeners: Map<string, Set<(e: unknown) => void>>;
  createElement(tag: string): FakeEl;
  createElementNS(ns: string, tag: string): FakeEl;
  createTextNode(t: string): FakeNode;
  createComment(t: string): FakeNode;
  addEventListener(t: string, fn: (e: unknown) => void): void;
  removeEventListener(t: string, fn: (e: unknown) => void): void;
  dispatchEvent(ev: Record<string, unknown>): boolean;
  getElementById(id: string): FakeEl | null;
  querySelectorAll(sel: string): FakeEl[];
  querySelector(sel: string): FakeEl | null;
}

export function walkEls(node: FakeNode, pred: (el: FakeEl) => boolean, out: FakeEl[] = []): FakeEl[] {
  if (node.nodeType === 1) {
    const el = node as FakeEl;
    if (pred(el)) out.push(el);
    for (const c of el.childNodes) walkEls(c, pred, out);
  }
  return out;
}

function matchesSimple(el: FakeEl, sel: string): boolean {
  if (sel.startsWith('.')) return el.className.split(/\s+/).includes(sel.slice(1));
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel === '[data-opener]') return el.hasAttribute('data-opener');
  if (sel === '[tabindex="0"]') return el.getAttribute('tabindex') === '0';
  return el.tagName.toLowerCase() === sel.toLowerCase();
}

export interface FakeDocOptions {
  onScrollIntoView?: (className: string, arg?: unknown) => void;
}

function makeEl(tag: string, doc: FakeDoc, opts?: FakeDocOptions): FakeEl {
  const attrs = new Map<string, string>();
  const listeners = new Map<string, Set<(e: unknown) => void>>();
  const styleObj: Record<string, string> & { setProperty(k: string, v: string): void; removeProperty(k: string): void } = Object.assign(
    {} as Record<string, string>,
    {
      setProperty(k: string, v: string) {
        styleObj[k] = v;
      },
      removeProperty(k: string) {
        delete styleObj[k];
      },
    },
  );
  const el: FakeEl = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    nodeName: tag.toUpperCase(),
    get id() {
      return attrs.get('id') ?? '';
    },
    set id(v: string) {
      if (v) attrs.set('id', String(v));
      else attrs.delete('id');
    },
    get className() {
      return attrs.get('class') ?? '';
    },
    set className(v: string) {
      if (v) attrs.set('class', String(v));
      else attrs.delete('class');
    },
    childNodes: [],
    get children() {
      return el.childNodes.filter((c): c is FakeEl => c.nodeType === 1);
    },
    style: styleObj,
    dataset: {},
    ownerDocument: doc,
    parentNode: null,
    offsetParent: {},
    offsetWidth: 340,
    _attrs: attrs,
    _listeners: listeners,
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.get(k) ?? null;
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    hasAttribute(k) {
      return attrs.has(k);
    },
    addEventListener(t, fn) {
      if (!listeners.has(t)) listeners.set(t, new Set());
      listeners.get(t)!.add(fn);
    },
    removeEventListener(t, fn) {
      listeners.get(t)?.delete(fn);
    },
    dispatchEvent(ev) {
      let stopped = false;
      ev.target ??= el;
      ev.bubbles ??= true;
      ev.cancelable ??= true;
      ev.defaultPrevented ??= false;
      if (typeof ev.preventDefault !== 'function') {
        ev.preventDefault = () => {
          ev.defaultPrevented = true;
        };
      }
      if (typeof ev.stopPropagation !== 'function') {
        ev.stopPropagation = () => {
          stopped = true;
        };
      } else {
        const origStop = ev.stopPropagation as () => void;
        ev.stopPropagation = () => {
          stopped = true;
          origStop.call(ev);
        };
      }
      let cur: FakeNode | null = el;
      while (cur) {
        if (cur.nodeType === 1) {
          ev.currentTarget = cur;
          for (const fn of [...((cur as FakeEl)._listeners.get(String(ev.type)) ?? [])]) fn.call(cur, ev);
          if (stopped || !ev.bubbles) break;
        }
        cur = cur.parentNode;
      }
      if (!stopped && ev.bubbles) {
        ev.currentTarget = doc;
        for (const fn of [...(doc._listeners.get(String(ev.type)) ?? [])]) fn.call(doc, ev);
      }
      return !ev.defaultPrevented;
    },
    click() {
      el.dispatchEvent({
        type: 'click',
        bubbles: true,
        cancelable: true,
        preventDefault() {},
        stopPropagation() {},
      });
    },
    focus() {
      doc.activeElement = el;
    },
    contains(other) {
      let c = other;
      while (c) {
        if (c === el) return true;
        c = c.parentNode;
      }
      return false;
    },
    closest(sel) {
      let cur: FakeNode | null = el;
      while (cur) {
        if (cur.nodeType === 1 && matchesSimple(cur as FakeEl, sel)) return cur as FakeEl;
        cur = cur.parentNode;
      }
      return null;
    },
    getBoundingClientRect() {
      return { top: 0, right: 768, bottom: 700, left: 0, width: 768, height: 700 };
    },
    scrollIntoView(arg?: unknown) {
      opts?.onScrollIntoView?.(el.className, arg);
    },
    querySelectorAll(sel) {
      const parts = sel.split(',').map((s) => s.trim());
      return walkEls(el, (n) => parts.some((p) => matchesSimple(n, p))).filter((n) => n !== el);
    },
    querySelector(sel) {
      return el.querySelectorAll(sel)[0] ?? null;
    },
    appendChild(c) {
      if (c.parentNode && c.parentNode.nodeType === 1) (c.parentNode as FakeEl).removeChild(c);
      c.parentNode = el;
      el.childNodes.push(c);
      return c;
    },
    insertBefore(c, ref) {
      if (c.parentNode && c.parentNode.nodeType === 1) (c.parentNode as FakeEl).removeChild(c);
      c.parentNode = el;
      const i = ref ? el.childNodes.indexOf(ref) : -1;
      if (i >= 0) el.childNodes.splice(i, 0, c);
      else el.childNodes.push(c);
      return c;
    },
    removeChild(c) {
      c.parentNode = null;
      el.childNodes = el.childNodes.filter((x) => x !== c);
      return c;
    },
    get firstChild() {
      return el.childNodes[0] ?? null;
    },
    get textContent() {
      return el.childNodes
        .map((c) =>
          c.nodeType === 3
            ? ((c as { nodeType: 3; data: string; nodeValue?: string }).nodeValue ?? (c as { nodeType: 3; data: string }).data)
            : c.nodeType === 1
              ? (c as FakeEl).textContent
              : '',
        )
        .join('');
    },
    set textContent(v) {
      el.childNodes = v ? [doc.createTextNode(String(v))] : [];
    },
  };
  return el;
}

export function createFakeDoc(opts?: FakeDocOptions): FakeDoc {
  const doc: FakeDoc = {
    nodeType: 9,
    defaultView: globalThis,
    documentElement: null as unknown as FakeEl,
    head: null as unknown as FakeEl,
    body: null as unknown as FakeEl,
    parentNode: null,
    visibilityState: 'visible',
    activeElement: null,
    _listeners: new Map(),
    createElement: (t) => makeEl(t, doc, opts),
    createElementNS: (_ns, t) => makeEl(t, doc, opts),
    createTextNode(t: string) {
      let val = String(t);
      const node: FakeNode = {
        nodeType: 3,
        nodeName: '#text',
        get data() {
          return val;
        },
        set data(v: string) {
          val = String(v);
        },
        get nodeValue() {
          return val;
        },
        set nodeValue(v: string) {
          val = String(v);
        },
        get textContent() {
          return val;
        },
        set textContent(v: string) {
          val = String(v);
        },
        parentNode: null,
        ownerDocument: doc,
      };
      return node;
    },
    createComment: (t) => ({ nodeType: 8, nodeName: '#comment', data: t, nodeValue: t, textContent: t, parentNode: null, ownerDocument: doc }),
    addEventListener(t, fn) {
      if (!doc._listeners.has(t)) doc._listeners.set(t, new Set());
      doc._listeners.get(t)!.add(fn);
    },
    removeEventListener(t, fn) {
      doc._listeners.get(t)?.delete(fn);
    },
    dispatchEvent(ev) {
      ev.target ??= doc;
      ev.currentTarget = doc;
      for (const fn of [...(doc._listeners.get(String(ev.type)) ?? [])]) fn.call(doc, ev);
      return true;
    },
    getElementById(id) {
      return walkEls(doc.documentElement, (el) => el.id === id)[0] ?? null;
    },
    querySelectorAll(sel) {
      const parts = sel.split(',').map((s) => s.trim());
      return walkEls(doc.documentElement, (el) => parts.some((p) => matchesSimple(el, p)));
    },
    querySelector(sel) {
      return doc.querySelectorAll(sel)[0] ?? null;
    },
  };
  doc.documentElement = makeEl('html', doc, opts);
  doc.head = makeEl('head', doc, opts);
  doc.body = makeEl('body', doc, opts);
  doc.documentElement.appendChild(doc.head);
  doc.documentElement.appendChild(doc.body);
  return doc;
}

/** Map-backed localStorage stub; caller owns the Map so resets stay suite-local. */
export function createMapStorage(map: Map<string, string>, { withClear = false } = {}) {
  const base = {
    get length() {
      return map.size;
    },
    key: (i: number) => [...map.keys()][i] ?? null,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
  };
  return withClear ? { ...base, clear: () => map.clear() } : base;
}
