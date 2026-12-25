// How panes come and go. It loads with the first pane, to keep the app's startup small: what App needs
// of it goes through `paneMotion` in leave.ts.
import { animates, copyOf, LEAVE_MS, openElements, paneMotion, play } from './leave';

/** On a phone a pane is a solid tile that slides over the page it opens from (`tile` in dialogs.css). */
const PHONE = '(max-width: 760px)';
const TILE_MS = 250; // (`--tile` in tokens.css)
const onPhone = () => matchMedia(PHONE).matches;

/** Whether `next` is the pane that `closed` was opened from, and not just another one shown instead. */
export function goesBackTo(closed: DOMStringMap, next: DOMStringMap): boolean {
  return closed.from !== undefined && closed.from === next.pane;
}

/** A copy of what's on screen of `node`: there can be hundreds of medications, or a year of doses. */
export function visibleCopy(node: Element, rect = node.getBoundingClientRect()): Element {
  if (rect.height <= window.innerHeight && rect.bottom > 0) return node.cloneNode(true) as Element;
  const copy = node.cloneNode(false) as HTMLElement;
  if (rect.bottom <= 0) {
    // Above the screen: only its place.
    copy.style.height = `${rect.height}px`;
    return copy;
  }
  for (const child of node.childNodes) {
    if (!(child instanceof Element)) {
      copy.append(child.cloneNode());
    } else {
      const r = child.getBoundingClientRect();
      if (r.top < window.innerHeight) copy.append(visibleCopy(child, r));
    }
  }
  return copy;
}

/** Captures the on-screen slice of `node` before mutating the DOM, so batches don't thrash layout. */
function snapshot(node: HTMLElement) {
  const from = node.getBoundingClientRect();
  const top = Math.max(0, from.top);
  const height = Math.min(window.innerHeight, from.bottom) - top;
  const host = node.closest<HTMLElement>('.content');
  if (!host || height <= 0) return null;
  const ghost = copyOf(node, visibleCopy(node, from) as HTMLElement);
  ghost.style.display = getComputedStyle(node).display; // (Today is hidden while a pane is open.)
  ghost.style.marginTop = `${from.top - top}px`;
  const box = document.createElement('div');
  box.className = 'leaving-pane';
  box.style.width = `${from.width}px`;
  box.style.height = `${height}px`;
  box.append(ghost);
  return { node, host, box, from, top };
}

/** Lays the part of a view that's on screen over (or under) the one that takes its place. */
function mountOverlay(snap: NonNullable<ReturnType<typeof snapshot>>, ms: number, seen = 0) {
  const { node, host, box, from, top } = snap;
  host.append(box);
  play(node, box, ms, (stop) => {
    const next = openElements('.pane, .pane-loading')[0] as HTMLElement | undefined;
    const closed = node.classList.contains('pane');
    if (next?.classList.contains('pane-loading')) {
      // The old view is gone by the time the pane is there: nothing for it to slide over.
      appears = true;
      return stop();
    }
    if (next && !goesBackTo(node.dataset, next.dataset)) {
      // Going on to another: the new one slides in over this one, which goes once it's covered.
      box.classList.add('is-under');
      const done = (e: AnimationEvent) => {
        if (e.target !== next) return;
        next.removeEventListener('animationend', done);
        stop();
      };
      next.addEventListener('animationend', done);
    } else if (closed) {
      // Going back to the view it was opened from: that one is just there, and this one slides off it.
      if (next) next.style.animation = 'none';
      if (onPhone()) {
        // What's around the tile fades in, as it faded out when the tile came.
        const back = next ? [next] : openElements('.content > .hello, .content > .side, .main > *');
        for (const el of back) el.animate({ opacity: [seen, 1] }, TILE_MS);
      }
    } else return stop();
    const now = host.getBoundingClientRect(); // (the page may have scrolled meanwhile)
    box.style.translate = `${from.left - now.left}px ${top - now.top}px`;
  });
}

/** The next pane doesn't slide in (e.g. when this module first loads to replace `.pane-loading`). */
let appears = typeof document !== 'undefined' && Boolean(document.querySelector('.pane-loading'));

function leave(node: HTMLElement) {
  if (!animates(node)) return;
  // Closed again while it was still sliding in: the view underneath hasn't faded out yet.
  let seen = 0;
  for (const el of document.querySelectorAll('.leaving-pane.is-under')) {
    seen = Number(getComputedStyle(el).opacity);
    el.remove();
  }
  const snap = snapshot(node);
  if (snap) mountOverlay(snap, onPhone() ? TILE_MS + 150 : LEAVE_MS + 40, seen); // (it starts with the next frame)
}

/** `animatesOut` for a pane. */
export function paneAnimatesOut(node: HTMLElement | null) {
  if (!node) return;
  if (appears) node.style.animation = 'none';
  appears = false;
  return () => leave(node);
}

/** On a phone, keeps what a pane opens over in view underneath until the pane has slid in. */
paneMotion.keepUnder = (content) => {
  appears = false;
  if (!animates(content) || !onPhone()) return;
  // Drop any pane still sliding off from a close just before this open, so it doesn't sit over the new pane.
  for (const el of content.querySelectorAll('.leaving-pane')) el.remove();
  const snaps = [...content.querySelectorAll<HTMLElement>(':scope > .hello, :scope > .side, :scope > .main > *')]
    .map(snapshot)
    .filter((s): s is NonNullable<typeof s> => s !== null);
  for (const snap of snaps) mountOverlay(snap, TILE_MS + 150);
};
