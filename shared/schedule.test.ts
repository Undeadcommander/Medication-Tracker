import { describe, expect, it } from 'vitest';
import {
  applyScheduleEdit,
  describeSchedule,
  effectiveTimes,
  makeSchedule,
  nextOccurrence,
  occurrencesBetween,
  occurrencesOn,
} from './schedule';
import type { Schedule } from './types';

const d = (y: number, m: number, day: number, h = 0, min = 0) => new Date(y, m - 1, day, h, min);

describe('presets', () => {
  it('daily has one default dose each day', () => {
    const s = makeSchedule('daily', '2026-01-01');
    const occ = occurrencesBetween(s, d(2026, 1, 1), d(2026, 1, 4));
    expect(occ.map((o) => o.getDate())).toEqual([1, 2, 3]);
    expect(occ[0].getHours()).toBe(9);
  });

  it('twice daily has two doses per day', () => {
    const s = makeSchedule('twice_daily', '2026-01-01');
    expect(occurrencesOn(s, d(2026, 1, 5)).map((o) => o.getHours())).toEqual([9, 21]);
  });

  it('every other day alternates from the start date', () => {
    const s = makeSchedule('every_other_day', '2026-01-01');
    const days = occurrencesBetween(s, d(2026, 1, 1), d(2026, 1, 8)).map((o) => o.getDate());
    expect(days).toEqual([1, 3, 5, 7]);
  });

  it('every other day survives month boundaries', () => {
    const s = makeSchedule('every_other_day', '2026-01-30');
    const days = occurrencesBetween(s, d(2026, 1, 30), d(2026, 2, 5)).map((o) => `${o.getMonth() + 1}/${o.getDate()}`);
    expect(days).toEqual(['1/30', '2/1', '2/3']);
  });
});

describe('custom', () => {
  it('every 3 days', () => {
    const s: Schedule = { ...makeSchedule('custom', '2026-03-01'), unit: 'day', interval: 3 };
    const days = occurrencesBetween(s, d(2026, 3, 1), d(2026, 3, 11)).map((o) => o.getDate());
    expect(days).toEqual([1, 4, 7, 10]);
  });

  it('weekly on Mon/Wed/Fri', () => {
    // 2026-03-02 is a Monday
    const s: Schedule = { ...makeSchedule('custom', '2026-03-02'), unit: 'week', interval: 1, weekdays: [1, 3, 5] };
    const days = occurrencesBetween(s, d(2026, 3, 2), d(2026, 3, 9)).map((o) => o.getDate());
    expect(days).toEqual([2, 4, 6]);
  });

  it('every 2 weeks on Tuesday', () => {
    const s: Schedule = { ...makeSchedule('custom', '2026-03-02'), unit: 'week', interval: 2, weekdays: [2] };
    const days = occurrencesBetween(s, d(2026, 3, 1), d(2026, 4, 1)).map((o) => o.getDate());
    expect(days).toEqual([3, 17, 31]);
  });

  it('respects specific times and end date', () => {
    const s: Schedule = {
      ...makeSchedule('custom', '2026-03-01'),
      unit: 'day',
      interval: 1,
      useSpecificTimes: true,
      times: ['22:15', '07:30', '07:30', 'bad'],
      endDate: '2026-03-02',
    };
    expect(effectiveTimes(s)).toEqual(['07:30', '22:15']);
    expect(occurrencesBetween(s, d(2026, 3, 1), d(2026, 3, 10))).toHaveLength(4);
    expect(occurrencesOn(s, d(2026, 3, 3))).toHaveLength(0);
  });

  it('nothing before start date', () => {
    const s = makeSchedule('daily', '2026-05-10');
    expect(occurrencesOn(s, d(2026, 5, 9))).toHaveLength(0);
    expect(nextOccurrence(s, d(2026, 5, 1))?.getDate()).toBe(10);
  });
});

describe('nextOccurrence and describe', () => {
  it('next occurrence is strictly after', () => {
    const s = makeSchedule('twice_daily', '2026-01-01');
    expect(nextOccurrence(s, d(2026, 1, 2, 9, 0))?.getHours()).toBe(21);
    expect(nextOccurrence(s, d(2026, 1, 2, 22, 0))?.getDate()).toBe(3);
  });

  it('describes schedules', () => {
    expect(describeSchedule(makeSchedule('twice_daily'))).toBe('Twice a day at 9:00 AM, 9:00 PM');
    const s: Schedule = { ...makeSchedule('custom', '2026-03-02'), unit: 'week', interval: 2, weekdays: [3, 1] };
    expect(describeSchedule(s)).toBe('Every 2 weeks on Mon, Wed at 9:00 AM');
  });
});

describe('DST spring-forward', () => {
  // Run with TZ=America/New_York to exercise the gap; elsewhere these still hold trivially.
  it('keeps every dose, in order, when a time falls in the skipped hour', () => {
    const s: Schedule = { ...makeSchedule('daily', '2026-03-01'), useSpecificTimes: true, times: ['02:30', '03:00'] };
    const occ = occurrencesOn(s, d(2026, 3, 8)).map((o) => o.getTime());
    expect(occ.length).toBeGreaterThanOrEqual(1);
    expect([...occ].sort((a, b) => a - b)).toEqual(occ);
    expect(new Set(occ).size).toBe(occ.length);
    if (new Date(2026, 2, 8, 2, 30).getHours() !== 2) {
      // 02:30 doesn't exist: it rolls forward to 03:30, after the 03:00 dose, which must not be dropped.
      expect(occ).toHaveLength(2);
      expect(new Date(occ[0]).getHours()).toBe(3);
      expect(new Date(occ[0]).getMinutes()).toBe(0);
    }
  });

  it('nextOccurrence matches the first occurrence and stops at the end date', () => {
    const s: Schedule = { ...makeSchedule('twice_daily', '2026-01-01'), endDate: '2026-01-10' };
    const after = d(2026, 1, 3, 12);
    expect(nextOccurrence(s, after)?.getTime()).toBe(occurrencesBetween(s, new Date(after.getTime() + 1), d(2026, 2, 1))[0].getTime());
    expect(nextOccurrence(s, d(2026, 1, 10, 22))).toBeNull();
  });
});

describe('editing a schedule keeps its history', () => {
  const hours = (occ: Date[]) => occ.map((o) => `${o.getDate()}@${o.getHours()}:${String(o.getMinutes()).padStart(2, '0')}`);
  const timed = (preset: Schedule['preset'], times: string[], start = '2026-01-01'): Schedule => ({
    ...makeSchedule(preset, start),
    useSpecificTimes: true,
    times,
  });

  it('keeps past doses at the old time and moves future ones, without touching the start date', () => {
    const prev = timed('daily', ['09:00']);
    const next = applyScheduleEdit(prev, timed('daily', ['08:00']), d(2026, 1, 10, 12));
    expect(next.startDate).toBe('2026-01-01');
    expect(next.past).toHaveLength(1);
    expect(hours(occurrencesBetween(next, d(2026, 1, 9), d(2026, 1, 13)))).toEqual(['9@9:00', '10@9:00', '11@8:00', '12@8:00']);
    // Everything before the edit is exactly what the old schedule produced, so logs still match.
    const before = (s: Schedule) => occurrencesBetween(s, d(2026, 1, 1), d(2026, 1, 10, 12)).map((o) => o.getTime());
    expect(before(next)).toEqual(before(prev));
  });

  it('moving a dose earlier before it was due still leaves that day one dose to log', () => {
    const next = applyScheduleEdit(timed('daily', ['09:00']), timed('daily', ['08:00']), d(2026, 1, 10, 8, 30));
    expect(hours(occurrencesOn(next, d(2026, 1, 10)))).toEqual(['10@8:00']);
  });

  it('adding a dose after the day has started only adds the doses still to come', () => {
    const next = applyScheduleEdit(timed('daily', ['09:00']), timed('twice_daily', ['09:00', '21:00']), d(2026, 1, 10, 10));
    expect(hours(occurrencesOn(next, d(2026, 1, 10)))).toEqual(['10@9:00', '10@21:00']);
    expect(hours(occurrencesOn(next, d(2026, 1, 9)))).toEqual(['9@9:00']);
  });

  it('dropping a dose keeps the ones already past that day', () => {
    const next = applyScheduleEdit(timed('twice_daily', ['09:00', '21:00']), timed('daily', ['09:00']), d(2026, 1, 10, 22));
    expect(hours(occurrencesOn(next, d(2026, 1, 10)))).toEqual(['10@9:00', '10@21:00']);
    expect(hours(occurrencesOn(next, d(2026, 1, 11)))).toEqual(['11@9:00']);
  });

  it('adding a morning dose to an evening one mid-morning starts the morning dose tomorrow', () => {
    const next = applyScheduleEdit(timed('daily', ['21:00']), timed('twice_daily', ['09:00', '21:00']), d(2026, 1, 10, 10));
    expect(hours(occurrencesOn(next, d(2026, 1, 10)))).toEqual(['10@21:00']);
    expect(hours(occurrencesOn(next, d(2026, 1, 11)))).toEqual(['11@9:00', '11@21:00']);
  });

  it('moving an evening dose to the morning mid-day still leaves that day one dose to log', () => {
    const next = applyScheduleEdit(timed('daily', ['21:00']), timed('daily', ['08:00']), d(2026, 1, 10, 10));
    expect(hours(occurrencesOn(next, d(2026, 1, 10)))).toEqual(['10@8:00']);
  });

  it('a later time-only change keeps the cadence a rhythm change started', () => {
    let s = applyScheduleEdit(timed('daily', ['09:00']), timed('every_other_day', ['09:00']), d(2026, 1, 10, 7));
    s = applyScheduleEdit(s, timed('every_other_day', ['08:00']), d(2026, 1, 15, 12));
    expect(s.rhythmStart).toBe('2026-01-10');
    expect(hours(occurrencesBetween(s, d(2026, 1, 14), d(2026, 1, 19)))).toEqual(['14@9:00', '16@8:00', '18@8:00']);
  });

  it("doesn't add a missed dose for a day the old rule had none", () => {
    // Jan 10 is an off day for every-other-day from Jan 1; switching to daily at 3 PM.
    const next = applyScheduleEdit(timed('every_other_day', ['09:00']), timed('daily', ['09:00']), d(2026, 1, 10, 15));
    expect(occurrencesOn(next, d(2026, 1, 10))).toEqual([]);
    expect(hours(occurrencesOn(next, d(2026, 1, 11)))).toEqual(['11@9:00']);
  });

  it('a new every-N-day rhythm counts from the day of the change', () => {
    const next = applyScheduleEdit(timed('daily', ['09:00']), timed('every_other_day', ['09:00']), d(2026, 1, 10, 7));
    expect(next.rhythmStart).toBe('2026-01-10');
    expect(occurrencesBetween(next, d(2026, 1, 8), d(2026, 1, 15)).map((o) => o.getDate())).toEqual([8, 9, 10, 12, 14]);
  });

  it('changing only the time keeps an every-other-day cadence', () => {
    // Every other day from Jan 1 falls on odd dates; Jan 10 (the edit) is an off day.
    const next = applyScheduleEdit(timed('every_other_day', ['09:00']), timed('every_other_day', ['08:00']), d(2026, 1, 10, 12));
    expect(next.rhythmStart).toBeUndefined();
    expect(hours(occurrencesBetween(next, d(2026, 1, 7), d(2026, 1, 14)))).toEqual(['7@9:00', '9@9:00', '11@8:00', '13@8:00']);
  });

  it('stacks several edits, each applying from when it was made', () => {
    let s = timed('daily', ['09:00']);
    s = applyScheduleEdit(s, timed('daily', ['08:00']), d(2026, 1, 5, 12));
    s = applyScheduleEdit(s, timed('daily', ['07:00']), d(2026, 1, 8, 12));
    expect(s.past).toHaveLength(2);
    expect(hours(occurrencesBetween(s, d(2026, 1, 4), d(2026, 1, 11)))).toEqual([
      '4@9:00', '5@9:00', '6@8:00', '7@8:00', '8@8:00', '9@7:00', '10@7:00',
    ]);
    expect(nextOccurrence(s, d(2026, 1, 8, 12))?.getTime()).toBe(d(2026, 1, 9, 7).getTime());
  });

  it('two edits in one day settle on the last one without doubling that day', () => {
    let s = timed('daily', ['09:00']);
    s = applyScheduleEdit(s, timed('daily', ['10:00']), d(2026, 1, 10, 7));
    s = applyScheduleEdit(s, timed('daily', ['11:00']), d(2026, 1, 10, 8));
    expect(hours(occurrencesOn(s, d(2026, 1, 10)))).toEqual(['10@11:00']);
  });

  it('an edit replaced from before it was made is dropped, and undoing it leaves no history', () => {
    const typo = applyScheduleEdit(timed('daily', ['09:00']), timed('daily', ['08:00']), d(2026, 1, 10, 8, 30));
    // The fix takes over from the typo's 8:00 dose, which was never logged.
    const fixed = applyScheduleEdit(typo, timed('daily', ['10:00']), d(2026, 1, 10, 8));
    expect(fixed.past).toHaveLength(1);
    expect(hours(occurrencesOn(fixed, d(2026, 1, 10)))).toEqual(['10@10:00']);
    expect(hours(occurrencesOn(fixed, d(2026, 1, 9)))).toEqual(['9@9:00']);
    const undone = applyScheduleEdit(typo, timed('daily', ['09:00']), d(2026, 1, 10, 8));
    expect(undone.past).toBeUndefined();
    expect(hours(occurrencesOn(undone, d(2026, 1, 10)))).toEqual(['10@9:00']);
  });

  it('fixing the start date keeps the cadence past doses were logged against', () => {
    let s = applyScheduleEdit(timed('daily', ['09:00']), timed('every_other_day', ['09:00']), d(2026, 2, 1, 7));
    const feb = (x: Schedule) => occurrencesBetween(x, d(2026, 2, 1), d(2026, 2, 10)).map((o) => o.getDate());
    expect(feb(s)).toEqual([1, 3, 5, 7, 9]);
    s = applyScheduleEdit(s, { ...timed('every_other_day', ['09:00']), startDate: '2026-01-02' }, d(2026, 2, 10, 12));
    expect(s.startDate).toBe('2026-01-02');
    expect(feb(s)).toEqual([1, 3, 5, 7, 9]);
    // From the change on, the cadence counts from the start date the user picked (Jan 2 + 2n days).
    expect(occurrencesBetween(s, d(2026, 2, 11), d(2026, 2, 15)).map((o) => o.getDate())).toEqual([11, 13]);
  });

  it('saving an unchanged schedule returns it as it was, whatever order its keys were stored in', () => {
    const s = applyScheduleEdit(timed('daily', ['09:00']), timed('every_other_day', ['09:00']), d(2026, 1, 10, 7));
    const reordered = JSON.parse(JSON.stringify({ past: s.past, rhythmStart: s.rhythmStart, ...s })) as Schedule;
    expect(applyScheduleEdit(reordered, { ...reordered }, d(2026, 1, 12))).toBe(reordered);
  });

  it('only date changes or an unchanged rule add no history', () => {
    const prev = timed('daily', ['09:00']);
    expect(applyScheduleEdit(prev, { ...prev, endDate: '2026-02-01' }, d(2026, 1, 10)).past).toBeUndefined();
    // Same doses, stored as default times instead of specific ones.
    expect(applyScheduleEdit(prev, makeSchedule('daily', '2026-01-01'), d(2026, 1, 10)).past).toBeUndefined();
  });

  it('replaces the rule outright before its first dose', () => {
    const prev = timed('daily', ['09:00'], '2026-01-10');
    const next = applyScheduleEdit(prev, timed('daily', ['08:00'], '2026-01-10'), d(2026, 1, 9));
    expect(next.past).toBeUndefined();
    expect(hours(occurrencesOn(next, d(2026, 1, 10)))).toEqual(['10@8:00']);
  });

  it('occurrencesOn follows the rule in force on that day', () => {
    const next = applyScheduleEdit(timed('daily', ['09:00']), {
      ...timed('custom', ['09:00']), unit: 'week', interval: 1, weekdays: [1],
    }, d(2026, 1, 10, 12)); // Sat Jan 10 2026
    expect(occurrencesOn(next, d(2026, 1, 9)).length > 0).toBe(true); // Fri, old daily rule
    expect(occurrencesOn(next, d(2026, 1, 11))).toHaveLength(0); // Sun
    expect(occurrencesOn(next, d(2026, 1, 12)).length > 0).toBe(true); // Mon
  });
});

describe('restarting a schedule on a chosen day', () => {
  const days = (occ: Date[]) => occ.map((o) => o.getDate());
  // Every other day from Jan 1: doses on odd dates, at 9:00.
  const eod = (): Schedule => ({ ...makeSchedule('every_other_day', '2026-01-01'), useSpecificTimes: true, times: ['09:00'] });
  const range = (s: Schedule) => days(occurrencesBetween(s, d(2026, 1, 5), d(2026, 1, 17)));

  it('restarts an unchanged every-other-day rule today, on what was an off day', () => {
    // Jan 10 (off day) at 3 PM, nothing logged today: the change covers the whole day.
    const next = applyScheduleEdit(eod(), eod(), d(2026, 1, 10), '2026-01-10');
    expect(next.startDate).toBe('2026-01-01');
    expect(next.rhythmStart).toBe('2026-01-10');
    expect(range(next)).toEqual([5, 7, 9, 10, 12, 14, 16]);
    expect(nextOccurrence(next, d(2026, 1, 9, 12))?.getTime()).toBe(d(2026, 1, 10, 9).getTime());
  });

  it("keeps today's logged dose and counts on from today when switching daily to every other day", () => {
    const daily: Schedule = { ...eod(), preset: 'daily' };
    // Today's 9:00 dose was taken, so the change takes over just after it.
    const next = applyScheduleEdit(daily, eod(), new Date(d(2026, 1, 9, 9).getTime() + 1), '2026-01-09');
    expect(range(next)).toEqual([5, 6, 7, 8, 9, 11, 13, 15]);
  });

  it('a restart that keeps every dose on the same days changes nothing', () => {
    const s = eod();
    expect(applyScheduleEdit(s, eod(), d(2026, 1, 11), '2026-01-11')).toBe(s);
  });

  it('choosing today after choosing tomorrow replaces the pending change', () => {
    const s = eod();
    // On Jan 10: first "tomorrow" (Jan 11 is already an on day; change the time to make it a real edit)...
    const later = applyScheduleEdit(s, { ...eod(), times: ['08:00'] }, d(2026, 1, 11), '2026-01-11');
    expect(later.past).toHaveLength(1);
    // ...then "today" instead.
    const now = applyScheduleEdit(later, { ...eod(), times: ['08:00'] }, d(2026, 1, 10), '2026-01-10');
    expect(now.past).toHaveLength(1);
    expect(now.rhythmStart).toBe('2026-01-10');
    expect(range(now)).toEqual([5, 7, 9, 10, 12, 14, 16]);
    expect(occurrencesOn(now, d(2026, 1, 10))[0].getHours()).toBe(8);
  });

  it('nextOccurrence finds doses for schedules repeating up to 60 weeks apart (D01-B2)', () => {
    const s: Schedule = {
      preset: 'custom',
      interval: 60,
      unit: 'week',
      weekdays: [1], // Monday
      useSpecificTimes: true,
      times: ['09:00'],
      startDate: '2026-01-05', // Monday
    };
    const next = nextOccurrence(s, d(2026, 1, 6, 9));
    expect(next).not.toBeNull();
    expect(next!.getFullYear()).toBe(2027);
    expect(next!.getMonth()).toBe(2); // March
    expect(next!.getDate()).toBe(1);
  });

  it('a weekly rule restarts which weeks are on, not its weekdays', () => {
    const biweekly: Schedule = { ...makeSchedule('custom', '2026-01-05'), unit: 'week', interval: 2, weekdays: [1] }; // Mondays, every 2 weeks
    const mondays = (s: Schedule) => days(occurrencesBetween(s, d(2026, 1, 1), d(2026, 2, 1)));
    expect(mondays(biweekly)).toEqual([5, 19]);
    const next = applyScheduleEdit(biweekly, biweekly, d(2026, 1, 12), '2026-01-12');
    expect(mondays(next)).toEqual([5, 12, 26]);
  });
});
