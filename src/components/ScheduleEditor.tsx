import { useId } from 'react';
import { DEFAULT_TIMES, fromDateKey, PRESET_LABELS, toDateKey, WEEKDAY_SHORT } from '../../shared/schedule';
import { formatDay } from '../lib/doses';
import { animatesOut } from '../lib/leave';
import type { FrequencyPreset, Schedule } from '../../shared/types';
import { ChoiceCards, Stepper } from './controls';
import { Alert, Icon } from './Icon';
import { DateField, TimeField } from './pickers';

interface Props {
  value: Schedule;
  /** The start date saved before this edit, when editing an existing medication. */
  savedStartDate?: string;
  /** Show the start date as text instead of a field (changing the schedule from now on). */
  lockStartDate?: boolean;
  /** With lockStartDate: the day the new schedule (and its every-N-day count) starts. */
  restart?: RestartDay;
  onRestartChange?: (r: RestartDay) => void;
  onChange: (s: Schedule) => void;
}

export type RestartDay = 'today' | 'tomorrow';

/** The local day `r` names, as a Date at midnight. */
export function restartDate(r: RestartDay, now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate() + (r === 'tomorrow' ? 1 : 0));
}

/**
 * The first day a schedule may end on. One changed from `restart` on can't end before that: it would
 * hide the doses logged since.
 */
export function earliestEnd(startDate: string, restart?: RestartDay, now = new Date()): string {
  const from = restart ? toDateKey(restartDate(restart, now)) : startDate;
  return from > startDate ? from : startDate;
}

const PRESETS = (
  [
    ['daily', 'Once a day'],
    ['twice_daily', 'Morning, evening'],
    ['every_other_day', 'Every 2nd day'],
    ['custom', 'Days, weeks, times'],
  ] as const
).map(([id, hint]) => ({ id, label: PRESET_LABELS[id], hint }));
const SHORTCUTS: [string, number[]][] = [
  ['Every day', [0, 1, 2, 3, 4, 5, 6]],
  ['Weekdays', [1, 2, 3, 4, 5]],
  ['Weekends', [0, 6]],
];

/** Fixed dose counts per preset; custom allows 1–8. */
const PRESET_COUNT: Partial<Record<FrequencyPreset, number>> = { daily: 1, twice_daily: 2, every_other_day: 1 };
const MAX_TIMES = 8;

function addHours(hhmm: string, h: number): string {
  const [hh, mm] = hhmm.split(':').map(Number);
  return `${String((hh + h) % 24).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function fitTimes(times: string[], count: number | undefined, preset: FrequencyPreset): string[] {
  if (!count) return times.length ? times : [...DEFAULT_TIMES[preset]];
  const out = times.slice(0, count);
  while (out.length < count) out.push(out.length ? addHours(out[out.length - 1], 12) : DEFAULT_TIMES[preset][out.length] ?? '09:00');
  return out;
}

export function ScheduleEditor({ value: s, savedStartDate, lockStartDate = false, restart, onRestartChange, onChange }: Props) {
  const uid = useId();
  const set = (patch: Partial<Schedule>) => onChange({ ...s, ...patch });
  // Until the user picks times, the schedule follows its preset's usual ones.
  const times = s.useSpecificTimes ? s.times : DEFAULT_TIMES[s.preset];
  const setTimes = (next: string[]) => set({ useSpecificTimes: true, times: next });

  const setPreset = (preset: FrequencyPreset) => {
    const base = s.useSpecificTimes ? s.times : DEFAULT_TIMES[preset];
    const next: Schedule = { ...s, preset, times: fitTimes(base, PRESET_COUNT[preset], preset) };
    if (preset === 'custom') {
      next.interval ??= 1;
      next.unit ??= 'week';
      next.weekdays ??= [1, 2, 3, 4, 5];
    }
    onChange(next);
  };

  const fixedCount = PRESET_COUNT[s.preset];
  const interval = s.interval ?? 1;
  const unit = s.unit ?? 'week';
  const weekdays = s.weekdays ?? [];

  return (
    <>
      <div className="field">
        <span className="field-label" id={`${uid}-often`}>
          How often?
        </span>
        <ChoiceCards labelledBy={`${uid}-often`} items={PRESETS} value={s.preset} onChange={setPreset} />
      </div>

      {s.preset === 'custom' && (
        <div ref={animatesOut} className="sched-custom">
          <div className="sched-repeat">
            <span>Repeat every</span>
            <Stepper label="Repeat every" value={interval} min={1} max={365} onChange={(n) => set({ interval: n })} />
            <div className="sched-units" role="group" aria-label="Days or weeks">
              {(['day', 'week'] as const).map((u) => (
                <button key={u} type="button" className="pick" aria-pressed={unit === u} onClick={() => set({ unit: u })}>
                  {interval === 1 ? u : `${u}s`}
                </button>
              ))}
            </div>
          </div>
          {unit === 'week' && (
            <div className="field">
              <span className="field-label" id={`${uid}-wd`}>
                On these days
              </span>
              <div className="weekdays" role="group" aria-labelledby={`${uid}-wd`}>
                {WEEKDAY_SHORT.map((d, i) => (
                  <button
                    key={d}
                    type="button"
                    className="pick"
                    aria-pressed={weekdays.includes(i)}
                    aria-label={d}
                    onClick={() =>
                      set({ weekdays: weekdays.includes(i) ? weekdays.filter((x) => x !== i) : [...weekdays, i].sort() })
                    }
                  >
                    {d.slice(0, 2)}
                    <span className="weekday-rest">{d.slice(2)}</span>
                  </button>
                ))}
              </div>
              <div className="weekday-shortcuts">
                {SHORTCUTS.map(([label, days]) => (
                  <button key={label} type="button" className="btn btn-ghost btn-sm" onClick={() => set({ weekdays: days })}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      <div className="field" role="group" aria-labelledby={`${uid}-times`}>
        <span className="field-label" id={`${uid}-times`}>
          {times.length > 1 ? 'Times' : 'Time'}
        </span>
        <div className="times">
          {times.map((t, i) => (
            <TimeField
              key={i}
              label={times.length > 1 ? `Dose ${i + 1} time` : 'Dose time'}
              value={t}
              invalid={!t || times.indexOf(t) !== i}
              onChange={(v) => v !== t && setTimes(times.map((x, j) => (j === i ? v : x)))}
              onRemove={!fixedCount && times.length > 1 ? () => setTimes(times.filter((_, j) => j !== i)) : undefined}
            />
          ))}
          {!fixedCount && times.length < MAX_TIMES && (
            <button
              type="button"
              className="btn btn-text btn-lg"
              onClick={() => setTimes([...times, addHours(times[times.length - 1] || '08:00', 4)])}
            >
              <Icon name="plus" size={18} />
              Add a time
            </button>
          )}
        </div>
      </div>

      {lockStartDate && restart && onRestartChange && (
        <div className="field">
          <span className="field-label" id={`${uid}-restart`}>
            New schedule starts
          </span>
          <ChoiceCards
            labelledBy={`${uid}-restart`}
            items={(['today', 'tomorrow'] as const).map((r) => ({
              id: r,
              label: r === 'today' ? 'Today' : 'Tomorrow',
              hint: formatDay(restartDate(r)),
            }))}
            value={restart}
            onChange={onRestartChange}
          />
          {(s.preset === 'every_other_day' || (s.preset === 'custom' && interval > 1)) && (
            <span className="field-hint">
              The {s.preset === 'every_other_day' ? 'every-other-day' : 'repeat'} count starts again on this day.
            </span>
          )}
        </div>
      )}

      <div className="form-grid">
        {lockStartDate ? (
          <div className="field">
            <span className="field-label">First started</span>
            <p className="fixed-value">{formatDay(fromDateKey(s.startDate))}</p>
          </div>
        ) : (
          <div className="field">
            <label id={`${uid}-start-label`} htmlFor={`${uid}-start`}>
              Starts
            </label>
            <DateField id={`${uid}-start`} labelledBy={`${uid}-start-label`} value={s.startDate} onChange={(d) => d && set({ startDate: d })} />
          </div>
        )}
        <div className="field">
          <label id={`${uid}-end-label`} htmlFor={`${uid}-end`}>
            Ends
          </label>
          <DateField
            id={`${uid}-end`}
            labelledBy={`${uid}-end-label`}
            value={s.endDate}
            empty="Never"
            clearLabel="No end date"
            min={earliestEnd(s.startDate, lockStartDate ? restart : undefined)}
            onChange={(d) => set({ endDate: d })}
          />
        </div>
      </div>
      {savedStartDate !== undefined && s.startDate > savedStartDate && (
        <Alert kind="warning" role="note">
          Doses before the new start date won't show in this medication's history or count toward adherence. To change the
          schedule from today on, keep the start date as it was.
        </Alert>
      )}
    </>
  );
}
