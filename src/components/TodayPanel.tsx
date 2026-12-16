import { memo, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { splitIntoWindows } from '../../shared/reminderText';
import type { DoseLog, DoseStatus, Medication } from '../../shared/types';
import { dosesForDay, formatClock, type Dose } from '../lib/doses';

interface Props {
  meds: Medication[];
  logs: DoseLog[];
  now: Date;
  onLog: (medId: string, key: string, status: DoseStatus) => void;
  onUndo: (medId: string, key: string) => void;
  onOpenMed: (id: string) => void;
}

const STATUS_LABEL: Record<string, string> = {
  taken: 'Taken',
  skipped: 'Skipped',
  missed: 'Missed',
  due: 'Due now',
  upcoming: 'Upcoming',
};

/** How long a just-finished group stays open, so the tick is seen before it folds away. */
const FOLD_DELAY_MS = 700;

interface RowProps {
  med: Medication;
  doseKey: string;
  /** Scheduled time (ms), a primitive so unchanged rows compare equal across renders. */
  atMs: number;
  status: Dose['status'];
  onLog: Props['onLog'];
  onUndo: Props['onUndo'];
  onOpenMed: Props['onOpenMed'];
  /** This dose's time differs from its group's, so show it in the dose line. */
  clockInLine: boolean;
}

const TodayRow = memo(function TodayRow({ med, doseKey, atMs, status, onLog, onUndo, onOpenMed, clockInLine }: RowProps) {
  return (
    <li className={`today-item status-${status}`}>
      <span className="today-swatch" style={{ background: med.color }} aria-hidden />
      <button type="button" className="today-med" onClick={() => onOpenMed(med.id)}>
        <span className="today-name">{med.name}</span>
        <span className="muted today-dose">
          {[med.dosage, med.quantityPerDose ? `×${med.quantityPerDose}` : '', clockInLine ? `· ${formatClock(new Date(atMs))}` : '']
            .filter(Boolean)
            .join(' ')}
        </span>
      </button>
      {status === 'taken' ? (
        <span className="today-check" role="img" aria-label="Taken">
          ✓
        </span>
      ) : (
        <span className={`today-status status-pill-${status}`}>{STATUS_LABEL[status]}</span>
      )}
      <span className="today-actions">
        {status === 'taken' || status === 'skipped' ? (
          <button type="button" className="btn btn-sm btn-ghost" onClick={() => onUndo(med.id, doseKey)}>
            Undo
          </button>
        ) : (
          <>
            <button type="button" className="btn btn-sm btn-primary" onClick={() => onLog(med.id, doseKey, 'taken')}>
              Take
            </button>
            <button type="button" className="btn btn-sm btn-ghost" onClick={() => onLog(med.id, doseKey, 'skipped')}>
              Skip
            </button>
          </>
        )}
      </span>
    </li>
  );
});

type WindowState = 'done' | 'skipped' | 'due' | 'missed' | 'upcoming';

/**
 * One notification window's overall state, for its colour. Green ('done') only when every dose
 * was taken; a finished group with any skip is 'skipped' (amber), so a skip never reads as success.
 */
function windowState(group: Dose[]): WindowState {
  if (group.every((d) => d.status === 'taken' || d.status === 'skipped')) {
    return group.some((d) => d.status === 'skipped') ? 'skipped' : 'done';
  }
  if (group.some((d) => d.status === 'due')) return 'due';
  if (group.some((d) => d.status === 'missed')) return 'missed';
  return 'upcoming';
}

function groupKey(group: Dose[]): string {
  return `${group[0].med.id}|${group[0].key}`;
}

/** What a finished group says beside its time: "All taken", or how it split. */
function doneSummary(group: Dose[]): string {
  const skipped = group.filter((d) => d.status === 'skipped').length;
  const taken = group.length - skipped;
  if (!skipped) return group.length > 1 ? '✓ All taken' : '✓ Taken';
  if (!taken) return 'Skipped';
  return `✓ ${taken} taken · ${skipped} skipped`;
}

export const TodayPanel = memo(function TodayPanel({ meds, logs, now, onLog, onUndo, onOpenMed }: Props) {
  const idPrefix = useId();
  const doses = useMemo(() => dosesForDay(meds, logs, now, now), [meds, logs, now]);
  const done = useMemo(() => doses.filter((d) => d.status === 'taken').length, [doses]);
  // Doses that would share a reminder notification are grouped together.
  const windows = useMemo(() => splitIntoWindows(doses, (d) => d.at.getTime()), [doses]);

  // A fully done group folds to one line, unless the user has opened it. One the user has just
  // acted in is held open briefly, then folds with an animation once its last dose is logged.
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [held, setHeld] = useState<ReadonlySet<string>>(() => new Set());
  const holdTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  useEffect(() => {
    const timers = holdTimers.current;
    return () => timers.forEach(clearTimeout);
  }, []);

  const groupOfDose = useMemo(
    () => new Map(windows.flatMap((g) => g.map((d) => [`${d.med.id}|${d.key}`, groupKey(g)] as const))),
    [windows],
  );
  // Read through a ref so handleLog keeps one identity and the memoised rows don't all re-render.
  const groupOf = useRef(groupOfDose);
  useEffect(() => {
    groupOf.current = groupOfDose;
  }, [groupOfDose]);

  const toggle = useCallback((key: string, isOpen: boolean) => {
    setOpen((prev) => {
      if (prev.has(key) === isOpen) return prev;
      const next = new Set(prev);
      if (isOpen) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);

  const handleLog = useCallback<Props['onLog']>(
    (medId, key, status) => {
      const group = groupOf.current.get(`${medId}|${key}`);
      if (group) {
        // Logging in a group the user opened lets it fold again once it's done.
        toggle(group, false);
        setHeld((prev) => new Set(prev).add(group));
        const timers = holdTimers.current;
        clearTimeout(timers.get(group));
        timers.set(
          group,
          setTimeout(() => {
            timers.delete(group);
            setHeld((prev) => {
              const next = new Set(prev);
              next.delete(group);
              return next;
            });
          }, FOLD_DELAY_MS),
        );
      }
      onLog(medId, key, status);
    },
    [onLog, toggle],
  );
  if (!doses.length) return null;

  return (
    <section className="today card" aria-labelledby="today-title">
      <div className="today-head">
        <h2 id="today-title">Today</h2>
        <span className="muted">
          {done} of {doses.length} taken
        </span>
      </div>
      <div className="today-bar" aria-hidden>
        {/* Slid in rather than resized, so it animates without a layout every frame. */}
        <span style={{ transform: `translateX(${(done / doses.length) * 100 - 100}%)` }} />
      </div>
      {/* Each reminder notification's doses share a rail coloured by how that group is going. */}
      <ul className="today-rails">
        {windows.map((group, i) => {
          const key = groupKey(group);
          const state = windowState(group);
          const time = formatClock(group[0].at);
          // Every dose in it was taken or skipped, so there's nothing left to do.
          const finished = state === 'done' || state === 'skipped';
          const folded = finished && !open.has(key) && !held.has(key);
          const bodyId = `${idPrefix}-rail-${i}`;
          return (
            <li key={key} className={`today-rail rail-${state}${folded ? ' is-folded' : ''}`}>
              {finished ? (
                <button
                  type="button"
                  className="rail-head rail-fold"
                  aria-expanded={!folded}
                  aria-controls={bodyId}
                  onClick={() => toggle(key, folded)}
                >
                  <span className="rail-time">{time}</span>
                  <span className="rail-summary">{doneSummary(group)}</span>
                  <span className="rail-names" aria-hidden={!folded}>
                    {group.map((d) => d.med.name).join(', ')}
                  </span>
                  <span className="rail-chevron" aria-hidden>
                    ›
                  </span>
                </button>
              ) : (
                <div className="rail-head">
                  <span className="rail-time">{time}</span>
                </div>
              )}
              <div className="rail-body" id={bodyId}>
                <ul className="today-list">
                  {group.map((d) => (
                    <TodayRow
                      key={`${d.med.id}|${d.key}`}
                      med={d.med}
                      doseKey={d.key}
                      atMs={d.at.getTime()}
                      status={d.status}
                      onLog={handleLog}
                      onUndo={onUndo}
                      onOpenMed={onOpenMed}
                      clockInLine={d.at.getTime() !== group[0].at.getTime()}
                    />
                  ))}
                </ul>
              </div>
            </li>
          );
        })}
      </ul>
    </section>
  );
});
