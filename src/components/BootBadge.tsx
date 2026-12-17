// TEMP_BOOT_LOG: Tiny opt-in corner boot/resume timer pill (`<build> · B +0.4s`) for zero-clock-math
// iOS screen recordings. Off by default (`localStorage['medtracker.bootLog.badge'] === '1'`).
// Updates text directly via ref in rAF (zero React re-renders per frame) and auto-hides after 15s.
// Delete this file (and its 1-line mount in src/main.tsx) after iOS startup diagnosis.
import { useEffect, useRef, useState } from 'react';
import { getBootBadgeState, onBootLogUpdate } from '../lib/bootTiming';

const BADGE_VISIBLE_MS = 15_000;

function formatBadgeText(build: string, kind: 'boot' | 'resume', elapsedMs: number): string {
  const tag = kind === 'resume' ? 'R' : 'B';
  return `${build} · ${tag} +${(Math.max(0, elapsedMs) / 1000).toFixed(1)}s`;
}

export function BootBadge() {
  const [state, setState] = useState(() => getBootBadgeState());
  const [visible, setVisible] = useState(() => getBootBadgeState().enabled);
  const textRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const sync = () => {
      const next = getBootBadgeState();
      setState((prev) => {
        if (
          prev.enabled === next.enabled &&
          prev.originPerf === next.originPerf &&
          prev.originWall === next.originWall &&
          prev.kind === next.kind
        ) {
          return prev;
        }
        return next;
      });
      if (!next.enabled) {
        setVisible(false);
      } else {
        const nowPerf = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : 0;
        const elapsed = Math.max(0, nowPerf - next.originPerf, Date.now() - next.originWall);
        setVisible(elapsed < BADGE_VISIBLE_MS);
      }
    };
    return onBootLogUpdate(sync);
  }, []);

  useEffect(() => {
    if (!state.enabled || !visible) return;
    let rafId: number | null = null;
    let cancelled = false;
    const tick = () => {
      rafId = null;
      if (cancelled) return;
      const nowPerf = typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : 0;
      const elapsed = Math.max(0, nowPerf - state.originPerf, Date.now() - state.originWall);
      if (textRef.current) {
        textRef.current.textContent = formatBadgeText(state.build, state.kind, elapsed);
      }
      if (elapsed >= BADGE_VISIBLE_MS) {
        setVisible(false);
        return;
      }
      if (typeof requestAnimationFrame === 'function') {
        rafId = requestAnimationFrame(tick);
      }
    };
    tick();
    return () => {
      cancelled = true;
      if (rafId !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
    };
  }, [state, visible]);

  if (!state.enabled || !visible) return null;

  return (
    <div className="boot-timer-badge" aria-hidden="true">
      <span ref={textRef}>{formatBadgeText(state.build, state.kind, 0)}</span>
    </div>
  );
}
