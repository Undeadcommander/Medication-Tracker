// Pure AppData validation and merge helpers, kept separate from vault.ts so startup code doesn't
// pull in vault export/import crypto, file I/O, passphrase scoring and the diceware word list.
import type { AppData, DoseLog, DrugInfo, Medication, PastScheduleRule, Schedule, ScheduleRule } from '../../shared/types';
import { MED_FIELD_GROUPS, mergeMed } from './supply';

export type VaultErrorCode = 'invalid-file' | 'unsupported-version' | 'wrong-passphrase' | 'invalid-data';

const DEFAULT_MESSAGES: Record<VaultErrorCode, string> = {
  'invalid-file': 'This does not look like a valid backup file.',
  'unsupported-version': 'This backup was made by a newer or unknown version of the app.',
  'wrong-passphrase': 'Wrong passphrase, or the file was changed.',
  'invalid-data': 'The backup contents are not valid.',
};

export class VaultError extends Error {
  code: VaultErrorCode;
  constructor(code: VaultErrorCode, message?: string) {
    super(message ?? DEFAULT_MESSAGES[code]);
    this.name = 'VaultError';
    this.code = code;
  }
}

const MAX_MEDICATIONS = 10_000;
const MAX_DOSE_LOGS = 5_000_000;
/** Edits a schedule keeps (see applyScheduleEdit); well past what anyone makes by hand. */
const MAX_PAST_RULES = 500;

function isRecord(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

function bad(path: string, problem: string): never {
  throw new VaultError('invalid-data', `Invalid backup data: ${path} ${problem}.`);
}

function obj(x: unknown, path: string): Record<string, unknown> {
  if (!isRecord(x)) bad(path, 'must be an object');
  return x;
}

function str(x: unknown, path: string, max: number, opts: { nonEmpty?: boolean } = {}): string {
  if (typeof x !== 'string') bad(path, 'must be text');
  if (x.length > max) bad(path, `is too long (max ${max} characters)`);
  if (opts.nonEmpty && x.trim().length === 0) bad(path, 'must not be empty');
  return x;
}

function optStr(o: Record<string, unknown>, key: string, path: string, max: number): string | undefined {
  const v = o[key];
  return v === undefined ? undefined : str(v, `${path}.${key}`, max);
}

function num(x: unknown, path: string, min: number, max: number, integer = false): number {
  if (typeof x !== 'number' || !Number.isFinite(x)) bad(path, 'must be a number');
  if (x < min || x > max) bad(path, `must be between ${min} and ${max}`);
  if (integer && !Number.isInteger(x)) bad(path, 'must be a whole number');
  return x;
}

function bool(x: unknown, path: string): boolean {
  if (typeof x !== 'boolean') bad(path, 'must be true or false');
  return x;
}

function arr(x: unknown, path: string, max: number): unknown[] {
  if (!Array.isArray(x)) bad(path, 'must be a list');
  if (x.length > max) bad(path, `has too many entries (max ${max})`);
  return x;
}

function oneOf<T extends string>(x: unknown, path: string, allowed: readonly T[]): T {
  if (typeof x !== 'string' || !(allowed as readonly string[]).includes(x)) {
    bad(path, `must be one of: ${allowed.join(', ')}`);
  }
  return x as T;
}

function isoTimestamp(x: unknown, path: string): string {
  const s = str(x, path, 64, { nonEmpty: true });
  if (Number.isNaN(Date.parse(s))) bad(path, 'must be a valid date and time');
  return s;
}

function dateOnly(x: unknown, path: string): string {
  const s = str(x, path, 10);
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) bad(path, 'must be a date like 2025-01-31');
  const d = new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!));
  if (d.getUTCFullYear() !== +m[1]! || d.getUTCMonth() !== +m[2]! - 1 || d.getUTCDate() !== +m[3]!) {
    bad(path, 'must be a real calendar date');
  }
  return s;
}

function validateRule(o: Record<string, unknown>, path: string, startDate?: string): ScheduleRule {
  const preset = oneOf(o.preset, `${path}.preset`, ['daily', 'twice_daily', 'every_other_day', 'custom'] as const);
  const times = arr(o.times, `${path}.times`, 48).map((t, i) => {
    const s = str(t, `${path}.times[${i}]`, 5);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s)) bad(`${path}.times[${i}]`, 'must be a time like 08:30');
    return s;
  });
  const rule: ScheduleRule = { preset, useSpecificTimes: bool(o.useSpecificTimes, `${path}.useSpecificTimes`), times };
  // Key order as older versions wrote it (startDate after times), so stored data serializes the same.
  if (startDate !== undefined) (rule as Schedule).startDate = startDate;
  if (o.interval !== undefined) rule.interval = num(o.interval, `${path}.interval`, 1, 365, true);
  if (o.unit !== undefined) rule.unit = oneOf(o.unit, `${path}.unit`, ['day', 'week'] as const);
  if (o.weekdays !== undefined) {
    rule.weekdays = arr(o.weekdays, `${path}.weekdays`, 7).map((d, i) =>
      num(d, `${path}.weekdays[${i}]`, 0, 6, true),
    );
  }
  if (o.rhythmStart !== undefined) rule.rhythmStart = dateOnly(o.rhythmStart, `${path}.rhythmStart`);
  return rule;
}

function validateSchedule(x: unknown, path: string): Schedule {
  const o = obj(x, path);
  const schedule = validateRule(o, path, dateOnly(o.startDate, `${path}.startDate`)) as Schedule;
  if (o.endDate !== undefined) schedule.endDate = dateOnly(o.endDate, `${path}.endDate`);
  if (o.past !== undefined) {
    const past = arr(o.past, `${path}.past`, MAX_PAST_RULES).map((p, i): PastScheduleRule => {
      const pp = `${path}.past[${i}]`;
      const po = obj(p, pp);
      return { ...validateRule(po, pp), until: isoTimestamp(po.until, `${pp}.until`) };
    });
    // The schedule engine walks these in time order.
    past.sort((a, b) => Date.parse(a.until) - Date.parse(b.until));
    if (past.length) schedule.past = past;
  }
  return schedule;
}

function strList(x: unknown, path: string, maxItems: number, maxLen: number): string[] {
  return arr(x, path, maxItems).map((s, i) => str(s, `${path}[${i}]`, maxLen));
}

function validateDrugInfo(x: unknown, path: string): DrugInfo {
  const o = obj(x, path);
  const LONG = 50_000;
  const info: DrugInfo = {
    brandNames: strList(o.brandNames ?? [], `${path}.brandNames`, 50, 200),
    drugClasses: strList(o.drugClasses ?? [], `${path}.drugClasses`, 50, 200),
    sources: arr(o.sources ?? [], `${path}.sources`, 50).map((s, i) => {
      const sp = `${path}.sources[${i}]`;
      const so = obj(s, sp);
      const url = str(so.url, `${sp}.url`, 2000, { nonEmpty: true });
      let protocol = '';
      try {
        protocol = new URL(url).protocol;
      } catch {
        bad(`${sp}.url`, 'must be a web address');
      }
      if (protocol !== 'http:' && protocol !== 'https:') bad(`${sp}.url`, 'must start with http:// or https://');
      return { label: str(so.label, `${sp}.label`, 200), url };
    }),
    fetchedAt: o.fetchedAt === undefined ? '' : str(o.fetchedAt, `${path}.fetchedAt`, 64),
  };
  const rxcui = optStr(o, 'rxcui', path, 50);
  if (rxcui !== undefined) info.rxcui = rxcui;
  const genericName = optStr(o, 'genericName', path, 200);
  if (genericName !== undefined) info.genericName = genericName;
  for (const key of [
    'purpose',
    'indications',
    'dosageAndAdministration',
    'warnings',
    'boxedWarning',
    'sideEffects',
    'interactions',
  ] as const) {
    const v = optStr(o, key, path, key === 'purpose' ? 1000 : LONG);
    if (v !== undefined) info[key] = v;
  }
  return info;
}

export function validateMedication(x: unknown, path: string): Medication {
  const o = obj(x, path);
  const color = str(o.color, `${path}.color`, 9);
  if (!/^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/.test(color)) bad(`${path}.color`, 'must be a hex colour like #0f766e');
  const med: Medication = {
    id: str(o.id, `${path}.id`, 100, { nonEmpty: true }),
    name: str(o.name, `${path}.name`, 200, { nonEmpty: true }),
    dosage: str(o.dosage, `${path}.dosage`, 100),
    color,
    schedule: validateSchedule(o.schedule, `${path}.schedule`),
    notificationsEnabled: bool(o.notificationsEnabled, `${path}.notificationsEnabled`),
    createdAt: isoTimestamp(o.createdAt, `${path}.createdAt`),
    updatedAt: isoTimestamp(o.updatedAt, `${path}.updatedAt`),
  };
  const form = optStr(o, 'form', path, 100);
  if (form !== undefined) med.form = form;
  if (o.quantityPerDose !== undefined) med.quantityPerDose = num(o.quantityPerDose, `${path}.quantityPerDose`, 0, 1_000_000);
  const instructions = optStr(o, 'instructions', path, 2000);
  if (instructions !== undefined) med.instructions = instructions;
  const prescriber = optStr(o, 'prescriber', path, 200);
  if (prescriber !== undefined) med.prescriber = prescriber;
  const pharmacy = optStr(o, 'pharmacy', path, 200);
  if (pharmacy !== undefined) med.pharmacy = pharmacy;
  if (o.refillDate !== undefined && o.refillDate !== '') med.refillDate = dateOnly(o.refillDate, `${path}.refillDate`);
  if (o.supplyRemaining !== undefined) med.supplyRemaining = num(o.supplyRemaining, `${path}.supplyRemaining`, 0, 1_000_000_000);
  if (o.supplyCountedAt !== undefined && med.supplyRemaining !== undefined) {
    med.supplyCountedAt = isoTimestamp(o.supplyCountedAt, `${path}.supplyCountedAt`);
  }
  const notes = optStr(o, 'notes', path, 5000);
  if (notes !== undefined) med.notes = notes;
  if (o.drugInfo !== undefined) med.drugInfo = validateDrugInfo(o.drugInfo, `${path}.drugInfo`);
  if (o.fieldTimes !== undefined) {
    const ft = obj(o.fieldTimes, `${path}.fieldTimes`);
    const times: Record<string, string> = {};
    for (const g of Object.keys(MED_FIELD_GROUPS)) {
      if (ft[g] !== undefined) times[g] = isoTimestamp(ft[g], `${path}.fieldTimes.${g}`);
    }
    med.fieldTimes = times;
  }
  return med;
}

export function validateDoseLog(x: unknown, path: string): DoseLog {
  const o = obj(x, path);
  const log: DoseLog = {
    id: str(o.id, `${path}.id`, 200, { nonEmpty: true }),
    medId: str(o.medId, `${path}.medId`, 100, { nonEmpty: true }),
    scheduledFor: isoTimestamp(o.scheduledFor, `${path}.scheduledFor`),
    status: oneOf(o.status, `${path}.status`, ['taken', 'skipped'] as const),
    loggedAt: isoTimestamp(o.loggedAt, `${path}.loggedAt`),
  };
  if (o.supplyDeducted !== undefined) log.supplyDeducted = num(o.supplyDeducted, `${path}.supplyDeducted`, 0, 1_000_000);
  return log;
}

function assertUniqueIds(items: { id: string }[], path: string): void {
  const seen = new Set<string>();
  items.forEach((item, i) => {
    if (seen.has(item.id)) bad(`${path}[${i}].id`, 'is a duplicate');
    seen.add(item.id);
  });
}

/** Strict structural validation. Rebuilds every object from known keys (unknown fields dropped). */
export function validateAppData(x: unknown): AppData {
  const o = obj(x, 'backup');
  if (o.version !== 1) bad('backup.version', 'must be 1');
  const medications = arr(o.medications, 'medications', MAX_MEDICATIONS).map((m, i) =>
    validateMedication(m, `medications[${i}]`),
  );
  const doseLogs = arr(o.doseLogs, 'doseLogs', MAX_DOSE_LOGS).map((l, i) => validateDoseLog(l, `doseLogs[${i}]`));
  assertUniqueIds(medications, 'medications');
  assertUniqueIds(doseLogs, 'doseLogs');
  return { version: 1, medications, doseLogs };
}

/** Medications by id, merged field by field (newer change wins); one dose log per scheduled dose (newer action wins). */
export function mergeAppData(current: AppData, incoming: AppData): AppData {
  const meds = new Map<string, Medication>();
  for (const m of current.medications) meds.set(m.id, m);
  for (const m of incoming.medications) {
    const existing = meds.get(m.id);
    meds.set(m.id, existing ? mergeMed(existing, m) : m); // field by field: the newer change of each wins
  }
  // One log per scheduled dose: the same dose may have been logged separately on each device
  // (different random ids). The more recent action wins; incoming wins a tie.
  const logs = new Map<string, DoseLog>();
  const doseKey = (l: DoseLog) => `${l.medId}|${new Date(l.scheduledFor).toISOString()}`;
  for (const l of current.doseLogs) {
    const prev = logs.get(doseKey(l));
    if (!prev || Date.parse(l.loggedAt) > Date.parse(prev.loggedAt)) logs.set(doseKey(l), l);
  }
  for (const l of incoming.doseLogs) {
    const prev = logs.get(doseKey(l));
    if (!prev || Date.parse(l.loggedAt) >= Date.parse(prev.loggedAt)) logs.set(doseKey(l), l);
  }
  const doseLogs: DoseLog[] = [];
  const ids = new Set<string>();
  for (const l of logs.values()) {
    // Keep ids unique so the merged data still passes validateAppData.
    const id = ids.has(l.id) ? globalThis.crypto.randomUUID() : l.id;
    ids.add(id);
    doseLogs.push(id === l.id ? l : { ...l, id });
  }
  return { version: 1, medications: [...meds.values()], doseLogs };
}
