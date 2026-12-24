import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { splitIntoWindows } from '../../shared/reminderText';
import type { DoseLog, DoseStatus, Medication } from '../../shared/types';
import { dosesForDay, lateDoses, formatAgo, formatClock, formatWhen, nextDoseFor, type Dose } from '../lib/doses';
import { amountText } from '../lib/medText';
import { Icon } from './Icon';
import { MedIcon } from './MedIcon';

interface Props {
  meds: Medication[];
  logs: DoseLog[];
  now: Date;
  onLog: (medId: string, key: string, status: DoseStatus) => void;
  onUndo: (medId: string, key: string) => void;
  onOpenMed: (id: string) => void;
}

/** Take and Undo share a spot, so a second tap this soon is a double tap, not a change of mind. */
const DOUBLE_TAP_MS = 400;
/** How long a just-finished group stays open, so the change is seen before it folds away. */
const FOLD_DELAY_MS = 700;
/** The fold itself (`.fold` in app.css), and long enough after for a tap already on its way. */
const FOLD_MS = 500;

/** A group of doses that share a reminder, by its state. `due` and `missed` have something left to do. */
type GroupState = 'due' | 'missed' | 'later' | 'taken' | 'skipped';

const idOf = (d: Dose) => `${d.med.id}|${d.key}`;
const isDone = (d: Dose) => d.status === 'taken' || d.status === 'skipped';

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
  const done = status === 'taken' || status === 'skipped';
  const line = [med.dosage, amountText(med), clockInLine ? formatClock(new Date(atMs)) : ''].filter(Boolean).join(', ');
  return (
    <li className={`dose${done ? ` is-${status}` : ''}`} data-dose={`${med.id}|${doseKey}`}>
      <span className="dose-icon">
        <MedIcon form={med.form} color={med.color} name={med.name} />
        <span className="dose-mark mark-taken">
          <Icon name="check" size={13} weight={3.4} />
        </span>
        <span className="dose-mark mark-skipped">
          <Icon name="minus" size={13} weight={3.4} />
        </span>
      </span>
      <button type="button" className="dose-med" onClick={() => onOpenMed(med.id)}>
        <span className="dose-name">{med.name}</span>
        <span className="dose-line">
          {line}
          {med.instructions && <span className="dose-note">{line ? `. ${med.instructions}` : med.instructions}</span>}
        </span>
      </button>
      {done ? (
        <span className="dose-actions">
          <span className="dose-status">{status === 'taken' ? 'Taken' : 'Skipped'}</span>
          <button type="button" className="dose-undo" aria-label={`Undo ${med.name}`} onClick={() => onUndo(med.id, doseKey)}>
            Undo
          </button>
        </span>
      ) : (
        <span className="dose-actions">
          <button type="button" className="dose-skip" aria-label={`Skip ${med.name}`} onClick={() => onLog(med.id, doseKey, 'skipped')}>
            Skip
          </button>
          <button type="button" className="dose-take" aria-label={`Take ${med.name}`} onClick={() => onLog(med.id, doseKey, 'taken')}>
            Take
          </button>
        </span>
      )}
    </li>
  );
});

function groupState(group: Dose[]): GroupState {
  // (A group with any skip never reads as all taken.)
  if (group.every(isDone)) return group.some((d) => d.status === 'skipped') ? 'skipped' : 'taken';
  if (group.some((d) => d.status === 'due')) return 'due';
  return group.some((d) => d.status === 'missed') ? 'missed' : 'later';
}

/** What a finished group says beside its time: "All taken", "1 taken, 1 skipped"… */
function doneSummary(group: Dose[]): string {
  const skipped = group.filter((d) => d.status === 'skipped').length;
  const taken = group.length - skipped;
  if (!skipped) return taken > 1 ? 'All taken' : 'Taken';
  return taken ? `${taken} taken, ${skipped} skipped` : skipped > 1 ? 'All skipped' : 'Skipped';
}

/** A dose's time, saying so when it's from before midnight (see lateDoses). */
function clockOf(at: Date, now: Date): string {
  return at.toDateString() === now.toDateString() ? formatClock(at) : `Yesterday, ${formatClock(at)}`;
}

/** The times under "Due now": "1:00 PM, 10 minutes ago", or each time when they differ. */
function dueTimes(open: Dose[], now: Date): string {
  const first = clockOf(open[0].at, now);
  const last = clockOf(open[open.length - 1].at, now);
  if (first === last) return `${first}, ${formatAgo(open[0].at, now)}`;
  return new Set(open.map((d) => d.at.getTime())).size === 2 ? `${first} and ${last}` : `${first} to ${last}`;
}

/** The next dose: today's first, else the soonest of any medication. */
function nextUp({ meds, logs, now }: Pick<Props, 'meds' | 'logs' | 'now'>, today: Dose[]): { text: string; name: string } | null {
  const later = today.find((d) => d.status === 'upcoming');
  if (later) return { text: `at ${formatClock(later.at)}`, name: later.med.name };
  let next: Dose | null = null;
  for (const m of meds) {
    const d = nextDoseFor(m, logs, now);
    // (Just after midnight tomorrow can already count as due, though it isn't in today's list.)
    if (d && (d.status === 'upcoming' || d.at.toDateString() !== now.toDateString()) && d.at > now && (!next || d.at < next.at)) next = d;
  }
  return next && { text: formatWhen(next.at, now), name: next.med.name };
}

export const TodayPanel = memo(function TodayPanel({ meds, logs, now, onLog, onUndo, onOpenMed }: Props) {
  const idPrefix = useId();
  const today = useMemo(() => dosesForDay(meds, logs, now, now), [meds, logs, now]);
  const doses = useMemo(() => [...lateDoses(meds, logs, now), ...today], [meds, logs, now, today]);
  // (Only shown when nothing is left today.)
  const next = useMemo(() => (doses.every(isDone) ? nextUp({ meds, logs, now }, doses) : null), [meds, logs, now, doses]);
  // Doses that share a reminder notification are one group. Groups never change places.
  const groups = useMemo(
    () => splitIntoWindows(doses, (d) => d.at.getTime()).map((list) => ({ key: idOf(list[0]), list, state: groupState(list) })),
    [doses],
  );

  // A finished group folds to one line where it is, unless opened again. One just finished here is
  // held open a moment (looking as it did, if it was due), and then folds.
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const [held, setHeld] = useState<ReadonlyMap<string, { due: boolean; folding: boolean }>>(() => new Map());
  const foldTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(foldTimer.current), []);
  const setOpen = (key: string, on: boolean) =>
    setOpened((prev) => {
      const next = new Set(prev);
      if (on) next.add(key);
      else next.delete(key);
      return next;
    });
  // One timer for all of them: folding moves what's below, so it waits for a pause between taps, or a
  // tap meant for the next group could land on another medication. (`.is-sliding` ignores taps.)
  const foldAfterPause = () => {
    clearTimeout(foldTimer.current);
    foldTimer.current = setTimeout(() => {
      setHeld((h) => new Map([...h].map(([key, { due }]) => [key, { due, folding: true }])));
      foldTimer.current = setTimeout(() => setHeld((h) => (h.size ? new Map() : h)), FOLD_MS);
    }, FOLD_DELAY_MS);
  };
  const hold = (key: string, due: boolean) => {
    setOpen(key, false);
    setHeld((h) => new Map(h).set(key, { due, folding: false }));
    foldAfterPause();
  };
  const sliding = groups.some((g) => held.get(g.key)?.folding && (g.state === 'taken' || g.state === 'skipped'));

  // Read through a ref so the handlers keep one identity and the memoised rows don't all re-render.
  const latest = useRef(groups);
  useEffect(() => {
    latest.current = groups;
  }, [groups]);
  // Said to screen readers, since the change is otherwise only seen.
  const [said, setSaid] = useState({ text: '', n: 0 });
  // (Numbered, so the same words twice in a row are said twice.)
  const say = (text: string) => setSaid((s) => ({ text, n: s.n + 1 }));
  const status = (
    <p className="visually-hidden" role="status">
      <span key={said.n}>{said.text}</span>
    </p>
  );
  const names = useRef(new Map<string, string>());
  names.current = new Map(meds.map((m) => [m.id, m.name]));
  // The button pressed is replaced by another: for the keyboard, the focus goes on to that one.
  const panel = useRef<HTMLElement>(null);
  const refocus = useRef<string | null>(null);
  const keepFocus = (id: string) => {
    if (document.activeElement?.closest?.('.today')) refocus.current = id;
  };
  useLayoutEffect(() => {
    const id = refocus.current;
    refocus.current = null;
    if (!id || panel.current?.contains(document.activeElement)) return;
    const row = [...(panel.current?.querySelectorAll<HTMLElement>('[data-dose]') ?? [])].find((el) => el.dataset.dose === id);
    row?.querySelector<HTMLElement>('.dose-undo, .dose-take')?.focus({ preventScroll: true });
  }, [logs]);
  // Folding hides the button that has the focus: it goes on to the one that opens the group again.
  useLayoutEffect(() => {
    const hidden = document.activeElement?.closest?.('.today .is-folded > .fold');
    hidden?.parentElement?.querySelector<HTMLElement>('.slot-toggle')?.focus({ preventScroll: true });
  }, [held]);
  // A due group also turns into a plain one (or back) at once, when only later doses are left in it:
  // the rows move, so a tap this soon after was meant for what was there before.
  const blocks = groups
    .map((g) => {
      const h = g.list.every(isDone) ? held.get(g.key) : undefined;
      return g.state === 'due' || (h?.due && !h.folding) ? 1 : 0;
    })
    .join('');
  const moved = useRef({ blocks, at: 0 });
  useLayoutEffect(() => {
    if (moved.current.blocks !== blocks) moved.current = { blocks, at: Date.now() };
  }, [blocks]);
  const justMoved = () => Date.now() - moved.current.at < DOUBLE_TAP_MS;
  const lastTap = useRef({ id: '', at: 0 });
  /** Whether this tap on a dose is the second half of a double tap. */
  const isRepeat = (id: string) => {
    if (justMoved()) return true;
    const at = Date.now();
    const repeat = lastTap.current.id === id && at - lastTap.current.at < DOUBLE_TAP_MS;
    // (An ignored tap doesn't start the wait over, so the next one counts.)
    if (!repeat) lastTap.current = { id, at };
    return repeat;
  };

  const log = useCallback<Props['onLog']>(
    (medId, key, status) => {
      const id = `${medId}|${key}`;
      const group = latest.current.find((g) => g.list.some((d) => idOf(d) === id));
      if (group) hold(group.key, group.state === 'due');
      keepFocus(id);
      say(`${names.current.get(medId)} ${status}`);
      onLog(medId, key, status);
    },
    [onLog],
  );
  const handleLog = useCallback<Props['onLog']>(
    (medId, key, status) => {
      if (!isRepeat(`${medId}|${key}`)) log(medId, key, status);
    },
    [log],
  );
  const handleUndo = useCallback<Props['onUndo']>(
    (medId, key) => {
      const id = `${medId}|${key}`;
      if (isRepeat(id)) return;
      keepFocus(id);
      say(`${names.current.get(medId)} not taken yet`);
      foldAfterPause();
      onUndo(medId, key);
    },
    [onUndo],
  );

  if (!doses.length) {
    return (
      <section className="today card today-none" aria-labelledby="today-title" ref={panel}>
        {status}
        <h2 id="today-title" tabIndex={-1}>Today</h2>
        <p>No doses today.</p>
        <p className="muted">{next ? `Next: ${next.name}, ${next.text}` : 'No doses coming up.'}</p>
      </section>
    );
  }

  const taken = today.filter((d) => d.status === 'taken').length;
  const takeTogether = (open: Dose[]) => {
    if (justMoved()) return;
    // (Not a repeat of a tap on one of them, however soon after: all of them are meant.)
    open.forEach((d) => log(d.med.id, d.key, 'taken'));
    say(`${open.map((d) => d.med.name).join(', ')} taken`);
  };
  // Separate scheduled doses of one medication can both be due.
  // Keep those actions individual so a bulk tap can't record both by accident.
  const dueNow = doses.filter((d) => d.status === 'due');
  const canTakeTogether = new Set(dueNow.map((d) => d.med.id)).size === dueNow.length;

  const rows = (list: Dose[], groupAt?: number) => (
    <ul className="doses">
      {list.map((d) => (
        <TodayRow
          key={idOf(d)}
          med={d.med}
          doseKey={d.key}
          atMs={d.at.getTime()}
          status={d.status}
          onLog={handleLog}
          onUndo={handleUndo}
          onOpenMed={onOpenMed}
          clockInLine={d.at.getTime() !== groupAt}
        />
      ))}
    </ul>
  );
  return (
    <section className="today card" aria-labelledby="today-title" ref={panel}>
      {status}
      <div className="today-head">
        <h2 id="today-title" tabIndex={-1}>Today</h2>
        <span className="muted">{today.length ? `${taken} of ${today.length} taken` : 'No doses today'}</span>
        <div className="today-bar" aria-hidden>
          {/* Slid in rather than resized, so it animates without a layout every frame. */}
          <span style={{ transform: `translateX(${(taken / (today.length || 1)) * 100 - 100}%)` }} />
        </div>
      </div>

      <div className={`slots${sliding ? ' is-sliding' : ''}`}>
        {groups.map(({ key, list, state }, i) => {
          const time = clockOf(list[0].at, now);
          const finished = state === 'taken' || state === 'skipped';
          const hold = finished ? held.get(key) : undefined;
          const folded = finished && !opened.has(key) && (!hold || hold.folding);
          const block = state === 'due' || (hold?.due && !hold.folding);
          const bodyId = `${idPrefix}-${i}`;
          const open = list.filter((d) => d.status === 'due');
          return (
            <div key={key} className={`slot is-${state}${block ? ' due' : ''}${folded ? ' is-folded' : ''}`}>
              {finished ? (
                <h3>
                  <button type="button" className="slot-toggle" aria-expanded={!folded} aria-controls={bodyId} onClick={() => setOpen(key, folded || Boolean(hold))}>
                    <span>{time}</span>
                    <span className="slot-sum">
                      {state === 'taken' && <Icon name="check" size={16} weight={2.6} />}
                      {doneSummary(list)}
                    </span>
                    <span className="slot-names" aria-hidden={!folded}>
                      {list.map((d) => d.med.name).join(', ')}
                    </span>
                    <Icon name="down" size={18} />
                  </button>
                </h3>
              ) : state === 'due' ? (
                <div className="due-head">
                  <div>
                    <h3>Due now</h3>
                    <p>{dueTimes(open, now)}</p>
                  </div>
                  {canTakeTogether && open.length > 1 && (
                    <button type="button" className="due-all" onClick={() => takeTogether(open)}>
                      {open.length === 2 ? 'Take both' : `Take all ${open.length}`}
                    </button>
                  )}
                </div>
              ) : (
                <h3>
                  {time}
                  {state === 'missed' && ', missed'}
                </h3>
              )}
              <div className={`fold${state === 'due' || hold?.due ? ' due-rows' : ''}`} id={bodyId}>
                <div>{rows(list, list[0].at.getTime())}</div>
              </div>
            </div>
          );
        })}
        {doses.every(isDone) && <p className="today-done">All done for today. {next ? `Next dose ${next.text}.` : 'No doses coming up.'}</p>}
      </div>
    </section>
  );
});
