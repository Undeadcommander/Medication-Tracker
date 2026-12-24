import { describe, expect, it } from 'vitest';
import type { DoseLog, Medication } from '../../shared/types';
import { adherence, dosesForDay, dosesInRange, nextDoseFor } from './doses';

const at = (d: number, h: number, m = 0) => new Date(2026, 5, d, h, m);
const med = (added: Date, times: string[], startDate = '2026-06-10'): Medication => ({
  id: 'm',
  name: 'M',
  dosage: '',
  color: '#000000',
  schedule: { preset: 'custom', interval: 1, unit: 'day', useSpecificTimes: true, times, startDate },
  notificationsEnabled: true,
  createdAt: added.toISOString(),
  updatedAt: added.toISOString(),
});
const taken = (d: Date): DoseLog => ({ id: d.toISOString(), medId: 'm', scheduledFor: d.toISOString(), status: 'taken', loggedAt: d.toISOString() });
const today = (m: Medication, logs: DoseLog[], now: Date) => dosesForDay([m], logs, now, now).map((d) => `${d.at.getHours()} ${d.status}`);

describe('doses from before a medication was added', () => {
  it("aren't missed: not in Today, nor in adherence", () => {
    const m = med(at(10, 14), ['09:00', '21:00'], '2026-06-01');
    const now = at(10, 14, 1);
    expect(today(m, [], now)).toEqual(['21 upcoming']);
    expect(adherence(m, [], 30, now)).toEqual({ taken: 0, total: 0, pct: null });
    expect(dosesInRange(m, [], at(9, 0), now, now).map((d) => d.status)).toEqual(['untracked', 'untracked', 'untracked']);
  });

  it('can still be taken while due, then drop out instead of turning into a missed dose', () => {
    const m = med(at(10, 9, 20), ['09:00']);
    expect(today(m, [], at(10, 9, 21))).toEqual(['9 due']);
    expect(nextDoseFor(m, [], at(10, 9, 21))?.status).toBe('due');
    expect(today(m, [], at(10, 13, 1))).toEqual([]);
  });

  it('count once logged', () => {
    const m = med(at(10, 14), ['09:00']);
    const logs = [taken(at(10, 9))];
    expect(today(m, logs, at(10, 15))).toEqual(['9 taken']);
    expect(adherence(m, logs, 30, at(10, 15))).toEqual({ taken: 1, total: 1, pct: 100 });
  });

  it('leaves later doses alone: those are missed as before, also when the added time is unreadable', () => {
    const m = med(at(10, 8, 59), ['09:00']);
    expect(today(m, [], at(10, 14))).toEqual(['9 missed']);
    expect(today({ ...m, createdAt: '' }, [], at(10, 14))).toEqual(['9 missed']);
    expect(adherence(m, [], 30, at(11, 14))).toEqual({ taken: 0, total: 2, pct: 0 });
  });
});
