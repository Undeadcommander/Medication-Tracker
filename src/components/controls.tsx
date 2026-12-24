// Dosely's own form controls, used by the add/edit form, the schedule and the settings.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { animatesOut } from '../lib/leave';
import { Icon } from './Icon';
// Settings can load these controls before a medication pane has opened.
import '../styles/medication.css';

/** A row of choices with a highlight that slides to the chosen one. With `panels`, they're tabs. */
export function Segmented<T extends string>({
  label,
  items,
  value,
  onChange,
  panels,
}: {
  label: string;
  items: readonly { id: T; label: string }[];
  value: T;
  onChange: (id: T) => void;
  /** Id prefix of the tab panels: the panel for tab `x` has the id `${panels}-x`. */
  panels?: string;
}) {
  const refs = useRef<Partial<Record<T, HTMLButtonElement | null>>>({});
  const at = items.findIndex((i) => i.id === value);
  const onKeyDown = (e: KeyboardEvent) => {
    const n = items.length;
    const next =
      e.key === 'ArrowRight' ? (at + 1) % n : e.key === 'ArrowLeft' ? (at + n - 1) % n : e.key === 'Home' ? 0 : e.key === 'End' ? n - 1 : -1;
    if (next < 0) return;
    e.preventDefault();
    onChange(items[next].id);
    refs.current[items[next].id]?.focus();
  };
  return (
    <div className="seg" role={panels ? 'tablist' : 'radiogroup'} aria-label={label} onKeyDown={onKeyDown}>
      <span className="seg-thumb" aria-hidden style={{ width: `calc((100% - 8px) / ${items.length})`, transform: `translateX(${at * 100}%)` }} />
      {items.map((i) => {
        const on = i.id === value;
        return (
          <button
            key={i.id}
            ref={(el) => {
              refs.current[i.id] = el;
            }}
            type="button"
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(i.id)}
            {...(panels
              ? { role: 'tab', id: `${panels}-${i.id}-tab`, 'aria-selected': on, 'aria-controls': `${panels}-${i.id}` }
              : { role: 'radio', 'aria-checked': on })}
          >
            {i.label}
          </button>
        );
      })}
    </div>
  );
}

/** Choices with a line of explanation each, as solid cards. */
export function ChoiceCards<T extends string>({
  label,
  labelledBy,
  items,
  value,
  onChange,
}: {
  label?: string;
  labelledBy?: string;
  items: readonly { id: T; label: string; hint: string }[];
  value: T;
  onChange: (id: T) => void;
}) {
  const name = useId();
  return (
    <div className="choices" role="radiogroup" aria-label={label} aria-labelledby={labelledBy}>
      {items.map((i) => (
        <label key={i.id} className={`choice${i.id === value ? ' is-on' : ''}`}>
          <input type="radio" name={name} value={i.id} checked={i.id === value} onChange={() => onChange(i.id)} />
          <span className="choice-label">{i.label}</span>
          <span className="choice-hint">{i.hint}</span>
        </label>
      ))}
    </div>
  );
}

/** A number with - and + beside it; it can also be typed. */
export function Stepper({
  id,
  label,
  value,
  onChange,
  min,
  max = 9999,
  step = 1,
  optional = false,
}: {
  id?: string;
  label: string;
  value: number | undefined;
  onChange: (n: number | undefined) => void;
  min: number;
  max?: number;
  step?: number;
  /** May be left empty. */
  optional?: boolean;
}) {
  // What's being typed: "1." isn't a finished number yet.
  const [typing, setTyping] = useState<string | null>(null);
  const whole = Number.isInteger(step);
  const clamp = (n: number) => Math.min(max, Math.max(min, n));
  const move = (dir: 1 | -1) => {
    const n = value ?? 0;
    // To the next multiple of the step, so 0.25 goes to 0.5 and not 0.75.
    const next = dir > 0 ? Math.floor(n / step + 1e-9) * step + step : Math.ceil(n / step - 1e-9) * step - step;
    setTyping(null);
    onChange(clamp(next));
  };
  return (
    <div className="stepper" role="group" aria-label={label}>
      <button type="button" aria-label="Less" onClick={() => move(-1)} disabled={value !== undefined && value <= min}>
        <Icon name="minus" size={18} weight={2.4} />
      </button>
      <input
        id={id}
        aria-label={label}
        inputMode={whole ? 'numeric' : 'decimal'}
        autoComplete="off"
        value={typing ?? value ?? ''}
        onChange={(e) => {
          const text = e.target.value.replace(',', '.');
          if (!(whole ? /^\d*$/ : /^\d*\.?\d*$/).test(text)) return;
          setTyping(text);
          const n = Number(text);
          if (text === '') {
            if (optional) onChange(undefined);
          } else if (n >= min && n <= max) onChange(n);
        }}
        onKeyDown={(e) => {
          const n = Number(typing);
          if (e.key === 'Enter' && typing && n !== clamp(n)) {
            // Out of range: show what it becomes first, rather than saving something else than what's typed.
            e.preventDefault();
            onChange(Number.isFinite(n) ? clamp(n) : value);
            setTyping(null);
          }
          if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
          e.preventDefault();
          move(e.key === 'ArrowUp' ? 1 : -1);
        }}
        onBlur={() => {
          const n = Number(typing);
          if (typing && Number.isFinite(n)) onChange(clamp(n));
          setTyping(null);
        }}
      />
      <button type="button" aria-label="More" onClick={() => move(1)} disabled={value !== undefined && value >= max}>
        <Icon name="plus" size={18} weight={2.4} />
      </button>
    </div>
  );
}

/**
 * Open state for a panel attached to a control. A click outside or Escape closes it (Escape only
 * closes the panel, not the view around it).
 */
export function usePopover() {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const closeOutside = (e: Event) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', closeOutside);
    document.addEventListener('focusin', closeOutside);
    return () => {
      document.removeEventListener('mousedown', closeOutside);
      document.removeEventListener('focusin', closeOutside);
    };
  }, [open]);
  const close = () => {
    setOpen(false);
    ref.current?.querySelector<HTMLElement>('[data-opener]')?.focus();
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (!open || e.key !== 'Escape' || e.defaultPrevented) return;
    e.preventDefault();
    close();
  };
  return { open, setOpen, close, ref, onKeyDown };
}

/** The panel itself: kept inside the pane's edges and scrolled into view. */
export function Popover({ id, label, width, children }: { id?: string; label: string; width: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [shift, setShift] = useState(0);
  useLayoutEffect(() => animatesOut(ref.current), []);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const position = () => {
      const edge = el.closest('.med-form')?.getBoundingClientRect();
      const anchor = el.parentElement?.getBoundingClientRect();
      if (edge && anchor) setShift(Math.min(0, edge.right - anchor.left - el.offsetWidth));
    };
    position();
    window.addEventListener('resize', position);
    el.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
    return () => window.removeEventListener('resize', position);
  }, []);
  return (
    <div id={id} ref={ref} className="popover" role="dialog" aria-label={label} style={{ width, left: shift }}>
      {children}
    </div>
  );
}

/** A menu of choices (a <select> that looks like the rest and can show a picture per choice). */
export function Select({
  id,
  labelledBy,
  options,
  value,
  placeholder,
  icon,
  onChange,
}: {
  id?: string;
  labelledBy: string;
  options: readonly string[];
  value: string | undefined;
  placeholder: string;
  icon?: (option: string) => ReactNode;
  onChange: (option: string) => void;
}) {
  const uid = useId();
  const { open, setOpen, ref, onKeyDown: onPopKey } = usePopover();
  const [active, setActive] = useState(0);
  const typed = useRef({ text: '', at: 0 });
  const list = useRef<HTMLDivElement>(null);
  const listRef = useCallback((el: HTMLDivElement | null) => {
    list.current = el;
    const leave = animatesOut(el);
    return () => {
      list.current = null;
      leave?.();
    };
  }, []);
  useEffect(() => {
    if (open) list.current?.scrollIntoView?.({ block: 'nearest' });
  }, [open]);
  useEffect(() => {
    if (open) list.current?.children[active]?.scrollIntoView?.({ block: 'nearest' });
  }, [open, active]);

  const show = () => {
    setActive(Math.max(0, options.indexOf(value ?? '')));
    setOpen(true);
  };
  const pick = (i: number) => {
    onChange(options[i]);
    setOpen(false);
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === 'Tab') return setOpen(false);
    if (!open) {
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      return show();
    }
    const last = options.length - 1;
    if (e.key === 'ArrowDown') setActive((i) => Math.min(last, i + 1));
    else if (e.key === 'ArrowUp') setActive((i) => Math.max(0, i - 1));
    else if (e.key === 'Home') setActive(0);
    else if (e.key === 'End') setActive(last);
    else if (e.key === 'Enter' || e.key === ' ') pick(active);
    else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const t = typed.current;
      t.text = Date.now() - t.at > 700 ? e.key : t.text + e.key;
      t.at = Date.now();
      const hit = options.findIndex((o) => o.toLowerCase().startsWith(t.text.toLowerCase()));
      if (hit >= 0) setActive(hit);
    } else return;
    e.preventDefault();
  };

  return (
    <div className="select" ref={ref} onKeyDown={onPopKey}>
      <button
        id={id}
        type="button"
        data-opener
        className="input opener"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={`${uid}-list`}
        aria-labelledby={`${labelledBy} ${uid}-value`}
        aria-activedescendant={open ? `${uid}-${active}` : undefined}
        onClick={() => (open ? setOpen(false) : show())}
        onKeyDown={onKeyDown}
      >
        <span className="opener-text">
          {value && icon?.(value)}
          <span id={`${uid}-value`} className={value ? undefined : 'muted'}>
            {value || placeholder}
          </span>
        </span>
        <Icon name="down" size={18} />
      </button>
      {open && (
        <div ref={listRef} id={`${uid}-list`} className="select-list" role="listbox" aria-labelledby={labelledBy}>
          {options.map((o, i) => (
            <div
              key={o}
              id={`${uid}-${i}`}
              role="option"
              aria-selected={o === value}
              className={`select-option${i === active ? ' is-active' : ''}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseMove={() => i !== active && setActive(i)}
              onClick={() => pick(i)}
            >
              {icon?.(o)}
              <span>{o}</span>
              {o === value && <Icon name="check" size={18} weight={2.6} />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
