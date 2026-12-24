import { memo, useMemo, type CSSProperties } from 'react';
import type { DoseLog, Medication } from '../../shared/types';
import { dosesForDay, formatClock, formatDayName, nextDoseFor, supplyDaysLeft } from '../lib/doses';
import { shortSchedule, strengthText } from '../lib/medText';
import { logsByMed, supplyOnHand } from '../lib/supply';
import { Icon } from './Icon';
import { MedIcon } from './MedIcon';

interface Props {
  med: Medication;
  /** This medication's dose logs only. */
  medLogs: DoseLog[];
  /** Units on hand now (derived), undefined if supply isn't tracked. */
  onHand: number | undefined;
  now: Date;
  /** One stable callback for every tile; gets the medication id. */
  onOpen: (id: string) => void;
}

const NO_LOGS: DoseLog[] = [];
const minuteOf = (d: Date) => Math.floor(d.getTime() / 60_000);

function sameLogs(a: DoseLog[], b: DoseLog[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const x = a[i];
    const y = b[i];
    if (x !== y && (x.scheduledFor !== y.scheduledFor || x.status !== y.status)) return false;
  }
  return true;
}

function MedTileView({ med, medLogs, onHand, now, onOpen }: Props) {
  const today = dosesForDay([med], medLogs, now, now);
  const takenToday = today.filter((d) => d.status === 'taken').length;
  const next = nextDoseFor(med, medLogs, now, today);
  const daysLeft = supplyDaysLeft(med, onHand, now);
  const due = next?.status === 'due';

  return (
    <button type="button" id={`med-${med.id}`} className="tile card" onClick={() => onOpen(med.id)} style={{ '--med': med.color } as CSSProperties}>
      <span className="tile-head">
        <span className="tile-title">
          <span className="tile-name">
            {med.name}
            {!med.notificationsEnabled && (
              <span className="tile-off" role="img" aria-label="Reminders off" title="Reminders off">
                <Icon name="belloff" size={16} />
              </span>
            )}
          </span>
          <span className="tile-sub">{strengthText(med)}</span>
        </span>
        <MedIcon form={med.form} color={med.color} name={med.name} />
      </span>
      <span className="tile-rows">
        <span>Schedule</span>
        <span>{shortSchedule(med.schedule)}</span>
        <span>Next</span>
        <span className={due ? 'tile-next is-due' : 'tile-next'}>
          {due ? 'Due now' : next ? `${formatDayName(next.at, now)}, ${formatClock(next.at)}` : 'No upcoming doses'}
        </span>
      </span>
      <span className="tile-foot">
        <span className="tile-today">
          {today.map((d) => (
            <span key={d.key} className={`dot dot-${d.status}`} aria-hidden />
          ))}
          {today.length ? `${takenToday} of ${today.length} today` : 'No doses today'}
        </span>
        {typeof onHand === 'number' && (
          <span className={`chip${daysLeft !== null && daysLeft <= 7 ? ' chip-warn' : ''}`}>
            {daysLeft === null ? `${onHand} left` : `${daysLeft} ${daysLeft === 1 ? 'day' : 'days'} left`}
          </span>
        )}
      </span>
    </button>
  );
}

/**
 * Re-renders only when this medication, its own logs or its supply changed, or the clock minute
 * moved (the labels are minute-granular), not on a refresh within the same minute, a dialog change or
 * another medication's dose.
 */
export const MedTile = memo(
  MedTileView,
  (a, b) =>
    a.med === b.med &&
    a.onHand === b.onHand &&
    a.onOpen === b.onOpen &&
    minuteOf(a.now) === minuteOf(b.now) &&
    sameLogs(a.medLogs, b.medLogs),
);

interface GridProps {
  meds: Medication[];
  logs: DoseLog[];
  now: Date;
  onOpen: (id: string) => void;
}

/** The medication tiles. Memoised as a whole so opening/closing panes doesn't touch 500 tiles. */
export const MedGrid = memo(function MedGrid({ meds, logs, now, onOpen }: GridProps) {
  const byMed = logsByMed(logs); // cached per log array
  const onHand = useMemo(() => new Map(meds.map((m) => [m.id, supplyOnHand(m, logs)])), [meds, logs]);
  return (
    <div className="tiles">
      {meds.map((m) => (
        <MedTile key={m.id} med={m} medLogs={byMed.get(m.id) ?? NO_LOGS} onHand={onHand.get(m.id)} now={now} onOpen={onOpen} />
      ))}
    </div>
  );
});
