import { useEffect, useRef } from 'react';
import { openElements } from './leave';

// The browser's Back (and a phone's back gesture) closes the view that's open, one at a time,
// instead of leaving the app: each open view has a history entry of its own.
//
// There's one history, whoever is on screen, so this is kept per page and not per component: the
// entries outlive a remount, a sign-out and even a reload.

/** How many views are open on top of each other (0: none). */
let wanted = 0;
/** `history.go` takes effect later (at `popstate`): until then the current entry is the old one. */
let moving = false;
let stuck: ReturnType<typeof setTimeout> | undefined;
let closeView: (() => void) | null = null;
let listening = false;

/** How many open views the current history entry stands for. */
const depth = (): number => (history.state as { doselyDepth?: number } | null)?.doselyDepth ?? 0;

/** Bring the history in step with what's open. */
function settle() {
  if (moving) return;
  const at = depth();
  for (let i = at + 1; i <= wanted; i++) history.pushState({ doselyDepth: i }, '');
  if (at > wanted) {
    moving = true;
    history.go(wanted - at);
    // Nothing happens at all if there's no such entry (a restored tab can lose some): carry on from here.
    stuck = setTimeout(() => {
      moving = false;
      history.replaceState(null, '');
      settle();
    }, 1000);
  }
}

/**
 * Going back does what Escape does there, so a view that asks first, or can't be closed right now,
 * behaves the same either way. What's open on top of the view goes first, focused or not (Safari
 * doesn't focus a button that's tapped): the account menu, a question, a picker or list.
 */
function goBack() {
  const view = openElements('.modal').pop() ?? openElements('.account-menu')[0] ?? openElements('.pane')[0];
  if (!view) return closeView?.();
  const active = document.activeElement;
  const target =
    openElements('.confirm-bar').find((el) => view.contains(el)) ??
    openElements('.popover, .select .select-list').find((el) => view.contains(el)) ??
    (active && view.contains(active) ? active : view);
  target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
}

function onPopState() {
  if (moving) {
    clearTimeout(stuck);
    moving = false;
    return settle();
  }
  if (depth() < wanted) goBack();
  // Once that has rendered. (Still open, because it asked first: the next Back is for it too.
  // Forward, to a view that's gone: back again.)
  setTimeout(settle);
}

/** Start listening, and drop entries left from before a reload. */
export function startBackButton() {
  if (typeof history === 'undefined' || !history.pushState) return;
  if (!listening) {
    listening = true;
    history.scrollRestoration = 'manual'; // App keeps each view's place itself
    window.addEventListener('popstate', onPopState);
  }
  settle();
}

/** Say how many views are open now, and how to close one that isn't on the page. */
export function setOpenViews(level: number, close: (() => void) | null) {
  wanted = level;
  closeView = close;
  startBackButton();
}

/** `level`: how many views are open. `close` closes one that isn't on the page yet. */
export function useBackButton(level: number, close: () => void) {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    setOpenViews(level, () => latest.current());
  }, [level]);
  // Signed out: its views are gone, and so are their entries.
  useEffect(() => () => setOpenViews(0, null), []);
}
