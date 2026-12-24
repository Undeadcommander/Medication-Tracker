import { fromDateKey, nextOccurrence, occurrencesBetween, occurrencesOn } from '../../shared/schedule';
import type { DoseLog, DoseStatus, Medication } from '../../shared/types';
import { logsByMed } from './supply';

export interface Dose {
  med: Medication;
  at: Date;
  /** ISO key matching DoseLog.scheduledFor. */
  key: string;
  /** `untracked`: from before the medication was added, and never logged. It counts as nothing. */
  status: DoseStatus | 'due' | 'upcoming' | 'missed' | 'untracked';
}

/** A dose is "missed" once it is this far past due without a log. */
const MISSED_AFTER_MS = 4 * 3_600_000;
/** It shows as "due" from this long before its time. */
const DUE_WINDOW_MS = 30 * 60_000;

// Indexes are per medication and built once per array of its logs. Arrays of medications whose
// logs didn't change are reused (see logsByMed), so a tap re-indexes one medication, not all.
const indexCache = new WeakMap<DoseLog[], Map<string, DoseLog>>();
const NO_LOGS: DoseLog[] = [];

/** One medication's logs by scheduled time. */
function medIndex(medLogs: DoseLog[]): Map<string, DoseLog> {
  const cached = indexCache.get(medLogs);
  if (cached) return cached;
  const m = new Map<string, DoseLog>();
  for (const l of medLogs) m.set(l.scheduledFor, l);
  indexCache.set(medLogs, m);
  return m;
}

/** `med`'s logs by scheduled time; `logs` may be everyone's or just this medication's. */
function indexFor(med: Medication, logs: DoseLog[]): Map<string, DoseLog> {
  return medIndex(logsByMed(logs).get(med.id) ?? NO_LOGS);
}

function classify(med: Medication, at: Date, log: DoseLog | undefined, now: Date): Dose['status'] {
  if (log) return log.status;
  const diff = now.getTime() - at.getTime();
  // (One from just before it was added is still due for a while, so it can be taken.)
  if (diff > MISSED_AFTER_MS) return at.getTime() < Date.parse(med.createdAt) ? 'untracked' : 'missed';
  if (diff >= -DUE_WINDOW_MS) return 'due';
  return 'upcoming';
}

let byName: Intl.Collator | null = null;
const nameCollator = () => (byName ??= new Intl.Collator(undefined, { sensitivity: 'base' }));

/** The doses of a day, without those from before their medication was added (unless logged). */
export function dosesForDay(meds: Medication[], logs: DoseLog[], day: Date, now = new Date()): Dose[] {
  const out: Dose[] = [];
  for (const med of meds) {
    const idx = indexFor(med, logs);
    for (const at of occurrencesOn(med.schedule, day)) {
      const key = at.toISOString();
      const status = classify(med, at, idx.get(key), now);
      if (status !== 'untracked') out.push({ med, at, key, status });
    }
  }
  return out.length > 1
    ? out.sort((a, b) => a.at.getTime() - b.at.getTime() || nameCollator().compare(a.med.name, b.med.name))
    : out;
}

/**
 * Just after midnight: yesterday's doses that can still be taken (due, not yet missed), so they don't
 * disappear with the day. One logged since midnight stays among them for as long, to be undone.
 */
export function lateDoses(meds: Medication[], logs: DoseLog[], now = new Date()): Dose[] {
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  if (now.getTime() - midnight.getTime() > MISSED_AFTER_MS) return [];
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  return dosesForDay(meds, logs, yesterday, now).filter((d) => {
    if (d.at >= midnight || now.getTime() - d.at.getTime() > MISSED_AFTER_MS) return false;
    const log = indexFor(d.med, logs).get(d.key);
    return !log || Date.parse(log.loggedAt) >= midnight.getTime();
  });
}

export function dosesInRange(med: Medication, logs: DoseLog[], from: Date, to: Date, now = new Date()): Dose[] {
  const idx = indexFor(med, logs);
  return occurrencesBetween(med.schedule, from, to).map((at) => {
    const key = at.toISOString();
    return { med, at, key, status: classify(med, at, idx.get(key), now) };
  });
}

/** The next dose still needing action: an unlogged due dose (last night's too, see lateDoses), else the next upcoming one. */
export function nextDoseFor(med: Medication, logs: DoseLog[], now = new Date(), todayDoses?: Dose[]): Dose | null {
  const today = todayDoses ?? dosesForDay([med], logs, now, now);
  const pending = [...lateDoses([med], logs, now), ...today].find((d) => d.status === 'due');
  if (pending) return pending;
  // Skip future doses that were already taken or skipped early.
  const idx = indexFor(med, logs);
  let after = now;
  for (let i = 0; i < 64; i++) {
    const next = nextOccurrence(med.schedule, after);
    if (!next) return null;
    const key = next.toISOString();
    if (!idx.has(key)) return { med, at: next, key, status: classify(med, next, undefined, now) };
    after = next;
  }
  return null;
}

/**
 * When an edit of `med`'s schedule made at `now` should take over (see applyScheduleEdit). Today's
 * doses already logged stay with the old rule, even ones logged ahead of time; a dose that's due but
 * not logged and not yet missed goes to the new rule, so moving a late dose (or fixing a wrong time
 * just saved) moves today's dose too instead of leaving it behind.
 */
export function scheduleEditTime(med: Medication, logs: DoseLog[], now = new Date(), restartToday = false): Date {
  const today = dosesForDay([med], logs, now, now);
  // Restarting today: every dose today not yet logged follows the new schedule, even if its time has
  // passed (a dose the old schedule didn't have today, now due, is one the user means to take).
  let t = restartToday ? new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() : now.getTime();
  for (const d of today) if (d.status === 'due' && d.at.getTime() < t) t = d.at.getTime();
  for (const d of today) {
    if ((d.status === 'taken' || d.status === 'skipped') && d.at.getTime() >= t) t = d.at.getTime() + 1;
  }
  return new Date(t);
}

export interface Adherence {
  taken: number;
  total: number;
  pct: number | null;
}

/** Adherence over the last `days` days (only doses whose time has passed since the medication was added). */
export function adherence(med: Medication, logs: DoseLog[], days = 30, now = new Date()): Adherence {
  const from = new Date(now);
  from.setDate(from.getDate() - days);
  const past = dosesInRange(med, logs, from, now, now).filter((d) => d.status === 'taken' || d.status === 'skipped' || d.status === 'missed');
  const taken = past.filter((d) => d.status === 'taken').length;
  return { taken, total: past.length, pct: past.length ? Math.round((taken / past.length) * 100) : null };
}

let rtf: Intl.RelativeTimeFormat | null = null;
let timeFmt: Intl.DateTimeFormat | null = null;
let dayFmt: Intl.DateTimeFormat | null = null;

export function formatClock(d: Date): string {
  return (timeFmt ??= new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })).format(d);
}

export function formatDay(d: Date): string {
  return (dayFmt ??= new Intl.DateTimeFormat(undefined, { weekday: 'short', month: 'short', day: 'numeric' })).format(d);
}

/** "in 2 hours", "tomorrow at 9:00 AM", "Mon, Mar 3 at 9:00 AM". */
export function formatWhen(d: Date, now = new Date()): string {
  const diffMin = Math.round((d.getTime() - now.getTime()) / 60_000);
  if (Math.abs(diffMin) < 1) return 'now';
  if (Math.abs(diffMin) < 60) return (rtf ??= new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' })).format(diffMin, 'minute');
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) return `today at ${formatClock(d)}`;
  const tomorrow = new Date(now);
  tomorrow.setDate(now.getDate() + 1);
  if (d.toDateString() === tomorrow.toDateString()) return `tomorrow at ${formatClock(d)}`;
  return `${formatDay(d)} at ${formatClock(d)}`;
}

/** A dose time against now, in words: "now", "10 minutes ago", "in 20 minutes", "2 hours ago". */
export function formatAgo(d: Date, now = new Date()): string {
  const min = Math.round((d.getTime() - now.getTime()) / 60_000);
  if (!min) return 'now';
  rtf ??= new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });
  return Math.abs(min) < 60 ? rtf.format(min, 'minute') : rtf.format(Math.round(min / 60), 'hour');
}

/** `d`'s day for a label: "Today", "Tomorrow" or "Mon, Mar 3". */
export function formatDayName(d: Date, now = new Date()): string {
  if (d.toDateString() === now.toDateString()) return 'Today';
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return d.toDateString() === tomorrow.toDateString() ? 'Tomorrow' : formatDay(d);
}

const DAY_MS = 86_400_000;
/** How far ahead doses are counted one by one to see when the supply runs out. */
const SUPPLY_LOOKAHEAD_DAYS = 28;

/**
 * Days until `onHand` units run out: up to the first dose they don't cover. Null when that's unknown
 * (not counted, no doses left to take) or won't happen, because they cover the rest of the course.
 */
export function supplyDaysLeft(med: Medication, onHand: number | undefined, now = new Date()): number | null {
  if (typeof onHand !== 'number' || !Number.isFinite(onHand)) return null;
  const perDose = med.quantityPerDose ?? 1;
  const end = new Date(now);
  end.setDate(end.getDate() + SUPPLY_LOOKAHEAD_DAYS);
  const doses = occurrencesBetween(med.schedule, now, end);
  if (!Number.isFinite(perDose) || perDose <= 0 || !doses.length) return null;
  if (onHand <= 0) return 0;
  // (A hair over, so 0.3 left at 0.1 a dose counts as three doses.)
  const covered = Math.floor(onHand / perDose + 1e-9);
  const daysTo = (d: Date) => Math.floor((d.getTime() - now.getTime()) / DAY_MS);
  if (covered < doses.length) return daysTo(doses[covered]);
  // Enough for four weeks: go on at the same rate, unless the course ends first.
  const days = Math.floor(covered / (doses.length / SUPPLY_LOOKAHEAD_DAYS));
  if (!med.schedule.endDate) return days;
  // A course with an end: count what's left of it (its last day included), as far as the supply could go.
  const last = fromDateKey(med.schedule.endDate);
  const until = Math.min(new Date(last.getFullYear(), last.getMonth(), last.getDate() + 1).getTime(), now.getTime() + (days + 7) * DAY_MS);
  const rest = occurrencesBetween(med.schedule, now, new Date(until));
  if (covered < rest.length) return daysTo(rest[covered]);
  return until < now.getTime() + (days + 7) * DAY_MS ? null : days;
}
