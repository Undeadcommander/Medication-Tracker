// Things that animate in also animate out.
//
// The app closes a view at once: focus, the Back button and the data never wait for an animation.
// What fades away is a copy, put where the original was and removed a moment later. It can't be
// clicked, focused or read out, and it holds no ids or names, so nothing mistakes it for the real one.
// It lives inside the page's content, so locking the device takes it away along with the rest.

export const LEAVE_MS = 120; // (`--open` in tokens.css)
const GHOST = 'data-leaving';

/** Like `querySelectorAll` on the document, without what's only fading away. */
export function openElements(selector: string): Element[] {
  return [...document.querySelectorAll(selector)].filter((el) => !el.closest(`[${GHOST}]`));
}

/** Makes `copy` (the whole of `node`, unless given) fit to be shown beside the real one. */
export function copyOf(node: HTMLElement, copy = node.cloneNode(true) as HTMLElement): HTMLElement {
  for (const el of [copy, ...copy.querySelectorAll('[id], [name]')]) {
    el.removeAttribute('id');
    el.removeAttribute('name'); // (Or its radio buttons would uncheck the real ones.)
  }
  return copy;
}

/** Takes the space of `node` and gives it back gradually, so what's below slides up. */
function collapse(node: HTMLElement, ghost: HTMLElement) {
  const { marginTop, marginBottom, paddingTop, paddingBottom } = getComputedStyle(node);
  const gap = parseFloat(getComputedStyle(node.parentElement!).rowGap) || 0;
  ghost.style.overflow = 'hidden';
  ghost.style.minHeight = '0';
  ghost.animate(
    [
      { height: `${node.offsetHeight}px`, marginTop, marginBottom, paddingTop, paddingBottom },
      { height: '0px', marginTop: '0px', marginBottom: `${-gap}px`, paddingTop: '0px', paddingBottom: '0px' },
    ],
    { duration: LEAVE_MS, easing: 'ease-out', fill: 'forwards' },
  );
}

/** (What goes away together with what it's in doesn't: that's what fades, if anything.) */
export function animates(node: HTMLElement): boolean {
  return node.isConnected && typeof node.animate === 'function' && !matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Shows a copy of `node` for a moment, unless it's still on screen itself. */
export function play(node: HTMLElement, ghost: HTMLElement, ms: number, place: (stop: () => void) => void) {
  ghost.setAttribute(GHOST, '');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.inert = true;
  const timer = setTimeout(() => ghost.remove(), ms);
  const stop = () => {
    clearTimeout(timer);
    ghost.remove();
  };
  queueMicrotask(() => {
    // (React's development check unmounts everything once for show.)
    if (node.isConnected && node.getClientRects().length) stop();
    else place(stop);
  });
}

function leave(node: HTMLElement) {
  if (!animates(node)) return;
  const copy = copyOf(node);
  node.before(copy);
  copy.scrollTop = node.scrollTop;
  if (!/absolute|fixed/.test(getComputedStyle(node).position)) collapse(node, copy);
  play(node, copy, LEAVE_MS + 40, () => {}); // (it starts with the next frame)
}

/** Set by paneMotion.ts, which loads with the first pane. */
export const paneMotion: { keepUnder?: (content: HTMLElement) => void } = {};

/** A ref for an element that's in the page's content until a pane opens: then what's there stays in view under it. */
export function staysUnder(node: HTMLElement | null) {
  if (node) return () => {
    if (node.parentElement) paneMotion.keepUnder?.(node.parentElement);
  };
}

/**
 * A ref for an element that animates in, so that it animates out too: the same animation backwards
 * (see `[data-leaving]` in base.css). For an element that has a ref already, call it from a layout effect.
 */
export function animatesOut(node: HTMLElement | null) {
  if (!node) return;
  // Opened again while the last one was still fading.
  for (const el of node.parentElement?.children ?? []) {
    if (el !== node && el.hasAttribute(GHOST) && el.className === node.className) el.remove();
  }
  return () => leave(node);
}
