import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { GROUP_WINDOW_MS, MAX_GROUP_DOSES, splitIntoWindows } from '../../shared/reminderText';
import type { DoseLog, Medication } from '../../shared/types';
import { TodayPanel } from './TodayPanel';

const med = (id: string, time: string): Medication => ({
  id,
  name: id,
  dosage: '',
  color: '#000000',
  schedule: { preset: 'daily', useSpecificTimes: true, times: [time], startDate: '2026-01-01' },
  notificationsEnabled: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

const noop = () => {};

/** The Today list's rows in order, by med name, with "|" between notification groups. */
function layout(meds: Medication[]): string[] {
  const html = renderToStaticMarkup(
    <TodayPanel meds={meds} logs={[]} now={new Date(2026, 5, 1, 6, 0)} onLog={noop} onUndo={noop} onOpenMed={noop} />,
  );
  return [...html.matchAll(/class="today-rail |class="today-name">([^<]*)</g)].map((m) => m[1] ?? '|').slice(1);
}

describe('splitIntoWindows', () => {
  const at = (min: number) => min * 60_000;

  it('anchors each window at its earliest item instead of chaining', () => {
    const windowMin = GROUP_WINDOW_MS / 60_000;
    // 0 and the end of the window share one; the next item, though close to the last, starts another.
    const items = [0, windowMin, windowMin + 1, 60].map(at);
    expect(splitIntoWindows(items, (x) => x)).toEqual([[at(0), at(windowMin)], [at(windowMin + 1)], [at(60)]]);
  });

  it('caps a window at MAX_GROUP_DOSES', () => {
    const items = Array.from({ length: MAX_GROUP_DOSES + 1 }, () => 0);
    expect(splitIntoWindows(items, (x) => x).map((w) => w.length)).toEqual([MAX_GROUP_DOSES, 1]);
  });
});

describe('TodayPanel', () => {
  it('groups doses that come in separate notifications separately', () => {
    const meds = [med('a', '09:00'), med('b', '09:05'), med('c', '09:30'), med('d', '20:00'), med('e', '20:08')];
    expect(layout(meds)).toEqual(['a', 'b', '|', 'c', '|', 'd', 'e']);
  });

  it('makes one group when every dose shares one notification', () => {
    expect(layout([med('a', '09:00'), med('b', '09:00')])).toEqual(['a', 'b']);
  });

  it('folds a group once all its doses are taken, saying so instead of a count', () => {
    const at = new Date(2026, 5, 1, 9, 0).toISOString();
    const taken = (medId: string): DoseLog => ({ id: medId, medId, scheduledFor: at, status: 'taken', loggedAt: at });
    const html = renderToStaticMarkup(
      <TodayPanel
        meds={[med('a', '09:00'), med('b', '09:00'), med('c', '20:00')]}
        logs={[taken('a'), taken('b')]}
        now={new Date(2026, 5, 1, 12, 0)}
        onLog={noop}
        onUndo={noop}
        onOpenMed={noop}
      />,
    );
    expect(html.match(/today-rail rail-done is-folded/g)).toHaveLength(1);
    expect(html).toContain('✓ All taken');
    expect(html).toContain('aria-expanded="false"');
    // The upcoming group stays open.
    expect(html).toContain('today-rail rail-upcoming"');
  });

  it('marks a finished group with any skipped dose amber, not green, and still folds it', () => {
    const at = new Date(2026, 5, 1, 9, 0).toISOString();
    const log = (medId: string, status: DoseLog['status']): DoseLog => ({ id: medId, medId, scheduledFor: at, status, loggedAt: at });
    const render = (logs: DoseLog[]) =>
      renderToStaticMarkup(
        <TodayPanel meds={[med('a', '09:00'), med('b', '09:00')]} logs={logs} now={new Date(2026, 5, 1, 12, 0)} onLog={noop} onUndo={noop} onOpenMed={noop} />,
      );
    const mixed = render([log('a', 'taken'), log('b', 'skipped')]);
    expect(mixed).toContain('today-rail rail-skipped is-folded');
    expect(mixed).toContain('✓ 1 taken · 1 skipped');
    const allSkipped = render([log('a', 'skipped'), log('b', 'skipped')]);
    expect(allSkipped).toContain('today-rail rail-skipped is-folded');
    expect(allSkipped).toContain('>Skipped<');
    expect(allSkipped).not.toContain('rail-done');
  });
});
