// Things that animate in also animate out.
//
// The app closes a view at once: focus, the Back button and the data never wait for an animation.
// What fades away is a copy, put where the original was and removed a moment later. It can't be
// clicked, focused or read out, and it holds no ids or names, so nothing mistakes it for the real one.
// It lives inside the page's content, so locking the device takes it away along with the rest.

const LEAVE_MS = 120; // (`--open` in tokens.css)
const GHOST = 'data-leaving';

/** Like `querySelectorAll` on the document, without what's only fading away. */
export function openElements(selector: string): Element[] {
  return [...document.querySelectorAll(selector)].filter((el) => !el.closest(`[${GHOST}]`));
}

function copyOf(node: HTMLElement): HTMLElement {
  const copy = node.cloneNode(true) as HTMLElement;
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

/** Whether `next` is the pane that `closed` was opened from, and not just another one shown instead. */
export function goesBackTo(closed: DOMStringMap, next: DOMStringMap): boolean {
  return closed.from !== undefined && closed.from === next.pane;
}

/** The part of a pane that's on screen, laid over the view that takes its place. */
function overlay(node: HTMLElement, ghost: HTMLElement): { box: HTMLElement; place: () => void } | null {
  const host = node.closest('.content');
  const from = node.getBoundingClientRect();
  const top = Math.max(0, from.top);
  const height = Math.min(window.innerHeight, from.bottom) - top;
  if (!host || height <= 0) return null;
  const box = document.createElement('div');
  box.className = 'leaving-pane';
  box.style.width = `${from.width}px`;
  box.style.height = `${height}px`;
  ghost.style.marginTop = `${from.top - top}px`;
  box.append(ghost);
  host.append(box);
  const place = () => {
    const next = openElements('.pane, .pane-loading')[0] as HTMLElement | undefined;
    // Going back to the pane it was opened from: that one is just there, and this one slides off it.
    if (next && goesBackTo(node.dataset, next.dataset)) next.style.animation = 'none';
    // Going on to another: the new one slides in over this one.
    else if (next) box.classList.add('is-under');
    box.style.animation = 'none';
    const now = box.getBoundingClientRect(); // (the page may have scrolled meanwhile)
    box.style.animation = '';
    box.style.translate = `${from.left - now.left}px ${top - now.top}px`;
  };
  return { box, place };
}

function leave(node: HTMLElement) {
  // (Going away together with what it's in: that's what fades, if anything.)
  if (!node.isConnected || typeof node.animate !== 'function') return;
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const copy = copyOf(node);
  let ghost = copy;
  let place = () => {};
  if (node.classList.contains('pane')) {
    const over = overlay(node, copy);
    if (!over) return;
    ({ box: ghost, place } = over);
  } else {
    node.before(copy);
    copy.scrollTop = node.scrollTop;
    if (!/absolute|fixed/.test(getComputedStyle(node).position)) collapse(node, copy);
  }
  ghost.setAttribute(GHOST, '');
  ghost.setAttribute('aria-hidden', 'true');
  ghost.inert = true;
  setTimeout(() => ghost.remove(), LEAVE_MS + 40); // (it starts with the next frame)
  queueMicrotask(() => {
    // Still there after all (React's development check unmounts everything once for show).
    if (node.isConnected) ghost.remove();
    else place();
  });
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
