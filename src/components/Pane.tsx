import { useEffect, useId, useLayoutEffect, useRef, type ReactNode } from 'react';
import '../styles/dialogs.css';
import { animatesOut } from '../lib/leave';
import { paneAnimatesOut } from '../lib/paneMotion';
import { Icon } from './Icon';

/**
 * A view that takes the place of the medication list (on a phone, of the whole page), leaving Today
 * where it is. It takes the focus when it opens, gives it back when it closes, and Escape closes it.
 */
export function Pane({
  title,
  onClose,
  back = false,
  name,
  from,
  header,
  children,
}: {
  title: string;
  onClose: () => void;
  /** Leads back to another pane: an arrow before the title instead of a cross after it. */
  back?: boolean;
  /** What a pane opened from this one gives as its `from`. */
  name?: string;
  /** The `name` of the pane it was opened from and closes to: it slides off that one (see src/lib/paneMotion.ts). */
  from?: string;
  /** Used in place of the title bar (it must hold an element with `titleId`, to be focused). */
  header?: (titleId: string) => ReactNode;
  children: ReactNode;
}) {
  const titleId = useId();
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => paneAnimatesOut(ref.current), []);
  useEffect(() => {
    const pane = ref.current;
    const previous = document.activeElement as HTMLElement | null;
    // Let a child's autoFocus win; otherwise focus the title, so it's read out.
    if (pane && !pane.contains(document.activeElement)) document.getElementById(titleId)?.focus({ preventScroll: true });
    return () => {
      // (Only if it's still on the page: going from pane to pane, it isn't.)
      if (previous?.isConnected && previous !== document.body) previous.focus?.({ preventScroll: true });
    };
  }, [titleId]);

  return (
    <section
      ref={ref}
      className="pane card"
      data-pane={name}
      data-from={from}
      aria-labelledby={titleId}
      onKeyDown={(e) => {
        // (A menu or picker open inside handles its own Escape first.)
        if (e.key === 'Escape' && !e.defaultPrevented) onClose();
      }}
    >
      {header ? (
        header(titleId)
      ) : (
        <div className="pane-head">
          {back && (
            <button type="button" className="btn btn-icon pane-back" onClick={onClose} aria-label="Back">
              <Icon name="back" size={22} />
            </button>
          )}
          <h2 id={titleId} tabIndex={-1}>
            {title}
          </h2>
          {!back && (
            <button type="button" className="btn btn-icon pane-close" onClick={onClose} aria-label="Close">
              <Icon name="x" size={22} />
            </button>
          )}
        </div>
      )}
      {children}
    </section>
  );
}

/** Asks before losing something, in a bar at the top of the pane. Escape is the safe answer. */
export function ConfirmBar({ question, stay, go, onStay, onGo }: { question: string; stay: string; go: string; onStay: () => void; onGo: () => void }) {
  return (
    <div
      ref={animatesOut}
      className="confirm-bar"
      role="alert"
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        onStay();
      }}
    >
      <strong>{question}</strong>
      <button type="button" className="btn" autoFocus onClick={onStay}>
        {stay}
      </button>
      <button type="button" className="btn btn-danger" onClick={onGo}>
        {go}
      </button>
    </div>
  );
}
