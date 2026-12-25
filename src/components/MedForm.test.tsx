import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Medication } from '../../shared/types';
import { MedForm, type MedFormDraft } from './MedForm';
import { earliestEnd } from './ScheduleEditor';

const saved: Medication = {
  id: 'm1',
  name: 'Lisinopril',
  dosage: '10 mg',
  form: 'Tablet',
  quantityPerDose: 1,
  color: '#2563eb',
  schedule: { preset: 'daily', useSpecificTimes: true, times: ['08:00'], startDate: '2026-01-01' },
  notificationsEnabled: true,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const noop = () => {};
const show = (initial: Medication | undefined, draft?: MedFormDraft) =>
  renderToStaticMarkup(<MedForm initial={initial} logs={[]} existingCount={0} draft={draft} onSave={noop} onClose={noop} />);

const draft = (over: Partial<MedFormDraft>): MedFormDraft => ({
  base: saved.updatedAt,
  med: { ...saved, instructions: 'With breakfast' },
  shownSupply: undefined,
  lookup: 'idle',
  restart: 'today',
  more: false,
  ...over,
});

describe('MedForm drafts', () => {
  it('brings back what was filled in', () => {
    expect(show(saved, draft({}))).toContain('value="With breakfast"');
    const added = show(undefined, draft({ base: undefined, med: { ...saved, id: 'new', name: 'Half-typed' } }));
    expect(added).toContain('value="Half-typed"');
  });

  it('drops an edit of an older version of the medication, so it never overwrites a newer one', () => {
    const newer = { ...saved, instructions: 'With water', updatedAt: '2026-01-02T00:00:00.000Z' };
    const html = show(newer, draft({}));
    expect(html).toContain('value="With water"');
    expect(html).not.toContain('With breakfast');
  });
});

describe('earliest end date', () => {
  const now = new Date(2026, 11, 23, 13, 10);
  it('is the start date when adding or editing', () => {
    expect(earliestEnd('2026-12-01', undefined, now)).toBe('2026-12-01');
  });
  it("is the day a changed schedule starts, so doses logged since the first one aren't hidden", () => {
    expect(earliestEnd('2026-12-01', 'today', now)).toBe('2026-12-23');
    expect(earliestEnd('2026-12-01', 'tomorrow', now)).toBe('2026-12-24');
    expect(earliestEnd('2027-01-05', 'today', now)).toBe('2027-01-05');
  });
});

describe('MedForm form field', () => {
  it('keeps the full label for wrapping instead of cutting off the summary', () => {
    const indications = 'Lowers blood pressure. ' + 'Additional label details. '.repeat(6);
    const drugInfo = { brandNames: [], drugClasses: [], sources: [], purpose: 'Lowers blood…', indications, fetchedAt: saved.createdAt };
    const html = show({ ...saved, drugInfo });
    expect(html).toContain(indications);
    expect(html).not.toContain('Lowers blood…');
  });

  it('asks for the form up front only when the databases do not know the medication', () => {
    const known = show({ ...saved, drugInfo: { brandNames: [], drugClasses: [], sources: [], purpose: 'Lowers blood pressure', fetchedAt: saved.createdAt } });
    expect(known).toContain('Lowers blood pressure');
    expect(known).not.toContain('>Form<');
    expect(show(saved)).toMatch(/Form\s*<\/span>/);
  });
});
