// Schedule engine. Everything runs in the device's local time zone.
import type { FrequencyPreset, PastScheduleRule, Schedule, ScheduleRule } from './types';

export const DEFAULT_TIMES: Record<FrequencyPreset, string[]> = {
  daily: ['09:00'],
  twice_daily: ['09:00', '21:00'],
  every_other_day: ['09:00'],
  custom: ['09:00'],
};

export const PRESET_LABELS: Record<FrequencyPreset, string> = {
  daily: 'Every day',
  twice_daily: 'Twice a day',
  every_other_day: 'Every other day',
  custom: 'Custom',
};

export const WEEKDAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const DAY_MS = 86_400_000;

/** Local "YYYY-MM-DD" for a date. */
export function toDateKey(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

/** Parse local "YYYY-MM-DD" to a Date at local midnight. */
export function fromDateKey(key: string): Date {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/** Whole calendar days between two local dates (DST-safe). */
export function daysBetween(a: Date, b: Date): number {
  const ua = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate());
  const ub = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate());
  return Math.round((ub - ua) / DAY_MS);
}

export function normalizeTimes(times: string[]): string[] {
  const valid = times.filter((t) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t));
  return [...new Set(valid)].sort();
}

/** Times actually used for dosing (defaults unless the user picked specific ones). */
export function effectiveTimes(s: ScheduleRule): string[] {
  const times = s.useSpecificTimes ? normalizeTimes(s.times) : DEFAULT_TIMES[s.preset];
  return times.length ? times : DEFAULT_TIMES[s.preset];
}

export function makeSchedule(preset: FrequencyPreset, startDate = toDateKey(new Date())): Schedule {
  return {
    preset,
    useSpecificTimes: false,
    times: [...DEFAULT_TIMES[preset]],
    interval: preset === 'custom' ? 1 : undefined,
    unit: preset === 'custom' ? 'week' : undefined,
    weekdays: preset === 'custom' ? [1, 2, 3, 4, 5] : undefined,
    startDate,
  };
}

/** Non-negative remainder, so days before a rhythm's anchor keep the same cadence. */
const mod = (n: number, m: number) => ((n % m) + m) % m;

// The engine walks days as numbers (days since 1970-01-01 on the local calendar) rather than as
// local Dates: reading or stepping a local Date converts through the time zone each time, and a
// year of days adds up. Only the dose instants themselves are made in local time.

/** Day number of a local calendar date. */
const dayNumber = (d: Date) => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / DAY_MS;

function keyDayNumber(key: string): number {
  const [y, m, d] = key.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / DAY_MS;
}

/** Weekday (0 = Sunday) of a day number: 1970-01-01 was a Thursday. */
const weekdayOf = (n: number) => mod(n + 4, 7);

/** A rule with its dates and times worked out once, not once per day. */
interface PreparedRule {
  preset: FrequencyPreset;
  interval: number;
  unit: 'day' | 'week';
  /** Bit d set: falls on weekday d (custom weekly rules). */
  weekdays: number;
  /** Dose times as [hours, minutes], ascending. */
  times: [number, number][];
  anchor: number;
  /** The Sunday starting the week that contains `anchor`. */
  anchorWeek: number;
}

/** A schedule ready to walk, and the doses of each day it has been asked about. */
interface Prepared {
  start: number;
  end: number;
  current: PreparedRule;
  /**
   * Earlier rules, oldest first, with the instant each stopped applying. Prepared on first use:
   * looking ahead (the next dose, reminders) never needs them.
   */
  past: () => { rule: PreparedRule; until: number; untilDay: number }[];
  /** When the last earlier rule stopped applying (-Infinity if none): from then on only `current` applies. */
  lastUntil: number;
  /** The local day containing `lastUntil`: later days only use `current`. */
  lastUntilDay: number;
  /** Dose instants (epoch ms) by day number. */
  days: Map<number, number[]>;
}

function prepareRule(rule: ScheduleRule, startDate: string): PreparedRule {
  const anchor = keyDayNumber(rule.rhythmStart ?? startDate);
  const days = rule.weekdays?.length ? rule.weekdays : [weekdayOf(anchor)];
  return {
    preset: rule.preset,
    interval: Math.max(1, Math.floor(rule.interval ?? 1)),
    unit: rule.unit ?? 'day',
    weekdays: days.reduce((bits, d) => bits | (1 << d), 0),
    times: effectiveTimes(rule).map((t) => t.split(':').map(Number) as [number, number]),
    anchor,
    anchorWeek: anchor - weekdayOf(anchor),
  };
}

// Schedules are never changed in place (an edit makes a new one), so what's worked out for one
// stays true: the 30-second refresh, the reminders and the detail view ask about the same days.
let preparedCache = new WeakMap<Schedule, Prepared>();
/** Days remembered per schedule before starting over (about two years of lookups). */
const MAX_DAYS_KEPT = 800;

// Dose instants depend on the device's time zone: if it changes while the app is open (travel),
// everything remembered is dropped. Checked at most once a minute, by the offsets it gives.
let zoneSignature = '';
let zoneCheckedAt = -Infinity;
function checkZone(): void {
  const now = Date.now();
  if (now - zoneCheckedAt < 60_000 && now >= zoneCheckedAt) return;
  zoneCheckedAt = now;
  const y = new Date(now).getFullYear();
  const sig = `${new Date(y, 0, 1).getTimezoneOffset()}|${new Date(y, 6, 1).getTimezoneOffset()}|${new Date(now).getTimezoneOffset()}`;
  if (sig !== zoneSignature) {
    if (zoneSignature) preparedCache = new WeakMap();
    zoneSignature = sig;
  }
}

function prepare(s: Schedule): Prepared {
  checkZone();
  let p = preparedCache.get(s);
  if (p) return p;
  const raw = s.past ?? [];
  let past: ReturnType<Prepared['past']> | undefined;
  const lastUntil = raw.length ? Date.parse(raw[raw.length - 1].until) : -Infinity;
  p = {
    start: keyDayNumber(s.startDate),
    end: s.endDate ? keyDayNumber(s.endDate) : Infinity,
    current: prepareRule(s, s.startDate),
    past: () =>
      (past ??= raw.map((r) => {
        const until = Date.parse(r.until);
        return { rule: prepareRule(r, s.startDate), until, untilDay: dayNumber(new Date(until)) };
      })),
    lastUntil,
    lastUntilDay: raw.length ? dayNumber(new Date(lastUntil)) : -Infinity,
    days: new Map(),
  };
  preparedCache.set(s, p);
  return p;
}

/** Does `rule` fall on day `n`, within the schedule's start and end dates? */
function ruleDueOn(rule: PreparedRule, p: Prepared, n: number): boolean {
  if (n < p.start || n > p.end) return false;
  switch (rule.preset) {
    case 'daily':
    case 'twice_daily':
      return true;
    case 'every_other_day':
      return mod(n - rule.anchor, 2) === 0;
    case 'custom': {
      if (rule.unit === 'day') return mod(n - rule.anchor, rule.interval) === 0;
      if (!(rule.weekdays & (1 << weekdayOf(n)))) return false;
      // Week index counted from the Sunday-starting week that contains the anchor.
      return mod(Math.floor((n - rule.anchorWeek) / 7), rule.interval) === 0;
    }
  }
}

/** Local midnight starting day `n`, as epoch ms. */
function dayStartMs(n: number): number {
  const u = new Date(n * DAY_MS);
  return new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate()).getTime();
}

/** `rule`'s dose instants on day `n`, ascending and unique (none if it doesn't fall on it). */
function ruleDoses(rule: PreparedRule, p: Prepared, n: number): number[] {
  if (!ruleDueOn(rule, p, n)) return [];
  const u = new Date(n * DAY_MS);
  const y = u.getUTCFullYear();
  const mo = u.getUTCMonth();
  const d = u.getUTCDate();
  const out = rule.times.map(([h, mi]) => new Date(y, mo, d, h, mi).getTime());
  // On a DST spring-forward day a skipped time (e.g. 02:30) rolls forward (to 03:30), which can
  // put it after a later time (03:00) or onto one (03:30): re-sort and never emit an instant twice.
  for (let i = 1; i < out.length; i++) {
    if (out[i] <= out[i - 1]) {
      out.sort((a, b) => a - b);
      return out.filter((o, j) => j === 0 || o !== out[j - 1]);
    }
  }
  return out;
}

/**
 * A day's doses when the rule changes at instant `t` during it. Doses before `t` (`before`'s,
 * already past when the change was made) stay, and count toward the new rule's doses that day:
 * changing a 9:00 dose to 8:00 after taking it doesn't add a second dose. The remaining slots go
 * to the new rule's doses still to come (its latest ones). A new-rule dose earlier than `t` only
 * fills a slot left by an old dose that hadn't come yet and now has no later dose to take its place
 * (9:00 moved to 8:00 at 8:30 leaves today's dose to log); adding a morning dose to an evening one
 * mid-morning doesn't create a dose that was already missed.
 */
function switchAt(before: number[], after: number[], t: number): number[] {
  const kept = before.filter((o) => o < t);
  const pendingOld = before.length - kept.length;
  const later = after.filter((o) => o >= t);
  const earlier = after.filter((o) => o < t);
  let slots = after.length - kept.length;
  const fromLater = slots > 0 ? later.slice(Math.max(0, later.length - slots)) : [];
  slots -= fromLater.length;
  const replaced = Math.min(slots, pendingOld - fromLater.length);
  const fromEarlier = replaced > 0 ? earlier.slice(earlier.length - replaced) : [];
  const out = [...kept, ...fromEarlier, ...fromLater].sort((x, y) => x - y);
  return out.filter((o, i) => i === 0 || o !== out[i - 1]);
}

/** Day `n`'s dose instants, ascending, each from the rule in force when it falls. */
function dayDoses(p: Prepared, n: number): number[] {
  const known = p.days.get(n);
  if (known) return known;
  let doses: number[];
  if (n > p.lastUntilDay) {
    doses = ruleDoses(p.current, p, n);
  } else {
    const past = p.past();
    // The rule in force when the day starts, then each change made during the day. Only a day a
    // change was made on needs its exact start; on others a rule ending on a later day is in force.
    const changedToday = past.some((r) => r.untilDay === n);
    const dayStart = changedToday ? dayStartMs(n) : 0;
    let i = changedToday ? past.findIndex((r) => r.until > dayStart) : past.findIndex((r) => r.untilDay > n);
    if (i < 0) {
      doses = ruleDoses(p.current, p, n);
    } else {
      doses = ruleDoses(past[i].rule, p, n);
      const dayEnd = changedToday ? dayStartMs(n + 1) : -Infinity;
      for (; i < past.length && past[i].until < dayEnd; i++) {
        doses = switchAt(doses, ruleDoses(past[i + 1]?.rule ?? p.current, p, n), past[i].until);
      }
    }
  }
  if (p.days.size >= MAX_DAYS_KEPT) p.days.clear();
  p.days.set(n, doses);
  return doses;
}

/** Does this schedule have doses on the given local day? */
export function isDueOn(s: Schedule, day: Date): boolean {
  return dayDoses(prepare(s), dayNumber(day)).length > 0;
}

/** All dose occurrences with from <= t < to, ascending. */
export function occurrencesBetween(s: Schedule, from: Date, to: Date): Date[] {
  const out: Date[] = [];
  const p = prepare(s);
  const fromMs = from.getTime();
  const toMs = to.getTime();
  if (!(fromMs < toMs)) return out;
  const first = dayNumber(from);
  // Through the day containing `to` (its doses at or after `to` are left out below); at most
  // about ten years, guarding against runaway loops on huge ranges.
  const last = Math.min(dayNumber(to), first + 3699);
  for (let n = first; n <= last; n++) {
    for (const ms of dayDoses(p, n)) if (ms >= fromMs && ms < toMs) out.push(new Date(ms));
  }
  return out;
}

/** Occurrences on a single local day. */
export function occurrencesOn(s: Schedule, day: Date): Date[] {
  return dayDoses(prepare(s), dayNumber(day)).map((ms) => new Date(ms));
}

/** Next occurrence strictly after `after`, searching up to ~1 year ahead. */
export function nextOccurrence(s: Schedule, after: Date = new Date()): Date | null {
  const from = new Date(after.getTime() + 1);
  const p = prepare(s);
  const first = dayNumber(from);
  if (first > p.end) return null; // already ended
  // Walk day by day and stop at the first hit, instead of building a year of occurrences
  // (this runs for every medication tile on every 30s tick, up to 64 times per tile).
  const fromMs = from.getTime();
  for (let n = first; n <= first + 370; n++) {
    for (const ms of dayDoses(p, n)) if (ms >= fromMs) return new Date(ms);
  }
  return null;
}

export function formatTime12(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number);
  const suffix = h >= 12 ? 'PM' : 'AM';
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${h12}:${String(m).padStart(2, '0')} ${suffix}`;
}

/** Human-readable description, e.g. "Every 2 weeks on Mon, Wed at 9:00 AM". */
export function describeSchedule(s: Schedule): string {
  const times = effectiveTimes(s).map(formatTime12).join(', ');
  let base: string;
  switch (s.preset) {
    case 'daily':
      base = 'Every day';
      break;
    case 'twice_daily':
      base = 'Twice a day';
      break;
    case 'every_other_day':
      base = 'Every other day';
      break;
    case 'custom': {
      const n = Math.max(1, Math.floor(s.interval ?? 1));
      if ((s.unit ?? 'day') === 'day') {
        base = n === 1 ? 'Every day' : `Every ${n} days`;
      } else {
        const days = (s.weekdays?.length ? [...s.weekdays].sort() : [fromDateKey(s.rhythmStart ?? s.startDate).getDay()])
          .map((d) => WEEKDAY_SHORT[d])
          .join(', ');
        const every = n === 1 ? 'Every week' : `Every ${n} weeks`;
        base = days.split(', ').length === 7 && n === 1 ? 'Every day' : `${every} on ${days}`;
      }
      break;
    }
  }
  return `${base} at ${times}`;
}

// ---------------------------------------------------------------------------------------------
// Editing a schedule without rewriting its history
// ---------------------------------------------------------------------------------------------

/** Do two rules fall on days the same way (the anchor of their cadence aside)? */
function sameRhythm(a: ScheduleRule, b: ScheduleRule): boolean {
  if (a.preset !== b.preset) return false;
  if (a.preset !== 'custom') return true;
  return Math.max(1, Math.floor(a.interval ?? 1)) === Math.max(1, Math.floor(b.interval ?? 1)) && (a.unit ?? 'day') === (b.unit ?? 'day');
}

const sameList = <T>(a: T[], b: T[]) => a.length === b.length && a.every((x, i) => x === b[i]);

/** Do two rules give the same doses (same rhythm, weekdays and times)? */
function sameRule(a: ScheduleRule, b: ScheduleRule): boolean {
  if (!sameRhythm(a, b) || !sameList(effectiveTimes(a), effectiveTimes(b))) return false;
  if (a.preset !== 'custom' || (a.unit ?? 'day') !== 'week') return true;
  const days = (r: ScheduleRule) => [...new Set(r.weekdays ?? [])].sort();
  return sameList(days(a), days(b));
}

function ruleOf(s: ScheduleRule): ScheduleRule {
  const rule: ScheduleRule = { preset: s.preset, useSpecificTimes: s.useSpecificTimes, times: [...s.times] };
  if (s.interval !== undefined) rule.interval = s.interval;
  if (s.unit !== undefined) rule.unit = s.unit;
  if (s.weekdays !== undefined) rule.weekdays = [...s.weekdays];
  if (s.rhythmStart !== undefined) rule.rhythmStart = s.rhythmStart;
  return rule;
}

/** `fields`' rule and dates with the given cadence anchor and history, keys in stored order. */
function buildSchedule(fields: Schedule, rhythmStart: string | undefined, past: PastScheduleRule[]): Schedule {
  const out = { preset: fields.preset, useSpecificTimes: fields.useSpecificTimes, times: fields.times, startDate: fields.startDate } as Schedule;
  if (fields.interval !== undefined) out.interval = fields.interval;
  if (fields.unit !== undefined) out.unit = fields.unit;
  if (fields.weekdays !== undefined) out.weekdays = fields.weekdays;
  if (rhythmStart !== undefined) out.rhythmStart = rhythmStart;
  if (fields.endDate !== undefined) out.endDate = fields.endDate;
  if (past.length) out.past = past;
  return out;
}

/** JSON with object keys sorted, to compare schedules whatever order their keys were written in. */
function canonical(x: unknown): string {
  return JSON.stringify(x, (_k, v: unknown) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)))
      : v,
  );
}

/** Sunday on or before a local day. */
function weekSunday(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - d.getDay());
}

/** Do anchors `a` and `b` (local "YYYY-MM-DD") put `rule`'s doses on the same days? */
function samePhase(rule: ScheduleRule, a: string, b: string): boolean {
  const da = fromDateKey(a);
  const db = fromDateKey(b);
  const n = Math.max(1, Math.floor(rule.interval ?? 1));
  switch (rule.preset) {
    case 'daily':
    case 'twice_daily':
      return true;
    case 'every_other_day':
      return mod(daysBetween(da, db), 2) === 0;
    case 'custom':
      if ((rule.unit ?? 'day') === 'day') return mod(daysBetween(da, db), n) === 0;
      // Weekly rules keep their weekdays: only which weeks are on can move.
      return mod(Math.round(daysBetween(weekSunday(da), weekSunday(db)) / 7), n) === 0;
  }
}

/**
 * The schedule after the user edits `prev` into `next`, with the new rule taking over at `at`
 * (normally now; see scheduleEditTime in src/lib/doses.ts for when it's a little earlier or later).
 * The old rule is kept in `past` for doses before `at`, so logged doses still line up with their
 * scheduled times, adherence doesn't change, and the start date can stay where it was. A new
 * every-N-day/week rhythm counts from the day of the change, or from the start date if the user
 * moved it. An edit that never took effect (it's replaced from before it was made, e.g. a wrong
 * time fixed right away) is dropped rather than kept as history.
 *
 * `restartOn` (local "YYYY-MM-DD", normally the day of `at`) restarts the cadence that day, as when
 * a prescription changes: every other day from then on, even if the rule itself is unchanged.
 */
export function applyScheduleEdit(prev: Schedule, next: Schedule, at = new Date(), restartOn?: string): Schedule {
  const startMoved = next.startDate !== prev.startDate;
  const prevPast = prev.past ?? [];
  // A restart that leaves every dose on the same days changes nothing.
  const restarts = (rule: ScheduleRule) =>
    restartOn !== undefined && !startMoved && !samePhase(rule, rule.rhythmStart ?? prev.startDate, restartOn);

  if (sameRule(prev, next) && !startMoved && !restarts(prev)) {
    // Only how the same doses are stored, or the end date, changed.
    const out = buildSchedule(next, prev.rhythmStart, prevPast);
    return canonical(out) === canonical(prev) ? prev : out;
  }

  // The rule this edit replaces: rules in force only from `at` on never took effect, so drop them.
  const past = [...prevPast];
  let base = ruleOf(prev);
  while (past.length && Date.parse(past[past.length - 1].until) >= at.getTime()) {
    const { until: _until, ...rule } = past.pop()!;
    base = rule;
  }
  if (sameRule(base, next) && !startMoved && !restarts(base)) return buildSchedule(next, base.rhythmStart, past);

  // No dose of the old rule came due before `at`: there's no history to keep, so just replace it.
  if (!past.length) {
    const old = buildSchedule({ ...prev, ...base }, base.rhythmStart, []);
    const first = nextOccurrence(old, new Date(fromDateKey(old.startDate).getTime() - 1));
    const started = first ? first.getTime() < at.getTime() : old.startDate < toDateKey(at);
    if (!started) {
      // Nothing has happened yet: a restart after the start date still counts from the day chosen.
      const anchor = restartOn !== undefined && !startMoved && restartOn > next.startDate ? restartOn : undefined;
      return buildSchedule(next, anchor, []);
    }
  }
  past.push({ ...base, rhythmStart: base.rhythmStart ?? prev.startDate, until: at.toISOString() });
  // A moved start date anchors the cadence; a restart counts from the day chosen; otherwise a new
  // rhythm counts from the day of the change and an unchanged one keeps its days.
  const rhythmStart = startMoved
    ? undefined
    : restartOn !== undefined
      ? restartOn
      : sameRhythm(base, next)
        ? base.rhythmStart
        : toDateKey(at);
  return buildSchedule(next, rhythmStart, past);
}
