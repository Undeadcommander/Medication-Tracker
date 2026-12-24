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
  return [...html.matchAll(/class="slot [^"]*"|class="dose-name">([^<]*)</g)].map((m) => m[1] ?? '|').slice(1);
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
    expect(html.match(/is-folded/g)).toHaveLength(1);
    expect(html).toContain('All taken');
    expect(html).toContain('aria-expanded="false"');
    // The upcoming group stays open.
    expect(html).toContain('class="slot is-later"');
  });

  it('distinguishes skipped doses from taken doses in the folded summary', () => {
    const at = new Date(2026, 5, 1, 9, 0).toISOString();
    const log = (medId: string, status: DoseLog['status']): DoseLog => ({ id: medId, medId, scheduledFor: at, status, loggedAt: at });
    const render = (logs: DoseLog[]) =>
      renderToStaticMarkup(
        <TodayPanel meds={[med('a', '09:00'), med('b', '09:00')]} logs={logs} now={new Date(2026, 5, 1, 12, 0)} onLog={noop} onUndo={noop} onOpenMed={noop} />,
      );
    const mixed = render([log('a', 'taken'), log('b', 'skipped')]);
    expect(mixed).toContain('is-skipped is-folded');
    expect(mixed).toContain('1 taken, 1 skipped');
    const allSkipped = render([log('a', 'skipped'), log('b', 'skipped')]);
    expect(allSkipped).toContain('is-skipped is-folded');
    expect(allSkipped).toContain('>Skipped<');
    expect(allSkipped).toContain('All skipped');
    expect(allSkipped).not.toContain('All taken');
  });

  const at = (h: number, m = 0) => new Date(2026, 5, 1, h, m);
  const show = (meds: Medication[], now: Date, logs: DoseLog[] = []) =>
    renderToStaticMarkup(<TodayPanel meds={meds} logs={logs} now={now} onLog={noop} onUndo={noop} onOpenMed={noop} />);

  it('keeps every group in its place in the day', () => {
    const html = show([med('late', '08:00'), med('now', '13:00'), med('tonight', '20:00')], at(13, 10));
    expect(html).toContain('8:00 AM, missed');
    const order = ['8:00 AM, missed', '>late<', 'Due now', '>now<', '>tonight<'].map((s) => html.indexOf(s));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(html).toContain('aria-label="Take late"');
    expect(html).toContain('aria-label="Skip late"');
  });

  it('offers one button for several doses due at once', () => {
    expect(show([med('a', '13:00'), med('b', '13:00')], at(13, 10))).toContain('Take both');
    expect(show([med('a', '13:00'), med('b', '13:00'), med('c', '13:05')], at(13, 10))).toContain('Take all 3');
    expect(show([med('a', '13:00')], at(13, 10))).not.toContain('due-all');
  });

  it("doesn't offer it when that would take two doses of the same medication", () => {
    const twice = med('a', '13:00');
    twice.schedule = { ...twice.schedule, times: ['13:00', '13:30'] };
    const html = show([twice, med('b', '13:00')], at(13, 40));
    expect(html.match(/aria-label="Take a"/g)).toHaveLength(2);
    expect(html).not.toContain('due-all');
  });

  it('says when the day is done and when it has no doses', () => {
    const waiting = show([med('a', '20:00')], at(9));
    expect(waiting).not.toContain('Due now');
    expect(waiting).not.toContain('All done');
    const done: DoseLog = { id: 'a', medId: 'a', scheduledFor: at(9).toISOString(), status: 'taken', loggedAt: at(9).toISOString() };
    expect(show([med('a', '09:00')], at(18), [done])).toContain('All done for today');
    const later = med('a', '09:00');
    later.schedule = { ...later.schedule, startDate: '2026-06-03' };
    const none = show([later], at(9));
    expect(none).toContain('No doses today.');
    expect(none).toContain('Next: a');
    // Late in the evening, a dose just after midnight is still the next one.
    const midnight = med('m', '00:05');
    midnight.schedule = { ...midnight.schedule, startDate: '2026-06-02' };
    expect(show([midnight], at(23, 45))).toContain('Next: m');
  });
});
