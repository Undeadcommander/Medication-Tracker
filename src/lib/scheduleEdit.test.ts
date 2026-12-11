// Editing a medication's schedule must not rewrite its history: logged doses keep matching their
// scheduled times, and adherence stays what it was.
import { describe, expect, it } from 'vitest';
import { applyScheduleEdit, makeSchedule, occurrencesBetween } from '../../shared/schedule';
import type { DoseLog, Medication, Schedule } from '../../shared/types';
import { adherence, dosesForDay, dosesInRange, scheduleEditTime } from './doses';
import { validateAppData } from './vault';

const d = (y: number, m: number, day: number, h = 0, min = 0) => new Date(y, m - 1, day, h, min);

const timed = (times: string[]): Schedule => ({ ...makeSchedule('daily', '2026-01-01'), useSpecificTimes: true, times });

const med = (schedule: Schedule): Medication => ({
  id: 'm1',
  name: 'Lisinopril',
  dosage: '10 mg',
  color: '#0f766e',
  schedule,
  notificationsEnabled: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

/** Every dose of `s` in [from, to) logged as taken. */
const takeAll = (s: Schedule, from: Date, to: Date): DoseLog[] =>
  occurrencesBetween(s, from, to).map((at, i) => ({
    id: `l${i}`,
    medId: 'm1',
    scheduledFor: at.toISOString(),
    status: 'taken',
    loggedAt: at.toISOString(),
  }));

describe('editing a schedule', () => {
  const editAt = d(2026, 2, 10, 12);
  const before = timed(['09:00']);
  const logs = takeAll(before, d(2026, 1, 1), editAt);
  const after = applyScheduleEdit(before, timed(['20:00']), editAt);

  it('keeps 30-day adherence and the logged history', () => {
    const now = d(2026, 2, 10, 13);
    expect(adherence(med(before), logs, 30, now)).toEqual({ taken: 30, total: 30, pct: 100 });
    expect(adherence(med(after), logs, 30, now)).toEqual({ taken: 30, total: 30, pct: 100 });
    const history = dosesInRange(med(after), logs, d(2026, 1, 27), now, now);
    expect(history.every((x) => x.status === 'taken')).toBe(true);
    expect(after.startDate).toBe('2026-01-01');
  });

  it('puts upcoming doses at the new time, without a second dose on the day already taken', () => {
    const now = d(2026, 2, 10, 13);
    const upcoming = dosesInRange(med(after), logs, d(2026, 2, 10), d(2026, 2, 13), now);
    expect(upcoming.map((x) => [x.at.getDate(), x.at.getHours(), x.status])).toEqual([
      [10, 9, 'taken'],
      [11, 20, 'upcoming'],
      [12, 20, 'upcoming'],
    ]);
  });

  it('keeps the earlier rules through export, import and sync validation', () => {
    const clean = validateAppData(JSON.parse(JSON.stringify({ version: 1, medications: [med(after)], doseLogs: logs })));
    expect(clean.medications[0].schedule).toEqual(after);
    expect(() =>
      validateAppData({ version: 1, medications: [med({ ...after, past: [{ ...after.past![0], until: 'soon' }] })], doseLogs: [] }),
    ).toThrow();
  });
});

describe('when an edit takes over (scheduleEditTime)', () => {
  const day = (s: Schedule, logs: DoseLog[], now: Date) =>
    dosesForDay([med(s)], logs, now, now).map((x) => `${x.at.getHours()}:${String(x.at.getMinutes()).padStart(2, '0')} ${x.status}`);
  const taken = (at: Date): DoseLog => ({ id: 'x', medId: 'm1', scheduledFor: at.toISOString(), status: 'taken', loggedAt: at.toISOString() });
  const edit = (prev: Schedule, next: Schedule, logs: DoseLog[], now: Date) =>
    applyScheduleEdit(prev, next, scheduleEditTime(med(prev), logs, now));

  it('keeps a dose logged ahead of time when the time is changed before it', () => {
    const logs = [taken(d(2026, 2, 10, 9))];
    const now = d(2026, 2, 10, 8, 45);
    const s = edit(timed(['09:00']), timed(['08:30']), logs, now);
    expect(day(s, logs, now)).toEqual(['9:00 taken']);
    expect(day(s, logs, d(2026, 2, 11, 7))[0]).toBe('8:30 upcoming');
  });

  it("moves a late dose that hasn't been logged yet", () => {
    const now = d(2026, 2, 10, 8, 31);
    const s = edit(timed(['08:00']), timed(['10:00']), [], now);
    expect(day(s, [], now)).toEqual(['10:00 upcoming']);
  });

  it('keeps a dose that was already missed', () => {
    const now = d(2026, 2, 10, 14);
    const s = edit(timed(['08:00']), timed(['20:00']), [], now);
    expect(day(s, [], now)).toEqual(['8:00 missed']);
  });

  it('fixing a wrong time right after saving it moves today to the right time', () => {
    const typo = edit(timed(['09:00']), timed(['08:00']), [], d(2026, 2, 10, 8, 30));
    const fixed = edit(typo, timed(['10:00']), [], d(2026, 2, 10, 8, 31));
    expect(day(fixed, [], d(2026, 2, 10, 8, 32))).toEqual(['10:00 upcoming']);
    expect(fixed.past).toHaveLength(1);
  });
});

describe('restarting today (scheduleEditTime with restartToday)', () => {
  const eod = (): Schedule => ({ ...makeSchedule('every_other_day', '2026-01-01'), useSpecificTimes: true, times: ['09:00'] });

  it('starts from the beginning of today when nothing is logged today', () => {
    // Jan 10 is an off day for every other day from Jan 1.
    expect(scheduleEditTime(med(eod()), [], d(2026, 1, 10, 15), true).getTime()).toBe(d(2026, 1, 10).getTime());
  });

  it("keeps a dose already logged today on the old schedule", () => {
    const logs = takeAll(eod(), d(2026, 1, 9), d(2026, 1, 9, 10));
    const at = scheduleEditTime(med(eod()), logs, d(2026, 1, 9, 15), true);
    expect(at.getTime()).toBe(d(2026, 1, 9, 9).getTime() + 1);
  });

  it("gives today a dose to log after restarting on an off day", () => {
    const now = d(2026, 1, 10, 10);
    const s = applyScheduleEdit(eod(), eod(), scheduleEditTime(med(eod()), [], now, true), '2026-01-10');
    expect(dosesForDay([med(s)], [], now, now).map((x) => [x.at.getHours(), x.status])).toEqual([[9, 'due']]);
  });
});
