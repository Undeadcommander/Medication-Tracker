// Time and date fields. On a phone or tablet they're the device's own pickers; with a mouse, a
// field to type in plus a panel to pick from.
import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import { formatTime12, fromDateKey, toDateKey } from '../../shared/schedule';
import { formatDay } from '../lib/doses';
import { parseTime } from '../lib/medText';
import { Icon } from './Icon';
import { Popover, Segmented, usePopover } from './controls';

/** Touch is the main way in: the device's own pickers are better there. */
function useTouch(): boolean {
  return useState(() => typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches)[0];
}

const pad = (n: number) => String(n).padStart(2, '0');
const HOURS = [12, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
const MINUTES = [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55];
const HALVES = [
  { id: 'AM', label: 'AM' },
  { id: 'PM', label: 'PM' },
] as const;

/** A dose time, "HH:MM" (24 h) like the schedule stores it. */
export function TimeField({
  label,
  value,
  onChange,
  invalid,
  onRemove,
}: {
  label: string;
  value: string;
  onChange: (hhmm: string) => void;
  invalid?: boolean;
  onRemove?: () => void;
}) {
  const touch = useTouch();
  const pop = usePopover();
  const popupId = useId();
  const [typing, setTyping] = useState<string | null>(null);
  const [h, m] = /^\d\d:\d\d$/.test(value) ? value.split(':').map(Number) : [9, 0];
  const set = (hour: number, minute: number) => {
    setTyping(null);
    onChange(`${pad(hour)}:${pad(minute)}`);
  };
  /** Take what was typed; something that isn't a time goes back to what it was. */
  const commit = () => {
    const t = typing === null ? null : parseTime(typing, h >= 12);
    if (t) onChange(t);
    setTyping(null);
  };

  return (
    <div className="timebox" ref={pop.ref} onKeyDown={pop.onKeyDown}>
      <div className="timebox-field">
        {touch ? (
          <input type="time" className="input" aria-label={label} aria-invalid={invalid} value={value} onChange={(e) => onChange(e.target.value)} required />
        ) : (
          <input
            className="input"
            data-opener
            role="combobox"
            aria-haspopup="dialog"
            aria-expanded={pop.open}
            aria-controls={pop.open ? popupId : undefined}
            aria-label={label}
            aria-invalid={invalid}
            autoComplete="off"
            spellCheck={false}
            value={typing ?? (value ? formatTime12(value) : '')}
            onChange={(e) => setTyping(e.target.value)}
            onClick={() => pop.setOpen(true)}
            onFocus={(e) => e.target.select?.()}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                // Done with the time, not with the form.
                if (typing === null && !pop.open) return;
                e.preventDefault();
                commit();
                pop.setOpen(false);
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                pop.setOpen(true);
              } else if (e.key === 'Escape' && typing !== null) {
                // Drops what was typed. (With the panel closed, that's all it does.)
                setTyping(null);
                if (!pop.open) e.preventDefault();
              }
            }}
          />
        )}
        {onRemove && (
          <button
            type="button"
            className="timebox-remove"
            aria-label={`Remove ${value ? formatTime12(value) : label}`}
            onClick={() => {
              // (The next time takes this one's place: it mustn't find the panel, or half-typed text, open.)
              setTyping(null);
              pop.setOpen(false);
              onRemove();
            }}
          >
            <Icon name="x" size={16} />
          </button>
        )}
      </div>
      {pop.open && !touch && (
        <Popover id={popupId} label={label} width={336}>
          <p className="pick-label">Hour</p>
          <div className="pick-grid">
            {HOURS.map((x, i) => (
              <button key={x} type="button" aria-pressed={h % 12 === i} onClick={() => set((h >= 12 ? 12 : 0) + i, m)}>
                {x}
              </button>
            ))}
          </div>
          <p className="pick-label">Minute</p>
          <div className="pick-grid">
            {MINUTES.map((x) => (
              <button key={x} type="button" aria-pressed={m === x} onClick={() => set(h, x)}>
                {pad(x)}
              </button>
            ))}
          </div>
          <p className="field-hint">For another minute, type it above, like 8:07.</p>
          <div className="pick-foot">
            <Segmented label="AM or PM" items={HALVES} value={h >= 12 ? 'PM' : 'AM'} onChange={(x) => set((h % 12) + (x === 'PM' ? 12 : 0), m)} />
            <button type="button" className="btn btn-primary btn-lg" onClick={pop.close}>
              Done
            </button>
          </div>
        </Popover>
      )}
    </div>
  );
}

let monthFmt: Intl.DateTimeFormat | null = null;
let longFmt: Intl.DateTimeFormat | null = null;

function Calendar({ value, start, min, onPick }: { value?: string; start: string; min?: string; onPick: (key: string) => void }) {
  // The day the arrow keys are on; its month is the one shown.
  const [day, setDay] = useState(value ?? start);
  const grid = useRef<HTMLDivElement>(null);
  const move = useRef(true);
  useEffect(() => {
    if (move.current) grid.current?.querySelector<HTMLElement>('[tabindex="0"]')?.focus({ preventScroll: true });
    move.current = false;
  }, [day]);
  const d = fromDateKey(day);
  const today = toDateKey(new Date());
  const days = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
  const blanks = new Date(d.getFullYear(), d.getMonth(), 1).getDay();
  const at = (n: number) => toDateKey(new Date(d.getFullYear(), d.getMonth(), n));
  /** The same day in another month, or that month's last one. */
  const month = (by: number) => {
    const last = new Date(d.getFullYear(), d.getMonth() + by + 1, 0).getDate();
    setDay(toDateKey(new Date(d.getFullYear(), d.getMonth() + by, Math.min(d.getDate(), last))));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    const by = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
    if (!by && e.key !== 'PageUp' && e.key !== 'PageDown') return;
    e.preventDefault();
    move.current = true;
    if (by) setDay(at(d.getDate() + by));
    else month(e.key === 'PageUp' ? -1 : 1);
  };
  return (
    <>
      <div className="cal-head">
        <button type="button" className="btn btn-icon" aria-label="Previous month" onClick={() => month(-1)}>
          <Icon name="back" size={22} />
        </button>
        <span aria-live="polite">{(monthFmt ??= new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' })).format(d)}</span>
        <button type="button" className="btn btn-icon" aria-label="Next month" onClick={() => month(1)}>
          <Icon name="next" size={22} />
        </button>
      </div>
      <div className="cal-week" aria-hidden>
        {['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((x, i) => (
          <span key={i}>{x}</span>
        ))}
      </div>
      <div className="pick-grid cal-days" ref={grid} onKeyDown={onKeyDown}>
        {Array.from({ length: days }, (_, i) => {
          const key = at(i + 1);
          return (
            <button
              key={key}
              type="button"
              style={i ? undefined : { gridColumnStart: blanks + 1 }}
              className={key === today ? 'is-today' : undefined}
              // (Not `disabled`: the arrow keys must be able to pass over it.)
              aria-disabled={!!min && key < min}
              aria-pressed={key === value}
              aria-label={(longFmt ??= new Intl.DateTimeFormat(undefined, { dateStyle: 'full' })).format(fromDateKey(key))}
              tabIndex={key === day ? 0 : -1}
              onClick={() => (!min || key >= min) && onPick(key)}
            >
              {i + 1}
            </button>
          );
        })}
      </div>
    </>
  );
}

/** A day, "YYYY-MM-DD" like the schedule stores it. */
export function DateField({
  id,
  labelledBy,
  value,
  empty,
  clearLabel,
  min,
  onChange,
}: {
  id: string;
  labelledBy: string;
  value: string | undefined;
  /** What an empty date says, e.g. "Never". */
  empty?: string;
  /** The button that empties it, e.g. "No end date". Without it, a date is required. */
  clearLabel?: string;
  min?: string;
  onChange: (key: string | undefined) => void;
}) {
  const touch = useTouch();
  const pop = usePopover();
  const today = toDateKey(new Date());

  if (touch) {
    return (
      <span className={`native-date${value ? '' : ' is-empty'}`}>
        <input
          id={id}
          className="input"
          type="date"
          value={value ?? ''}
          min={min}
          required={!clearLabel}
          onChange={(e) => (e.target.value || clearLabel) && onChange(e.target.value || undefined)}
        />
        {!value && <span aria-hidden>{empty}</span>}
      </span>
    );
  }
  const pick = (key: string | undefined) => {
    onChange(key);
    pop.close();
  };
  const year = value && value.slice(0, 4) !== today.slice(0, 4) ? `, ${value.slice(0, 4)}` : '';
  return (
    <div className="select" ref={pop.ref} onKeyDown={pop.onKeyDown}>
      <button
        id={id}
        type="button"
        data-opener
        className="input opener"
        aria-haspopup="dialog"
        aria-expanded={pop.open}
        aria-labelledby={`${labelledBy} ${id}`}
        onClick={() => pop.setOpen((o) => !o)}
      >
        <span className="opener-text">{!value ? empty : value === today ? 'Today' : `${formatDay(fromDateKey(value))}${year}`}</span>
        <Icon name="calendar" size={18} />
      </button>
      {pop.open && (
        <Popover label="Choose a day" width={340}>
          <Calendar value={value} start={min && min > today ? min : today} min={min} onPick={pick} />
          {clearLabel && (
            <button type="button" className="btn btn-sm btn-wide cal-clear" onClick={() => pick(undefined)}>
              {clearLabel}
            </button>
          )}
        </Popover>
      )}
    </div>
  );
}
