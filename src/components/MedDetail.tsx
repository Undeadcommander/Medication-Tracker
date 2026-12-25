import { useMemo, useRef, useState } from 'react';
import { describeSchedule, fromDateKey } from '../../shared/schedule';
import type { DoseLog, DoseStatus, Medication } from '../../shared/types';
import { adherence, dosesInRange, formatClock, formatDay, formatDayName, nextDoseFor, supplyDaysLeft, type Dose } from '../lib/doses';
import { amountText, strengthText } from '../lib/medText';
import { supplyOnHand } from '../lib/supply';
import { Segmented } from './controls';
import { Icon } from './Icon';
import { MedIcon } from './MedIcon';
import { ConfirmBar, Pane } from './Pane';
import '../styles/medication.css';

interface Props {
  med: Medication;
  logs: DoseLog[];
  now: Date;
  /** Where closing leads on a phone, whose screens show one view at a time. */
  backTo: string;
  onClose: () => void;
  onEdit: () => void;
  /** Open the "Change schedule" view. */
  onChangeSchedule: () => void;
  onDelete: () => void;
  onToggleNotifications: (on: boolean) => void;
  onLog: (key: string, status: DoseStatus) => void;
  onUndo: (key: string) => void;
}

const TABS = [
  { id: 'overview', label: 'Overview' },
  { id: 'doses', label: 'Doses' },
  { id: 'about', label: 'About' },
] as const;

const DAYS = 14;
/** Doses listed before "Show all". */
const HISTORY_SHOWN = 10;

let shortDay: Intl.DateTimeFormat | null = null;
/** "Nov 10", with the year when it isn't this one. */
function dayText(key: string, now: Date): string {
  const d = fromDateKey(key);
  const text = (shortDay ??= new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })).format(d);
  return d.getFullYear() === now.getFullYear() ? text : `${text}, ${d.getFullYear()}`;
}

const STATUS_TEXT: Record<Dose['status'], string> = { taken: 'Taken', skipped: 'Skipped', missed: 'Missed', due: 'Due now', upcoming: 'Later', untracked: 'Before you added it' };


function Line({ label, children, action }: { label: string; children: React.ReactNode; action?: React.ReactNode }) {
  return (
    <div className="line">
      <dt>{label}</dt>
      <dd>{children}</dd>
      {action}
    </div>
  );
}

export function MedDetail({ med, logs, now, backTo, onClose, onEdit, onChangeSchedule, onDelete, onToggleNotifications, onLog, onUndo }: Props) {
  const [confirmDelete, setConfirmDelete] = useState(false);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const cancelDelete = () => {
    setConfirmDelete(false);
    deleteButton.current?.focus();
  };
  const [tab, setTab] = useState<(typeof TABS)[number]['id']>('overview');
  const [showAll, setShowAll] = useState(false);
  const info = med.drugInfo;
  // These scan schedule occurrences and the log index; only redo them when their inputs change.
  const onHand = useMemo(() => supplyOnHand(med, logs), [med, logs]);
  const { next, adh, daysLeft, history, upcoming, strip } = useMemo(() => {
    const day = (n: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + n);
    const histFrom = new Date(now);
    histFrom.setDate(histFrom.getDate() - DAYS);
    // The next three days with doses, each with its times.
    const upcoming: { day: string; times: string[] }[] = [];
    for (const d of dosesInRange(med, logs, now, day(60), now)) {
      if (d.status !== 'upcoming') continue;
      const name = formatDayName(d.at, now);
      const last = upcoming[upcoming.length - 1];
      if (last?.day === name) last.times.push(formatClock(d.at));
      else if (upcoming.length < 3) upcoming.push({ day: name, times: [formatClock(d.at)] });
      else break;
    }
    const recent = dosesInRange(med, logs, day(1 - DAYS), new Date(day(1).getTime() - 1), now);
    return {
      next: nextDoseFor(med, logs, now),
      adh: adherence(med, logs, 30, now),
      daysLeft: supplyDaysLeft(med, onHand, now),
      history: dosesInRange(med, logs, histFrom, now, now)
        .filter((d) => d.status !== 'upcoming')
        .reverse(),
      upcoming,
      strip: Array.from({ length: DAYS }, (_, i) => {
        const date = day(i + 1 - DAYS);
        return { date, doses: recent.filter((d) => d.status !== 'untracked' && d.at.toDateString() === date.toDateString()) };
      }),
    };
  }, [med, logs, now, onHand]);

  // The strip has a box for each dose. The more in a day, the lower they are.
  const perDay = Math.max(...strip.map((d) => d.doses.length));
  const boxes = perDay > 6 ? 'is-many' : perDay > 3 ? 'is-few' : perDay > 1 ? 'is-some' : '';

  const s = med.schedule;
  const since =
    s.startDate > (s.endDate ?? '9999')
      ? ''
      : s.endDate
        ? `${dayText(s.startDate, now)} to ${dayText(s.endDate, now)}`
        : `${fromDateKey(s.startDate) > now ? 'Starts' : 'Since'} ${dayText(s.startDate, now)}`;
  const switchesAt = s.past?.length ? new Date(s.past[s.past.length - 1].until) : null;
  const newFrom = switchesAt && switchesAt > now ? `New schedule from ${formatDay(switchesAt)}` : '';
  const amount = amountText(med);
  const refillYear = med.refillDate && !med.refillDate.startsWith(`${now.getFullYear()}-`) ? `, ${med.refillDate.slice(0, 4)}` : '';
  const strength = strengthText(med);
  const generic = info?.genericName && info.genericName.toLowerCase() !== med.name.toLowerCase() ? info.genericName : undefined;
  const boxed = info?.boxedWarning?.replace(/^\s*(boxed )?warning\s*[:.]?\s*/i, '');
  // Its heading ("FETAL TOXICITY") when it has one, else its first sentence: the line opens all of it.
  const boxedTitle = boxed?.match(/^[A-Z][A-Z\d\s,/&()-]{4,}(?=\s[A-Z][a-z]|\s[A-Z]\s|[.:]|$)/)?.[0].replace(/\s+WARNING$/, '') ?? boxed?.match(/^.+?[.](?=\s|$)/)?.[0] ?? boxed;
  const sections = info
    ? (
        [
          ['Uses', info.indications],
          ['How to take it', info.dosageAndAdministration],
          ['Warnings', info.warnings],
          ['Side effects', info.sideEffects],
          ['Interactions', info.interactions],
        ] as const
      ).filter(([, text]) => text)
    : [];
  const panel = (id: string) => ({ id: `med-panel-${id}`, role: 'tabpanel', tabIndex: 0, 'aria-labelledby': `med-panel-${id}-tab` });

  return (
    <Pane
      title={med.name}
      name={`med:${med.id}`}
      onClose={onClose}
      header={(titleId) => (
        <>
          <div className="detail-bar">
            <button type="button" className="btn btn-text" onClick={onClose}>
              <Icon name="back" />
              <span className="is-wide-only">Medications</span>
              <span className="is-narrow-only">{backTo}</span>
            </button>
            <button
              ref={deleteButton}
              type="button"
              className="btn btn-icon btn-ghost"
              aria-label="Delete medication"
              title="Delete medication"
              aria-expanded={confirmDelete}
              onClick={() => setConfirmDelete(true)}
            >
              <Icon name="trash" size={22} />
            </button>
            <button type="button" className="btn btn-ghost detail-edit" onClick={onEdit}>
              <Icon name="edit" size={18} />
              Edit
            </button>
          </div>
          {confirmDelete && (
            <ConfirmBar question={`Delete ${med.name} and its history?`} stay="Cancel" go="Delete" onStay={cancelDelete} onGo={onDelete} />
          )}
          <div className="detail-hero">
            <span className="detail-icon">
              <MedIcon form={med.form} color={med.color} name={med.name} size={66} />
            </span>
            <div>
              <h2 id={titleId} tabIndex={-1}>
                {med.name}
              </h2>
              {strength && <p>{strength}</p>}
              {info?.purpose && <p className="clamp">{info.purpose}</p>}
            </div>
          </div>
        </>
      )}
    >
      <dl className="detail-facts">
        <div>
          <dt>
            {next?.status === 'due' ? 'Due now' : next ? `Next dose, ${formatDayName(next.at, now).replace(/^To/, 'to')}` : 'Nothing scheduled'}
          </dt>
          <dd>{next ? formatClock(next.at) : 'No doses'}</dd>
        </div>
        {adh.pct !== null && (
          <div title="Over the last 30 days">
            <dt>
              {adh.taken} of {adh.total} doses taken
            </dt>
            <dd>{adh.pct}%</dd>
          </div>
        )}
        {typeof onHand === 'number' && (
          <div>
            <dt>{daysLeft === null ? 'On hand' : `About ${daysLeft} ${daysLeft === 1 ? 'day' : 'days'}`}</dt>
            <dd>{onHand} left</dd>
          </div>
        )}
      </dl>

      <Segmented label={`About ${med.name}`} items={TABS} value={tab} onChange={setTab} panels="med-panel" />

      {tab === 'overview' && (
        <div {...panel('overview')}>
          <h3 className="detail-h">Last {DAYS} days</h3>
          <ul className={`days ${boxes}`}>
            {strip.map(({ date, doses }, i) => {
              const label = `${formatDay(date)}: ${doses.map((d) => `${formatClock(d.at)} ${STATUS_TEXT[d.status].toLowerCase()}`).join(', ') || 'no doses'}`;
              return (
                <li key={i} className={`day${doses.some((d) => d.status === 'missed') ? ' has-missed' : ''}`} title={label}>
                  {doses.map((d) => (
                    <span key={d.key} className={`day-box is-${d.status}`}>
                      {d.status === 'taken' && <Icon name="check" size={16} weight={3} />}
                      {d.status === 'missed' && <Icon name="x" size={16} weight={3} />}
                    </span>
                  ))}
                  <span aria-hidden className={i === DAYS - 1 ? 'is-today' : undefined}>
                    {date.getDate()}
                  </span>
                  <span className="visually-hidden">{label}</span>
                </li>
              );
            })}
          </ul>
          <dl className="lines">
            <Line
              label="Schedule"
              action={
                <button type="button" className="btn btn-sm" aria-label="Change schedule" onClick={onChangeSchedule}>
                  Change
                </button>
              }
            >
              {describeSchedule(s)}
              {[newFrom, since].filter(Boolean).map((t) => (
                <span key={t} className="line-sub">
                  {t}
                </span>
              ))}
            </Line>
            <Line
              label="Reminders"
              action={
                <input
                  type="checkbox"
                  role="switch"
                  className="switch"
                  aria-label={`Reminders for ${med.name}`}
                  checked={med.notificationsEnabled}
                  onChange={(e) => onToggleNotifications(e.target.checked)}
                />
              }
            >
              {med.notificationsEnabled ? 'Notify me at each dose' : 'Off'}
            </Line>
            {amount && <Line label="Each dose">{amount}</Line>}
            {med.instructions && <Line label="Instructions">{med.instructions}</Line>}
            {med.refillDate && <Line label="Refill date">{`${formatDay(fromDateKey(med.refillDate))}${refillYear}`}</Line>}
            {med.prescriber && <Line label="Prescriber">{med.prescriber}</Line>}
            {med.pharmacy && <Line label="Pharmacy">{med.pharmacy}</Line>}
            {med.notes && (
              <Line label="Notes">
                <span className="line-notes">{med.notes}</span>
              </Line>
            )}
          </dl>
          {boxed && (
            <button
              type="button"
              className="line detail-warning"
              onClick={() => {
                setTab('about');
                document.getElementById('med-panel-about-tab')?.focus();
              }}
            >
              <Icon name="warn" />
              <span>Boxed warning: {boxedTitle}</span>
              <Icon name="next" size={18} />
            </button>
          )}
        </div>
      )}

      {tab === 'doses' && (
        <div {...panel('doses')}>
          {upcoming.length > 0 && (
            <>
              <h3 className="detail-h">Coming up</h3>
              <ul className="log">
                {upcoming.map((u) => (
                  <li key={u.day}>
                    <span className="log-day">{u.day}</span>
                    <span className="muted">{u.times.join(', ')}</span>
                  </li>
                ))}
              </ul>
            </>
          )}
          <h3 className="detail-h">Last {DAYS} days</h3>
          {history.length ? (
            <>
              <ul className="log">
                {(showAll ? history : history.slice(0, HISTORY_SHOWN)).map((d) => {
                  const done = d.status === 'taken' || d.status === 'skipped';
                  const when = `${formatDay(d.at)}, ${formatClock(d.at)}`;
                  return (
                    <li key={d.key}>
                      <span className="log-when">{when}</span>
                      <span className={`log-status is-${d.status}`}>{STATUS_TEXT[d.status]}</span>
                      <button
                        type="button"
                        className="btn btn-text btn-sm"
                        aria-label={`${done ? 'Undo' : 'Mark taken'}, ${when}`}
                        onClick={() => (done ? onUndo(d.key) : onLog(d.key, 'taken'))}
                      >
                        {done ? 'Undo' : 'Mark taken'}
                      </button>
                    </li>
                  );
                })}
              </ul>
              {!showAll && history.length > HISTORY_SHOWN && (
                <button type="button" className="btn btn-sm log-all" onClick={() => setShowAll(true)}>
                  Show all {history.length}
                </button>
              )}
            </>
          ) : (
            <p className="muted detail-none">No doses recorded yet.</p>
          )}
        </div>
      )}

      {tab === 'about' && (
        <div {...panel('about')}>
          {boxed && (
            <p className="boxed" role="note">
              <strong>Boxed warning.</strong> {boxed}
            </p>
          )}
          {info ? (
            <>
              {sections.map(([title, text], i) => (
                <details key={title} className="about" open={i === 0}>
                  <summary>
                    {title}
                    <Icon name="down" size={18} />
                  </summary>
                  <p>{text}</p>
                </details>
              ))}
              <dl className="lines">
                {generic && <Line label="Generic name">{generic}</Line>}
                {info.drugClasses.length > 0 && <Line label="Drug class">{info.drugClasses.join(', ')}</Line>}
                {info.brandNames.length > 0 && <Line label="Brand names">{info.brandNames.slice(0, 6).join(', ')}</Line>}
              </dl>
              {info.sources.length > 0 && (
                <p className="about-links">
                  Learn more:{' '}
                  {info.sources.map((src, i) => (
                    <span key={src.url}>
                      {i > 0 && ', '}
                      <a href={src.url} target="_blank" rel="noopener noreferrer">
                        {src.label}
                      </a>
                    </span>
                  ))}
                </p>
              )}
              <p className="about-note">
                From public NLM RxNorm and FDA label data. It's a reference, not medical advice, so follow your
                prescriber's and pharmacist's directions.
              </p>
            </>
          ) : (
            <p className="muted detail-none">
              Dosely has no drug information for {med.name}: it looks it up by name when you add or edit a medication.
            </p>
          )}
        </div>
      )}
    </Pane>
  );
}
