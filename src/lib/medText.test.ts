import { describe, expect, it } from 'vitest';
import { makeSchedule } from '../../shared/schedule';
import { amountText, parseTime, shortSchedule, strengthText } from './medText';

describe('medication wording', () => {
  it('joins strength and form', () => {
    expect(strengthText({ dosage: '10 mg', form: 'Extended-release tablet' })).toBe('10 mg extended-release tablet');
    expect(strengthText({ dosage: '', form: 'Cream' })).toBe('Cream');
    expect(strengthText({ dosage: '1 scoop', form: 'Other' })).toBe('1 scoop');
    expect(strengthText({ dosage: '', form: undefined })).toBe('');
  });

  it('counts the forms you count, and never hides an amount other than one', () => {
    expect(amountText({ form: 'Tablet', quantityPerDose: 1 })).toBe('1 tablet');
    expect(amountText({ form: 'Tablet', quantityPerDose: 0.5 })).toBe('0.5 tablet');
    expect(amountText({ form: 'Patch', quantityPerDose: 2 })).toBe('2 patches');
    expect(amountText({ form: 'Suppository', quantityPerDose: 2 })).toBe('2 suppositories');
    expect(amountText({ form: 'Liquid', quantityPerDose: 1 })).toBe('');
    expect(amountText({ form: 'Liquid', quantityPerDose: 2 })).toBe('\u00d7 2');
    expect(amountText({ form: undefined, quantityPerDose: 3 })).toBe('\u00d7 3');
  });

  it('shortens daily schedules to their times', () => {
    expect(shortSchedule(makeSchedule('twice_daily'))).toBe('9:00 AM, 9:00 PM');
    expect(shortSchedule(makeSchedule('every_other_day'))).toBe('Every other day, 9:00 AM');
    expect(shortSchedule(makeSchedule('custom'))).toBe('Every week on Mon, Tue, Wed, Thu, Fri, 9:00 AM');
  });
});

describe('parseTime', () => {
  it('reads the ways people type a time', () => {
    const typed = { '8': '08:00', '8:07': '08:07', '805': '08:05', '8 pm': '20:00', '8:05p': '20:05', '12am': '00:00', '12 p.m.': '12:00', '20:05': '20:05', '08:30': '08:30', '0:30': '00:30' };
    for (const [text, time] of Object.entries(typed)) expect([text, parseTime(text, false)]).toEqual([text, time]);
  });
  it('stays in the same half of the day when AM or PM is left out', () => {
    expect(parseTime('9:15', true)).toBe('21:15');
    expect(parseTime('12:15', true)).toBe('12:15');
    expect(parseTime('12:15', false)).toBe('00:15');
  });
  it('refuses what is not a time', () => {
    for (const text of ['', 'noon', '25:00', '8:75', '13 pm', '8:5']) expect(parseTime(text, false)).toBeNull();
  });
});
