// Minimal upload-queue writer shared by store.ts (before sync.ts loads) and syncOps.ts.
// Kept tiny so importing it from store.ts stays well within the startup bundle budget.
import type { AppData, DoseLog } from '../../shared/types';
import { diffById } from './arrayDiff';

/** Month (UTC) of a scheduled time. */
export function logMonth(scheduledFor: string): string {
  const d = new Date(scheduledFor);
  return Number.isNaN(d.getTime()) ? 'unknown' : d.toISOString().slice(0, 7);
}

/** Dose logs are split by month and by medication into this many documents (Firestore caps a document at 1 MiB). */
const LOG_SHARDS = 32;

export function logShard(medId: string): string {
  let h = 0x811c9dc5; // FNV-1a
  for (let i = 0; i < medId.length; i++) {
    h ^= medId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return ((h >>> 0) % LOG_SHARDS).toString(36);
}

/** The cloud document a dose log belongs in, e.g. `2026-02~1f`. */
export function logDocId(log: Pick<DoseLog, 'medId' | 'scheduledFor'>): string {
  return `${logMonth(log.scheduledFor)}~${logShard(log.medId)}`;
}

/**
 * What a queued upload refers to: an item, not its contents.
 * `upsert`: edit only (missing locally is not a deletion). `del`: latest queued change is deletion.
 */
export type OpRef =
  | { kind: 'med'; id: string; upsert?: true; del?: true }
  | { kind: 'log'; id: string; doc: string; upsert?: true; del?: true };

/** An entry of the upload queue (see sync.ts). */
export interface QueuedOp {
  id: string;
  ref: OpRef;
  owner?: string;
}

/** Where an account's upload queue is kept: localStorage, shared by this device's tabs. */
export const queueKey = (uid: string) => `medtracker.syncq.${uid}`;

/** Durably append unowned queue entries for edits committed before sync.ts finishes importing. */
export function appendEarlyRefs(uid: string, prev: AppData, next: AppData): string[] {
  const refs: OpRef[] = [];
  const m = diffById(prev.medications, next.medications);
  for (const x of m.put) refs.push({ kind: 'med', id: x.id, upsert: true });
  for (const x of m.del) refs.push({ kind: 'med', id: x.id, del: true });
  const l = diffById(prev.doseLogs, next.doseLogs);
  for (const x of l.put) {
    const p = l.prior.get(x.id);
    if (p && logDocId(p) !== logDocId(x)) refs.push({ kind: 'log', id: x.id, doc: logDocId(p), del: true });
    refs.push({ kind: 'log', id: x.id, doc: logDocId(x), upsert: true });
  }
  for (const x of l.del) refs.push({ kind: 'log', id: x.id, doc: logDocId(x), del: true });
  if (!refs.length) return [];
  const key = queueKey(uid);
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    const list: unknown[] = Array.isArray(parsed) ? parsed : [];
    const ids = refs.map((ref) => {
      const id = crypto.randomUUID();
      list.push({ id, ref } satisfies QueuedOp);
      return id;
    });
    localStorage.setItem(key, JSON.stringify(list));
    return ids;
  } catch {
    return [];
  }
}
