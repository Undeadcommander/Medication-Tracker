// How a medication's strength, form and amount read on screen.
import { describeSchedule } from '../../shared/schedule';
import type { Medication, Schedule } from '../../shared/types';

/** Forms you count: "2 tablets". The rest ("Liquid", "Cream") are only counted as "x 2". */
const COUNTED = /(tablet|capsule|softgel|patch|lozenge|pill|gummy|suppository|film|packet)$/i;

/** "Extended-release tablet" inside a sentence: "extended-release tablet" (but "ODT" stays). */
const lower = (form: string) => (/^.[a-z]/.test(form) ? form[0].toLowerCase() + form.slice(1) : form);

const plural = (word: string) =>
  /(ch|s|x)$/i.test(word) ? `${word}es` : /[^aeiou]y$/i.test(word) ? `${word.slice(0, -1)}ies` : `${word}s`;

/** "Other" only says the form isn't in the list. */
const formOf = (med: Pick<Medication, 'form'>) => (med.form && med.form.toLowerCase() !== 'other' ? med.form : undefined);

/** Strength and form, e.g. "10 mg tablet". */
export function strengthText(med: Pick<Medication, 'dosage' | 'form'>): string {
  const form = formOf(med);
  return !med.dosage ? (form ?? '') : form ? `${med.dosage} ${lower(form)}` : med.dosage;
}

/** What one dose is, e.g. "1 tablet" or "x 2"; empty when there's nothing to add to the strength. */
export function amountText(med: Pick<Medication, 'form' | 'quantityPerDose'>): string {
  const n = med.quantityPerDose;
  if (!n) return '';
  const form = formOf(med);
  if (form && COUNTED.test(form)) return `${n} ${n > 1 ? plural(lower(form)) : lower(form)}`;
  return n === 1 ? '' : `\u00d7 ${n}`;
}

/** The schedule for a small space: just the times when they're daily, e.g. "8:00 AM, 6:00 PM". */
export function shortSchedule(s: Schedule): string {
  const [rule, ...times] = describeSchedule(s).split(' at ');
  return rule === 'Every day' || rule === 'Twice a day' ? times.join(' at ') : `${rule}, ${times.join(' at ')}`;
}

/**
 * A typed time as "HH:MM" (24 h), or null if it isn't one: "8", "8:05", "805 pm", "20:05", "8a".
 * Without AM or PM it stays in the half of the day it was in (`pm`).
 */
export function parseTime(text: string, pm: boolean): string | null {
  const m = /^\s*(\d{1,2})(?:\s*[:.]?\s*(\d{2}))?\s*(?:([ap])\.?\s*m?\.?)?\s*$/i.exec(text);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? 0);
  const half = m[3]?.toLowerCase();
  if (h > 23 || min > 59 || (half && (h > 12 || h < 1))) return null;
  // "0:30" and "14:00" can only be the 24-hour clock, and so can "08:00".
  const clock24 = !half && (h > 12 || m[1].startsWith('0'));
  if (!clock24) h = (h % 12) + ((half ? half === 'p' : pm) ? 12 : 0);
  return `${String(h).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
}
