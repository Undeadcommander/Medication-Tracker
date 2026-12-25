import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Medication } from '../../shared/types';
import { paneMotion, staysUnder } from '../lib/leave';
import { goesBackTo, visibleCopy } from '../lib/paneMotion';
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

describe('paneMotion helpers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('staysUnder ignores detached nodes whose parentElement is missing', () => {
    const keepUnder = vi.spyOn(paneMotion, 'keepUnder');
    const cleanup = staysUnder({ parentElement: null } as unknown as HTMLElement);
    expect(() => cleanup?.()).not.toThrow();
    expect(keepUnder).not.toHaveBeenCalled();
    keepUnder.mockRestore();
  });

  it('visibleCopy skips children below the viewport, shrinks ones above it, and measures each child once', () => {
    vi.stubGlobal('window', { innerHeight: 800 });
    class FakeElement {
      rect: { top: number; bottom: number; height: number };
      childNodes: FakeElement[];
      style: Record<string, string> = {};
      rectCalls = 0;
      tag: string;
      clonedDeep = false;
      constructor(tag: string, rect: { top: number; bottom: number; height: number }, children: FakeElement[] = []) {
        this.tag = tag;
        this.rect = rect;
        this.childNodes = children;
      }
      getBoundingClientRect() {
        this.rectCalls++;
        return this.rect;
      }
      cloneNode(deep?: boolean) {
        const copy = new FakeElement(this.tag, this.rect, deep ? this.childNodes.map((c) => c.cloneNode(true)) : []);
        copy.clonedDeep = Boolean(deep);
        return copy;
      }
      append(child: FakeElement) {
        this.childNodes.push(child);
      }
    }
    vi.stubGlobal('Element', FakeElement);

    const above = new FakeElement('above', { top: -300, bottom: -100, height: 200 }, [new FakeElement('deep', { top: -250, bottom: -150, height: 100 })]);
    const visible = new FakeElement('visible', { top: 100, bottom: 260, height: 160 }, [new FakeElement('inner', { top: 120, bottom: 200, height: 80 })]);
    const below = new FakeElement('below', { top: 900, bottom: 1060, height: 160 }, [new FakeElement('off', { top: 920, bottom: 1000, height: 80 })]);
    const list = new FakeElement('list', { top: -300, bottom: 1060, height: 1360 }, [above, visible, below]);

    const copy = visibleCopy(list as unknown as Element) as unknown as FakeElement;
    expect(copy.childNodes.map((c) => c.tag)).toEqual(['above', 'visible']);
    expect(copy.childNodes[0]!.style.height).toBe('200px');
    expect(copy.childNodes[0]!.childNodes).toHaveLength(0);
    expect(copy.childNodes[1]!.clonedDeep).toBe(true);
    expect(copy.childNodes[1]!.childNodes).toHaveLength(1);
    expect(above.rectCalls).toBe(1);
    expect(visible.rectCalls).toBe(1);
    expect(below.rectCalls).toBe(1);
  });
});
