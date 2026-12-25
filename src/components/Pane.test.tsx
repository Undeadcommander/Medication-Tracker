import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Medication } from '../../shared/types';
import { goesBackTo } from '../lib/leave';
import { MedDetail } from './MedDetail';
import { MedForm } from './MedForm';
import { Pane } from './Pane';

const noop = () => {};
const med = (id: string): Medication => ({
  id,
  name: id,
  dosage: '',
  color: '#000000',
  schedule: { preset: 'daily', useSpecificTimes: true, times: ['08:00'], startDate: '2026-06-08' },
  notificationsEnabled: true,
  createdAt: '2026-06-08T00:00:00.000Z',
  updatedAt: '2026-06-08T00:00:00.000Z',
});

/** What the pane says about itself on the page. */
function dataset(pane: ReactElement): DOMStringMap {
  const tag = renderToStaticMarkup(pane).match(/<section[^>]*>/)![0];
  return Object.fromEntries([...tag.matchAll(/data-(\w+)="([^"]*)"/g)].map((m) => [m[1], m[2]]));
}
const detail = (id: string) =>
  dataset(
    <MedDetail
      med={med(id)}
      logs={[]}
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
const form = (id?: string, scheduleOnly = false) =>
  dataset(<MedForm initial={id ? med(id) : undefined} scheduleOnly={scheduleOnly} logs={[]} existingCount={1} onSave={noop} onClose={noop} />);
const other = () => dataset(<Pane title="Notifications" onClose={noop} children={null} />);

describe('going from pane to pane', () => {
  it('goes back from a form to the medication it was opened from', () => {
    expect(goesBackTo(form('a'), detail('a'))).toBe(true);
    expect(goesBackTo(form('a', true), detail('a'))).toBe(true);
  });

  it('goes on to anything else, even with a form open', () => {
    expect(goesBackTo(detail('a'), form('a'))).toBe(false);
    expect(goesBackTo(form('a'), detail('b'))).toBe(false);
    expect(goesBackTo(form('a'), form())).toBe(false);
    expect(goesBackTo(form('a'), other())).toBe(false);
    expect(goesBackTo(form(), detail('a'))).toBe(false);
    expect(goesBackTo(other(), other())).toBe(false);
  });
});
