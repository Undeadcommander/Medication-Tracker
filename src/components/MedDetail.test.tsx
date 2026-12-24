import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { DoseLog, Medication } from '../../shared/types';
import { MedDetail } from './MedDetail';

const noop = () => {};
const med: Medication = {
  id: 'a',
  name: 'a',
  dosage: '',
  color: '#000000',
  schedule: { preset: 'daily', useSpecificTimes: true, times: ['08:00', '20:00'], startDate: '2026-06-08' },
  notificationsEnabled: true,
  createdAt: '2026-06-08T00:00:00.000Z',
  updatedAt: '2026-06-08T00:00:00.000Z',
};

describe('the last 14 days', () => {
  it('has one box for each dose of a day, each with its own state', () => {
    const at = (d: number, h: number) => new Date(2026, 5, d, h).toISOString();
    const log = (scheduledFor: string, status: DoseLog['status']): DoseLog => ({ id: scheduledFor, medId: 'a', scheduledFor, status, loggedAt: scheduledFor });
    const html = renderToStaticMarkup(
      <MedDetail
        med={med}
        logs={[log(at(9, 8), 'taken'), log(at(9, 20), 'skipped'), log(at(10, 8), 'taken')]}
        now={new Date(2026, 5, 10, 12)}
        backTo="Today"
        onClose={noop}
        onEdit={noop}
        onChangeSchedule={noop}
        onDelete={noop}
        onToggleNotifications={noop}
        onLog={noop}
        onUndo={noop}
      />,
    );
    const days = html.split('<li class="day').slice(1).map((d) => [...d.split('</li>')[0].matchAll(/day-box is-(\w+)/g)].map((m) => m[1]));
    expect(days).toHaveLength(14);
    expect(days.slice(-4)).toEqual([[], ['missed', 'missed'], ['taken', 'skipped'], ['taken', 'upcoming']]);
    expect(html).toMatch(/8:00 AM taken, 8:00 PM skipped/);
  });
});
