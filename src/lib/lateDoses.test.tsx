import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DoseLog, Medication } from '../../shared/types';
import { TodayPanel } from '../components/TodayPanel';
import { lateDoses, nextDoseFor } from './doses';

const med = (id: string, times: string[], createdAt = '2026-01-01T00:00:00.000Z'): Medication => ({
  id,
  name: id,
  dosage: '',
  color: '#000000',
  schedule: { preset: 'daily', useSpecificTimes: true, times, startDate: '2026-01-01' },
  notificationsEnabled: true,
  createdAt,
  updatedAt: createdAt,
});
const at = (day: number, h: number, m = 0) => new Date(2026, 5, day, h, m);
const log = (medId: string, dose: Date, logged: Date): DoseLog => ({
  id: medId,
  medId,
  scheduledFor: dose.toISOString(),
  status: 'taken',
  loggedAt: logged.toISOString(),
});
const noop = () => {};
const show = (meds: Medication[], logs: DoseLog[], now: Date) =>
  renderToStaticMarkup(<TodayPanel meds={meds} logs={logs} now={now} onLog={noop} onUndo={noop} onOpenMed={noop} />);

describe("last night's doses, after midnight", () => {
  const late = med('late', ['23:50']);
  const ids = (logs: DoseLog[], now: Date) => lateDoses([late], logs, now).map((d) => d.status);

  it('stay until they count as missed', () => {
    expect(ids([], at(1, 23, 55))).toEqual([]); // still today's own
    expect(ids([], at(2, 0, 0))).toEqual(['due']);
    expect(ids([], at(2, 3, 50))).toEqual(['due']);
    expect(ids([], at(2, 3, 51))).toEqual([]);
    expect(lateDoses([med('evening', ['19:00'])], [], at(2, 0, 10))).toEqual([]); // missed already
  });

  it('stay once logged after midnight, to be undone; not if logged before it', () => {
    expect(ids([log('late', at(1, 23, 50), at(2, 0, 10))], at(2, 0, 11))).toEqual(['taken']);
    expect(ids([log('late', at(1, 23, 50), at(1, 23, 58))], at(2, 0, 11))).toEqual([]);
  });

  it('are the next dose, and show in Today without counting as today', () => {
    const now = at(2, 0, 20);
    expect(nextDoseFor(late, [], now)?.at).toEqual(at(1, 23, 50));
    const html = show([late, med('morning', ['08:00'])], [], now);
    expect(html).toContain('Yesterday, 11:50 PM, 30 minutes ago');
    expect(html).toContain('aria-label="Take late"');
    expect(html).toContain('0 of 2 taken');
    const done = show([late], [log('late', at(1, 23, 50), at(2, 0, 10))], now);
    expect(done).toContain('0 of 1 taken');
    expect(done).toContain('Yesterday, 11:50 PM');
  });

  it("never offers one tap for last night's dose and today's of the same medication", () => {
    const html = show([med('a', ['00:00', '23:55']), med('b', ['23:55'])], [], at(2, 0, 5));
    expect(html.match(/aria-label="Take a"/g)?.length).toBeGreaterThanOrEqual(2);
    expect(html).not.toContain('due-all');
  });

  it('show even when today has none', () => {
    const ended = med('ended', ['23:50']);
    ended.schedule = { ...ended.schedule, endDate: '2026-06-01' };
    const html = show([ended], [], at(2, 0, 20));
    expect(html).toContain('aria-label="Take ended"');
    expect(html).toContain('No doses today');
  });
});
