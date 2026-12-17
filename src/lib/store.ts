// Local, per-account persistence of medications and dose history (IndexedDB, see localDb.ts),
// shared live between this device's open tabs.
//
// An account with end-to-end encrypted sync is only loaded once it's unlocked on this device:
// until then (and while it's being checked whether it uses encryption) nothing of its data is
// read, shown, edited or used for reminders. See dataAccess().
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppData, DoseLog, DoseStatus, Medication } from '../../shared/types';
import {
  applyChanges,
  changesBetween,
  deleteAccount,
  hasChanges,
  isSealed,
  loadAccount,
  loadSealed,
  LocalCopyLockedError,
  localDbAvailable,
  replaceAccount,
  writeChanges,
  type Changes,
} from './localDb';
import { logsByMed, stampEdit, supplyOnHand, unitsPerDose } from './supply';
import { accountDeletedSince, checkDeletedElsewhere, deletionMark, holdSession, isAccountDeleted, isSigningOut, pendingWipes } from './session';
import { loadDeviceKey, type StoredKey } from './keyStore';
import { noteKeysLoaded, noteMedsLoaded, noteRuntimeEvent } from './bootTiming'; // TEMP_BOOT_LOG
import { encryptionMarker as readEncryptionMarker } from './encryptionMarker';
import type { SyncHandle, SyncStatus, UnlockedKey } from './sync';

/** Dose history is kept for a year (mirrors syncOps.LOG_RETENTION_MS without pulling syncOps into boot). */
const LOG_RETENTION_MS = 366 * 86_400_000;

/** One tab at a time loads, seals or unseals an account's local copy (mirrors localSeal.withLoadLock). */
function withLoadLock<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
  return locks ? locks.request(`medtracker-load-${userId}`, fn) : fn();
}

type SyncModule = typeof import('./sync');
let syncMod: SyncModule | null = null;
let syncModPromise: Promise<SyncModule> | null = null;
function loadSync(): Promise<SyncModule> {
  if (syncMod) return Promise.resolve(syncMod);
  syncModPromise ??= import('./sync').then(
    (m) => (syncMod = m),
    (e) => {
      syncModPromise = null;
      throw e;
    },
  );
  return syncModPromise;
}

/** Encryption marker for `uid`, deferring to ./sync once loaded so test mocks on ./sync still apply. */
function markerFor(uid: string): 'on' | 'off' | null {
  return syncMod ? syncMod.encryptionMarker(uid) : readEncryptionMarker(uid);
}

export const EMPTY_DATA: AppData = { version: 1, medications: [], doseLogs: [] };

export const MED_COLORS = ['#0f766e', '#2563eb', '#7c3aed', '#db2777', '#ea580c', '#ca8a04', '#16a34a', '#475569'];

export function newId(): string {
  return crypto.randomUUID();
}

// ---------- legacy localStorage copy (read once to migrate; also the fallback without IndexedDB) ----------

const legacyKey = (userId: string) => `medtracker.data.${userId}`;

function parseData(raw: string | null): AppData | null {
  try {
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AppData;
    if (parsed?.version !== 1 || !Array.isArray(parsed.medications) || !Array.isArray(parsed.doseLogs)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function readLegacy(userId: string): AppData | null {
  try {
    return parseData(localStorage.getItem(legacyKey(userId)));
  } catch {
    return null;
  }
}

function writeLegacy(userId: string, data: AppData): boolean {
  try {
    localStorage.setItem(legacyKey(userId), JSON.stringify(data));
    return true;
  } catch {
    return false;
  }
}

function removeLegacy(userId: string): void {
  try {
    localStorage.removeItem(legacyKey(userId));
  } catch {
    /* ignore */
  }
}

// ---------- cross-tab updates ----------

type TabMessage = { userId: string; from: string; changes: Changes } | { userId: string; from: string; cleared: true };

const tabId = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : String(Math.random());
let channel: BroadcastChannel | null | undefined;
function dataChannel(): BroadcastChannel | null {
  if (channel === undefined) channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel('medtracker-data');
  return channel;
}

interface LaunchSettled {
  data: AppData;
  persistent: boolean;
  unlockedKey?: StoredKey;
  /** Number of buffered cross-tab messages already folded into `data` by peekLaunchHydration. */
  appliedMessages?: number;
}

/** An account's launch preload started before React renders (see preloadLaunchData). */
let launchLoad: {
  userId: string;
  syncUid?: string;
  /** True when the account needed a stored device key before reading local data. */
  encrypted: boolean;
  ready: Promise<void>;
  /** In-flight stored-key read (reused by startSync so medtracker-keys isn't opened twice). */
  keyPromise: Promise<StoredKey | null> | null;
  /** True once the preload finished reading medtracker-keys and confirmed no key is stored here. */
  keyConfirmedMissing: boolean;
  /** Stored key resolved during preload (available even while loadForUser is still running). */
  unlockedKey: StoredKey | null;
  result: ReturnType<typeof loadForUser> | null;
  settled: LaunchSettled | null;
  /** Other tabs' edits that arrived before the app was listening for them. */
  messages: TabMessage[];
  /** Another tab touched this account's keys, signed out, or deleted it during preload. */
  invalidated: boolean;
  /** Discarded or aborted: any in-flight preload loadForUser should stop without writing. */
  discarded: boolean;
  /** Handed over to useAppData: do not start new preload work or mark preloadedAtLaunchUserId late. */
  taken: boolean;
  stop: () => void;
} | null = null;

/** Account whose launch preload hydrated the initial UI (used to defer background auth until after first paint). */
let preloadedAtLaunchUserId: string | null = null;

/** True when `userId` was hydrated from launch preload (false in unit tests and non-preloaded sessions). */
export function wasPreloadedAtLaunch(userId: string): boolean {
  return preloadedAtLaunchUserId === userId;
}

/**
 * Release any unused launch preload (e.g. App opened on SignInScreen or a different account than
 * main.tsx preloaded), closing its channels and dropping any plaintext/key references from memory.
 */
export function discardLaunchLoad(keepUserId?: string): void {
  const l = launchLoad;
  if (!l || (keepUserId && l.userId === keepUserId)) return;
  launchLoad = null;
  l.taken = true;
  l.discarded = true;
  l.invalidated = true;
  l.settled = null;
  l.messages.length = 0;
  l.stop();
  if (preloadedAtLaunchUserId === l.userId) preloadedAtLaunchUserId = null;
}

/**
 * Start loading an account's local data before React renders (from main.tsx), so React's very first
 * render paints medications directly instead of flashing "Checking cloud sync…" and "Loading…".
 *
 * Security invariant: for an encrypted (or unknown) Google account, reads the device key first and
 * NEVER reads `medtracker-data` unless a valid non-extractable device key is stored here.
 */
export function preloadLaunchData(userId: string, syncUid?: string): Promise<void> {
  if (launchLoad) return launchLoad.ready;
  const messages: TabMessage[] = [];
  const ch = dataChannel();
  const keyCh = syncUid && typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('medtracker-keys') : null;
  const marker = syncUid ? markerFor(syncUid) : 'off';
  const encrypted = Boolean(syncUid && marker !== 'off');
  const entry = {
    userId,
    syncUid,
    encrypted,
    ready: Promise.resolve(),
    keyPromise: null as Promise<StoredKey | null> | null,
    keyConfirmedMissing: false,
    unlockedKey: null as StoredKey | null,
    result: null as ReturnType<typeof loadForUser> | null,
    settled: null as LaunchSettled | null,
    messages,
    invalidated: false,
    discarded: false,
    taken: false,
    stop: () => {
      ch?.removeEventListener('message', onMessage);
      keyCh?.close();
    },
  };
  const onMessage = (e: MessageEvent<TabMessage>) => {
    const msg = e.data;
    if (msg && msg.userId === userId && msg.from !== tabId) messages.push(msg);
  };
  ch?.addEventListener('message', onMessage);
  keyCh?.addEventListener('message', (e: MessageEvent<{ uid?: string }>) => {
    const target = e.data?.uid;
    if (target === syncUid || target === '*') {
      entry.invalidated = true;
      entry.discarded = true;
      entry.settled = null;
      entry.messages.length = 0;
      if (preloadedAtLaunchUserId === userId) preloadedAtLaunchUserId = null;
    }
  });

  // Note: `taken` is intentionally NOT checked here so a guest or unencrypted Google preload that
  // is still in-flight when useAppData adopts `entry.result` finishes cleanly instead of aborting.
  const stillValid = () =>
    !entry.discarded &&
    !entry.invalidated &&
    !isSigningOut(userId) &&
    !isAccountDeleted(userId) &&
    !pendingWipes().includes(userId);

  if (!encrypted) {
    const result = loadForUser(userId, undefined, stillValid);
    entry.result = result;
    entry.ready = result
      .then((res) => {
        if (!entry.taken && stillValid()) {
          entry.settled = res;
          preloadedAtLaunchUserId = userId;
        }
      })
      .catch(() => {});
  } else {
    // Encrypted (or unknown) Google account: verify stored device key FIRST; never read data if locked.
    // Warm the medtracker-data IndexedDB connection in parallel (opens the handle only; reads ZERO
    // records) so cold mobile/low-end launches overlap the two IDB opens instead of serializing them.
    void localDbAvailable().catch(() => {});
    // On a cold page launch syncMod is null because no in-tab secureLocalCopy can have started yet;
    // once sync.ts has loaded in this tab, wait for any in-flight secureLocalCopy to finish first.
    const waitSettled = syncMod ? syncMod.localCopySettled(syncUid!) : Promise.resolve();
    const keyPromise = waitSettled.then(() => loadDeviceKey(syncUid!));
    entry.keyPromise = keyPromise;
    entry.ready = keyPromise
      .then((stored) => {
        noteKeysLoaded(); // TEMP_BOOT_LOG
        if (!stored) {
          entry.keyConfirmedMissing = true;
          return;
        }
        entry.unlockedKey = stored;
        if (entry.taken || !stillValid()) return;
        const unlocked = {
          uid: syncUid!,
          key: (): UnlockedKey | null => (stillValid() ? { key: stored.key, keyId: stored.keyId, stored: true } : null),
          wanted: stillValid,
        };
        const result = loadForUser(userId, unlocked, stillValid);
        entry.result = result;
        return result.then((res) => {
          if (!entry.taken && stillValid()) {
            entry.settled = { ...res, unlockedKey: stored };
            preloadedAtLaunchUserId = userId;
          }
        });
      })
      .catch(() => {});
  }
  launchLoad = entry;
  return entry.ready;
}

/** Non-destructive snapshot of a settled launch preload (StrictMode-safe for useState initializers). */
function peekLaunchHydration(userId: string, syncUid?: string): LaunchSettled | null {
  const l = launchLoad;
  if (!l || l.userId !== userId || l.syncUid !== syncUid || l.invalidated || !l.settled) return null;
  if (isSigningOut(userId) || isAccountDeleted(userId) || pendingWipes().includes(userId)) return null;
  let d = l.settled.data;
  const count = l.messages.length;
  for (let i = 0; i < count; i++) {
    const msg = l.messages[i]!;
    d = 'cleared' in msg ? EMPTY_DATA : applyChanges(d, msg.changes);
  }
  return { ...l.settled, data: d, appliedMessages: count };
}

/** True if an active launch preload for this account was invalidated by another tab meanwhile. */
function isLaunchInvalidated(userId: string, syncUid?: string): boolean {
  return Boolean(launchLoad && launchLoad.userId === userId && launchLoad.syncUid === syncUid && launchLoad.invalidated);
}

/** True if launch preload already checked medtracker-keys and confirmed no device key is stored. */
function isPreloadKeyMissing(userId: string, syncUid?: string): boolean {
  const l = launchLoad;
  return Boolean(l && l.userId === userId && l.syncUid === syncUid && !l.invalidated && l.keyConfirmedMissing);
}

/** Peek the in-flight key promise from launch preload so startSync doesn't open medtracker-keys twice. */
function peekLaunchKeyPromise(userId: string, syncUid?: string): Promise<StoredKey | null> | undefined {
  const l = launchLoad;
  if (!l || l.userId !== userId || l.syncUid !== syncUid || l.invalidated || !l.keyPromise) return undefined;
  return l.keyPromise;
}

/** The launch load, if it's for `userId` and still valid (taken once: later loads read again). */
function takeLaunchLoad(userId: string, syncUid?: string, expectedKeyId?: string): NonNullable<typeof launchLoad> | null {
  const l = launchLoad;
  launchLoad = null;
  if (l) {
    l.taken = true;
    l.stop();
  }
  if (!l || l.userId !== userId || l.syncUid !== syncUid || l.invalidated) {
    if (l) l.discarded = true;
    return null;
  }
  // An encrypted preload that hasn't settled yet can only be adopted if it already verified the
  // exact same device key and started loadForUser; otherwise discard so useAppData loads cleanly
  // with the sync handle's own key without duplicating loadForUser.
  if (l.encrypted && !l.settled) {
    if (l.result && l.unlockedKey && expectedKeyId && l.unlockedKey.keyId === expectedKeyId) {
      return l;
    }
    l.discarded = true;
    return null;
  }
  return l;
}

/** Remove an account's medications and dose history from this device (and its other tabs). */
export async function deleteLocalData(userId: string): Promise<void> {
  // Under the load lock: a load, lock or unlock of this device's copy that's under way in any tab
  // (they hold it) finishes first, so it can't write plaintext or an encrypted copy back afterwards.
  // Rejects if it couldn't be removed (it mustn't count as removed: it would come back), unless
  // IndexedDB can't be used here at all (nothing was stored there; see loadForUser).
  await withLoadLock(userId, async () => {
    removeLegacy(userId);
    try {
      await deleteAccount(userId);
    } catch (e) {
      if (await localDbAvailable()) throw e;
    }
  });
  dataChannel()?.postMessage({ userId, from: tabId, cleared: true } satisfies TabMessage);
}

function isOld(l: DoseLog, cutoff: number, cutoffIso: string) {
  const at = l.scheduledFor;
  // Times this app writes (toISOString) compare as text, without parsing a year of them on launch.
  return at.length === 24 && at[10] === 'T' && at[23] === 'Z' ? at < cutoffIso : Date.parse(at) < cutoff;
}

/** A load that's no longer wanted (closed, or sync stopped, meanwhile): nothing was loaded. */
class LoadAbandonedError extends Error {}

/**
 * Load an account's data: from IndexedDB, migrating the old localStorage copy the first time, and
 * taking over guest data when a signed-in account has none yet. Old dose history is dropped.
 * `unlocked`: the account is unlocked: `key()` is its key now (null once it isn't), to put back the
 * copy encrypted while it was locked; `wanted()`: this load is still wanted.
 *
 * Another tab may lock the copy (encrypt it, forgetting the key) before this load gets its turn.
 * Then it's not put back: this rejects with LocalCopyLockedError (or LoadAbandonedError, if it's no
 * longer wanted anyway) and loads nothing.
 */
async function loadForUser(
  userId: string,
  unlocked?: { uid: string; key: () => UnlockedKey | null; wanted: () => boolean },
  /** Still wanted (not signed out or deleted meanwhile): checked once it's this load's turn. */
  wanted: () => boolean = () => true,
): Promise<{ data: AppData; persistent: boolean }> {
  // Without a stored key to go by: whether the copy was already locked when this load began.
  const sealedBefore = unlocked && !unlocked.key()?.stored ? isSealed(userId).catch(() => true) : null;
  // Not while this account's copy is still being locked after a sign-out elsewhere.
  // (syncMod is null only during initial cold launch preload before sync.ts loads, when no in-tab
  // secureLocalCopy can exist; any live sync handle means syncMod is already populated.)
  if (unlocked && syncMod) await syncMod.localCopySettled(unlocked.uid);
  if (!(await localDbAvailable())) return { data: readLegacy(userId) ?? EMPTY_DATA, persistent: false };
  // One tab at a time per account, so two tabs opening together can't both migrate or adopt.
  return withLoadLock(userId, async () => {
    // Deleted (or signed out) while this waited: it's been cleared, nothing is written back (e.g.
    // a guest's data taken over into the deleted account).
    if (!wanted()) throw new LoadAbandonedError();
    if (unlocked) {
      // Locked in another tab while this waited its turn (it forgets the stored key, see
      // sync.ts secure and forgetKey; without one, the copy is newly marked encrypted), or no
      // longer wanted: then the copy stays encrypted.
      const k = unlocked.key();
      if (!k || !unlocked.wanted()) throw new LoadAbandonedError();
      const lockedSince = k.stored
        ? (await loadDeviceKey(unlocked.uid))?.keyId !== k.keyId
        : !(await sealedBefore) && (await isSealed(userId).catch(() => true));
      if (!unlocked.wanted() || unlocked.key()?.key !== k.key) throw new LoadAbandonedError();
      if (lockedSince) throw new LocalCopyLockedError();
      // First, so a guest's data is only taken over if the account really has none.
      // Common unlocked launch has no sealed copy and no sealed mark: skip importing localSeal.
      const [sealed, marked] = await Promise.all([
        loadSealed(userId, k.keyId).catch(() => undefined),
        isSealed(userId).catch(() => true),
      ]);
      if (sealed !== undefined || marked) {
        const { unsealLocal } = await import('./localSeal');
        await unsealLocal(userId, unlocked.uid, k.key, k.keyId).catch(() => {});
      }
    }
    return { data: await loadAndTidy(userId, wanted), persistent: true };
  });
}

/**
 * Whether an account's data may be loaded and shown on this device. Without cloud sync (a guest)
 * it always may. A synced account may once it's unlocked, or once the cloud has said it doesn't
 * use encryption (remembered, so that also works offline). An account seen to use encryption is
 * `locked` until unlocked; one whose settings haven't been seen yet is `checking`.
 */
export type DataAccess = 'open' | 'checking' | 'locked';

export function dataAccess(syncUid: string | undefined, status: SyncStatus | null): DataAccess {
  if (!syncUid) return 'open';
  const lock = status?.lock ?? 'checking';
  if (lock === 'unlocked') return 'open';
  if (lock === 'locked') return 'locked';
  const marker = markerFor(syncUid);
  // Encryption was on but its settings are gone from the cloud: set it up again first.
  if (lock === 'needs-setup') return marker === 'on' ? 'locked' : 'open';
  return marker === 'off' ? 'open' : 'checking';
}

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
  done: boolean;
}
function deferred(): Deferred {
  let resolve!: () => void;
  const d: Deferred = { promise: new Promise<void>((r) => (resolve = r)), resolve: () => {}, done: false };
  d.resolve = () => {
    d.done = true;
    resolve();
  };
  return d;
}

/** A recount at least this often keeps every dose since the count within the kept history. */
const RECOUNT_AFTER_MS = 330 * 86_400_000;

/**
 * This device has changes the cloud copy hasn't seen that aren't queued for upload: the next sync
 * merges this device's data in, instead of treating the cloud as up to date (signing out waits for that).
 */
function unmerge(userId: string): void {
  if (userId === 'guest') return;
  try {
    localStorage.removeItem(`medtracker.synced.${userId.replace(/^firebase:/, '')}`);
  } catch {
    /* ignore */
  }
}

async function loadAndTidy(userId: string, wanted: () => boolean = () => true): Promise<AppData> {
  let data = await loadAccount(userId);
  const empty = (d: AppData) => !d.medications.length && !d.doseLogs.length;
  // A localStorage copy: from an older version, or saved here while IndexedDB couldn't be used.
  const legacy = readLegacy(userId);
  if (legacy && !empty(legacy)) {
    if (empty(data)) {
      data = legacy;
    } else {
      const { mergeAppData } = await import('./mergeData');
      data = mergeAppData(data, legacy);
    }
    await replaceAccount(userId, data);
    unmerge(userId);
  }
  removeLegacy(userId);
  // (Not a guest's data that was deleted: what's left of it is being removed, see account.ts.)
  if (userId !== 'guest' && !data.medications.length && wanted() && !isAccountDeleted('guest')) {
    // Signed in on a device that was used as a guest: the guest data becomes this account's.
    const guest = await loadAccount('guest');
    const guestData = guest.medications.length ? guest : readLegacy('guest');
    if (guestData?.medications.length) {
      await replaceAccount(userId, guestData);
      await deleteAccount('guest');
      removeLegacy('guest');
      data = guestData;
      unmerge(userId); // the cloud copy doesn't have it (and a merge keeps the guest's dose history)
    }
  }
  const nowMs = Date.now();
  // Dropping old dose history must not change supply on hand (it's the count minus doses taken
  // since): recount medications whose count is nearly as old as the history kept.
  const medications = data.medications.map((m) =>
    typeof m.supplyRemaining === 'number' && m.supplyCountedAt && Date.parse(m.supplyCountedAt) < nowMs - RECOUNT_AFTER_MS
      ? stampEdit(m, { ...m, supplyRemaining: supplyOnHand(m, data.doseLogs) ?? 0, supplyCountedAt: new Date(nowMs).toISOString() })
      : m,
  );
  const medsChanged = medications.some((m, i) => m !== data.medications[i]);
  if (medsChanged) unmerge(userId); // recounted
  const cutoff = nowMs - LOG_RETENTION_MS;
  const cutoffIso = new Date(cutoff).toISOString();
  const doseLogs = data.doseLogs.some((l) => isOld(l, cutoff, cutoffIso))
    ? data.doseLogs.filter((l) => !isOld(l, cutoff, cutoffIso))
    : data.doseLogs;
  const next = { version: 1 as const, medications, doseLogs };
  // (Cloud copies of dropped logs are removed by sync; recounts sync as edits, see reconcile.)
  // Common launch path changes nothing: skip the O(N) diffById scan over all logs.
  if (medsChanged || doseLogs !== data.doseLogs) {
    await writeChanges(userId, changesBetween(data, next));
  }
  return next;
}

// ---------- edits ----------

/** Record (or change) the status of one scheduled dose. */
export function applyLogDose(d: AppData, medId: string, scheduledFor: string, status: DoseStatus): AppData {
  const med = d.medications.find((m) => m.id === medId);
  if (!med) return d;
  const existing = logsByMed(d.doseLogs).get(medId)?.find((l) => l.scheduledFor === scheduledFor);
  if (existing?.status === status) return d;
  const nowMs = Date.now();
  const tracks = typeof med.supplyRemaining === 'number';
  const log: DoseLog = {
    id: existing?.id ?? newId(),
    medId,
    scheduledFor,
    status,
    loggedAt: new Date(nowMs).toISOString(),
    // What it takes from supply is fixed now, so changing the dose size later doesn't rewrite history.
    ...(status === 'taken' && tracks ? { supplyDeducted: unitsPerDose(med) } : {}),
  };
  const doseLogs = existing ? d.doseLogs.map((l) => (l.id === existing.id ? log : l)) : [...d.doseLogs, log];
  return { ...d, medications: countedFromNow(d.medications, med, existing, nowMs), doseLogs };
}

/** Remove a dose's log (what it took from supply comes back). */
export function applyUndoDose(d: AppData, medId: string, scheduledFor: string): AppData {
  const existing = logsByMed(d.doseLogs).get(medId)?.find((l) => l.scheduledFor === scheduledFor);
  if (!existing) return d;
  const med = d.medications.find((m) => m.id === medId);
  return {
    ...d,
    doseLogs: d.doseLogs.filter((l) => l.id !== existing.id),
    medications: med ? countedFromNow(d.medications, med, existing, Date.now()) : d.medications,
  };
}

/**
 * A medication whose supply was counted by an older version (deducting doses from the count
 * itself) starts being tracked from its logs: the count as of just before now, with what the dose
 * being changed had deducted put back first.
 */
function countedFromNow(meds: Medication[], med: Medication, changed: DoseLog | undefined, nowMs: number): Medication[] {
  if (typeof med.supplyRemaining !== 'number' || med.supplyCountedAt) return meds;
  const restore = changed?.status === 'taken' ? (changed.supplyDeducted ?? 0) : 0;
  const counted = stampEdit(med, {
    ...med,
    // (An older version's count could be below zero; what was shown was none on hand.)
    supplyRemaining: Math.max(0, med.supplyRemaining) + restore,
    supplyCountedAt: new Date(nowMs - 1).toISOString(),
  });
  return meds.map((m) => (m.id === med.id ? counted : m));
}

/**
 * Save a medication. From the form, `supplyRemaining` is what the user sees as on hand and
 * `supplyShownAs` what the form showed when it opened: if the user changed it, it's a new count as
 * of now. Without `supplyShownAs` (other edits), the stored count passes through unchanged.
 */
export function applySaveMedication(d: AppData, med: Medication, supplyShownAs?: number): AppData {
  const prev = d.medications.find((m) => m.id === med.id);
  const nowMs = Date.now();
  const now = new Date(nowMs).toISOString();
  // Counted just before now, so a dose logged in the same millisecond still counts.
  const countedAt = new Date(nowMs - 1).toISOString();
  let next: Medication = { ...med };
  if (typeof med.supplyRemaining !== 'number') {
    delete next.supplyCountedAt;
  } else if (prev && typeof prev.supplyRemaining === 'number') {
    const unchanged =
      supplyShownAs !== undefined
        ? med.supplyRemaining === supplyShownAs
        : med.supplyRemaining === prev.supplyRemaining && med.supplyCountedAt === prev.supplyCountedAt;
    next = unchanged
      ? { ...next, supplyRemaining: prev.supplyRemaining, supplyCountedAt: prev.supplyCountedAt }
      : { ...next, supplyCountedAt: countedAt };
    if (!next.supplyCountedAt) delete next.supplyCountedAt;
  } else {
    next.supplyCountedAt = countedAt;
  }
  next = stampEdit(prev, next, now);
  return {
    ...d,
    medications: prev ? d.medications.map((m) => (m.id === med.id ? next : m)) : [...d.medications, next],
  };
}

/**
 * Data to import (a restored backup, or a merge with one): what differs from the current copy
 * counts as changed now, so it wins over older edits when synced; a medication deleted for good in
 * the cloud comes back under a new id (the old one stays deleted everywhere).
 */
export function prepareImport(current: AppData, incoming: AppData, deletedInCloud: (id: string) => boolean): AppData {
  const now = new Date().toISOString();
  const byId = new Map(current.medications.map((m) => [m.id, m]));
  const renamed = new Map<string, string>();
  const medications = incoming.medications.map((m) => {
    if (deletedInCloud(m.id)) {
      const id = newId();
      renamed.set(m.id, id);
      return stampEdit(undefined, { ...m, id }, now);
    }
    const prev = byId.get(m.id);
    if (prev && (prev === m || JSON.stringify(prev) === JSON.stringify(m))) return prev;
    return stampEdit(prev, m, now);
  });
  const doseLogs = renamed.size
    ? incoming.doseLogs.map((l) => (renamed.has(l.medId) ? { ...l, medId: renamed.get(l.medId)! } : l))
    : incoming.doseLogs;
  return { version: 1, medications, doseLogs };
}

/**
 * The signed-in account's data. Edits are saved to this device right away and shown in its other
 * tabs; when `syncUid` is given (a Google account) they're also synced to the cloud, and edits
 * from other devices arrive. Nothing is loaded (or can be edited) while `access` isn't open.
 * `mark`: the account's deletion mark when the app took it up (default: now); the session ends if
 * it's deleted since (see session.ts).
 */
export function useAppData(userId: string, syncUid?: string, onAccountDeleted?: () => void, mark?: string | null) {
  // Non-destructive read of launch preload (settled before mount in main.tsx): hydrates render #1
  // with real medications so there is zero "Checking cloud sync…" or "Loading…" flash.
  const [hydratedOnMount] = useState<LaunchSettled | null>(() => peekLaunchHydration(userId, syncUid));
  const [preloadConfirmedLocked] = useState(() => Boolean(syncUid && isPreloadKeyMissing(userId, syncUid)));
  const preloadKeyRef = useRef<Promise<StoredKey | null> | undefined>(undefined);
  if (preloadKeyRef.current === undefined && syncUid && !hydratedOnMount) {
    preloadKeyRef.current = peekLaunchKeyPromise(userId, syncUid);
  }
  const [data, setDataState] = useState<AppData>(() => hydratedOnMount?.data ?? EMPTY_DATA);
  const [loaded, setLoaded] = useState(() => Boolean(hydratedOnMount));
  const [saveError, setSaveError] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(() =>
    hydratedOnMount?.unlockedKey ? { state: 'connecting', lock: 'unlocked', cloudLoaded: false } : null,
  );
  /** The key is being forgotten here: closed while this device's copy is encrypted. */
  const [sealing, setSealing] = useState(false);
  /**
   * Forgetting the key here failed (this device's copy couldn't be encrypted), or another tab locked
   * it before this one heard: what happened, for the user (until dismissed).
   */
  const [lockError, setLockError] = useState<string | null>(null);
  /** Bumped to load this device's copy again (encrypting it failed, so it's shown again). */
  const [reloads, setReloads] = useState(0);
  const access: DataAccess = sealing ? 'locked' : dataAccess(syncUid, syncStatus);
  const open = access === 'open';
  /** Resolves once this device's copy is loaded (and while it stays loaded); sync waits for it. */
  const readyRef = useRef<Deferred | null>(null);
  if (!readyRef.current) {
    const d = deferred();
    if (hydratedOnMount) d.resolve();
    readyRef.current = d;
  }
  // The latest state, updated synchronously so each edit is diffed against what preceded it.
  const dataRef = useRef(data);
  const loadedRef = useRef(Boolean(hydratedOnMount));
  const persistentRef = useRef(hydratedOnMount?.persistent ?? true);
  /** False while still using the initial launch-hydrated snapshot; true after lock or explicit reload. */
  const needsLoadRef = useRef(!hydratedOnMount);
  /** A save failed: the next one writes everything, so nothing it missed is lost. */
  const dirtyRef = useRef(false);
  const syncRef = useRef<SyncHandle | null>(null);
  /** Edits committed on a hydrated Google launch before loadSync() resolves: handed to sync once it starts. */
  const pendingSyncPushesRef = useRef<Array<{ prev: AppData; next: AppData; saved: Promise<boolean> }>>([]);
  const [syncControls, setSyncControls] = useState<SyncHandle | null>(null);
  const onAccountDeletedRef = useRef(onAccountDeleted);
  onAccountDeletedRef.current = onAccountDeleted;
  /** Signed out (here or in another tab): nothing more is saved or synced, so the wipe stays wiped. */
  const endedRef = useRef(false);
  /** The account's deletion mark when this session started: a new one means it was deleted since. */
  // (The app's, when given: a deletion between its check and this one isn't taken as the start.)
  const [sessionMark] = useState(() => (mark !== undefined ? mark : deletionMark(userId)));
  /**
   * Signed out, or the account deleted since this session started (in any tab, told or not: a tab
   * that slept through it finds out here, before it saves anything). Ends the session if so.
   */
  const ended = useCallback(() => {
    if (endedRef.current) return true;
    if (!accountDeletedSince(userId, sessionMark)) return false;
    endedRef.current = true;
    // Stopped at once, not after the session's end below has waited for saves: whatever sync is in
    // the middle of (e.g. merging a snapshot) mustn't queue or keep anything for the deleted account.
    loadedRef.current = false;
    syncRef.current?.stop();
    checkDeletedElsewhere(); // ends this tab's session of it and tells the app
    return true;
  }, [userId, sessionMark]);
  const endedFnRef = useRef(ended);
  endedFnRef.current = ended;
  /** Settles once edits being saved now are saved and handed to sync (or refused). */
  const savingRef = useRef<Promise<unknown>>(Promise.resolve());

  /**
   * This device's copy was locked in another tab before this one heard (a save was refused, see
   * localDb storeSealed): stop using it here and say so. Nothing refused is queued for upload.
   */
  const lockedOutRef = useRef(false);
  const lockedOut = useCallback((edit: boolean) => {
    loadedRef.current = false;
    lockedOutRef.current = true; // (said until unlocked again)
    setLockError(
      edit
        ? "Dosely was locked in another tab, so your last change wasn't saved. Unlock to keep going."
        : 'Dosely was locked in another tab.',
    );
    syncRef.current?.lockedElsewhere();
  }, []);

  const show = useCallback((next: AppData) => {
    dataRef.current = next;
    setDataState(next);
  }, []);

  /**
   * Save to this device and tell its other tabs. Resolves false if it was refused because this
   * device's copy was locked in another tab meanwhile (nothing was saved; see lockedOut), else true
   * (saved, or failing to save is shown, and the next save writes everything).
   */
  const persist = useCallback(
    (prev: AppData, next: AppData, edit: boolean): Promise<boolean> => {
      if (ended()) return Promise.resolve(false);
      if (!persistentRef.current) {
        setSaveError(!writeLegacy(userId, next));
        return Promise.resolve(true);
      }
      const changes = changesBetween(prev, next);
      if (!hasChanges(changes)) return Promise.resolve(true);
      const full = dirtyRef.current;
      dirtyRef.current = false;
      const tell = () => dataChannel()?.postMessage({ userId, from: tabId, changes } satisfies TabMessage);
      return (full ? replaceAccount(userId, next) : writeChanges(userId, changes)).then(
        () => {
          setSaveError(false);
          tell();
          return true;
        },
        (e) => {
          if (e instanceof LocalCopyLockedError) {
            lockedOut(edit);
            return false;
          }
          dirtyRef.current = true;
          setSaveError(true);
          tell();
          return true;
        },
      );
    },
    [userId, lockedOut, ended],
  );

  /** Data from the cloud: show it and save it here. */
  const applyRemote = useCallback(
    (next: AppData) => {
      if (!loadedRef.current || ended()) return; // locked meanwhile (or signed out)
      const prev = dataRef.current;
      if (next === prev) return;
      show(next);
      void persist(prev, next, false);
    },
    [show, persist, ended],
  );

  /** A local edit: save it, show it, and hand the change to cloud sync. */
  const commit = useCallback(
    (fn: (d: AppData) => AppData) => {
      // Nothing to edit yet (loading, or locked), or signed out (or deleted, even if not told yet).
      if (!loadedRef.current || ended()) return;
      const prev = dataRef.current;
      const next = fn(prev);
      if (next === prev) return;
      show(next);
      // Queued for upload only once it's saved here (not at all if that's refused).
      const saved = persist(prev, next, true);
      if (syncRef.current) {
        syncRef.current.push(prev, next, saved);
      } else if (syncUid) {
        // Hydrated launch: sync.ts is still importing; hand over as soon as startSync returns.
        pendingSyncPushesRef.current.push({ prev, next, saved });
      }
      const handedOver = saved.then(() => {}); // (after sync has it, see push)
      savingRef.current = Promise.all([savingRef.current, handedOver]);
    },
    [show, persist, ended, syncUid],
  );

  // Cloud sync. Loaded lazily so guests never parse sync.ts, and returning Google accounts start
  // syncing right after local startup settles without competing with cold IndexedDB reads.
  useEffect(() => {
    if (endedRef.current) return;
    if (!syncUid) {
      setSyncStatus(null);
      setSyncControls(null);
      return;
    }
    let cancelled = false;
    let handle: SyncHandle | null = null;
    // Only pass the preloaded key while still in the initial non-reloaded mount and not invalidated.
    const initialKey =
      !needsLoadRef.current && hydratedOnMount?.unlockedKey && !isLaunchInvalidated(userId, syncUid)
        ? hydratedOnMount.unlockedKey
        : undefined;
    const preloadKey = !initialKey && !isLaunchInvalidated(userId, syncUid) ? preloadKeyRef.current : undefined;
    const deferConnect: boolean | 'when-open' =
      hydratedOnMount && (!hydratedOnMount.unlockedKey || initialKey)
        ? true
        : preloadConfirmedLocked
          ? false
          : 'when-open';
    // Bridge the medtracker-keys channel from mount until sync.startSync attaches its own listener,
    // because takeLaunchLoad() closes the preload channel on commit while loadSync() is still async.
    let keyChangedDuringImport = false;
    const bridgeKeyCh = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('medtracker-keys') : null;
    const onBridgeKey = (e: MessageEvent<{ uid?: string }>) => {
      const target = e.data?.uid;
      if (target === syncUid || target === '*') {
        keyChangedDuringImport = true;
        if (hydratedOnMount?.unlockedKey) {
          pendingSyncPushesRef.current = [];
          needsLoadRef.current = true;
          loadedRef.current = false;
          setLoaded(false);
          setSyncStatus(null);
          show(EMPTY_DATA);
          if (readyRef.current!.done) readyRef.current = deferred();
        }
      }
    };
    bridgeKeyCh?.addEventListener('message', onBridgeKey);
    const closeBridge = () => {
      bridgeKeyCh?.removeEventListener('message', onBridgeKey);
      bridgeKeyCh?.close();
    };
    void loadSync().then(
      (sync) => {
        if (cancelled || endedRef.current) {
          closeBridge();
          return;
        }
        // Re-check invalidation after the async import in case another tab locked/changed keys meanwhile.
        const invalidatedNow = keyChangedDuringImport || isLaunchInvalidated(userId, syncUid);
        const effectiveInitialKey = invalidatedNow ? undefined : initialKey;
        const effectivePreloadKey = invalidatedNow ? undefined : preloadKey;
        const effectiveDefer: boolean | 'when-open' = invalidatedNow
          ? 'when-open'
          : effectiveInitialKey
            ? true
            : deferConnect;
        if (invalidatedNow && hydratedOnMount?.unlockedKey) {
          pendingSyncPushesRef.current = [];
          needsLoadRef.current = true;
          loadedRef.current = false;
          setLoaded(false);
          setSyncStatus(null);
          show(EMPTY_DATA);
          if (readyRef.current!.done) readyRef.current = deferred();
        }
        // TEMP_BOOT_LOG START: restore `onStatus: setSyncStatus` after iOS diagnosis
        let lastSyncTag = '';
        handle = sync.startSync({
          uid: syncUid,
          getLocal: () => dataRef.current,
          applyRemote,
          onStatus: (s) => {
            const tag = s ? `${s.state}/${s.lock}${s.checkingLocalKey ? ':key' : ''}` : 'none';
            if (tag !== lastSyncTag) {
              lastSyncTag = tag;
              noteRuntimeEvent(`sync:${tag}`);
            }
            setSyncStatus(s);
          },
          // TEMP_BOOT_LOG END
          onAccountDeleted: () => onAccountDeletedRef.current?.(),
          // Signed out, or deleted in any tab (told or not): nothing more is queued, kept or uploaded.
          isEnded: () => endedFnRef.current(),
          localReady: () => readyRef.current!.promise,
          localHidden: () => !loadedRef.current,
          initialKey: effectiveInitialKey,
          preloadKey: effectivePreloadKey,
          deferConnect: effectiveDefer,
          sealLocal: async (key, keyId, { elsewhere = false, unless, onSealed } = {}) => {
            // Stop showing and saving the data first, so nothing readable is written back afterwards.
            loadedRef.current = false;
            setSealing(true);
            setLockError(null);
            lockedOutRef.current = false;
            try {
              // Without IndexedDB it can't be kept encrypted here: then only if the cloud has all of it
              // (it's removed, and comes back once unlocked).
              const { sealLocal } = await import('./localSeal');
              const sealed = await sealLocal(userId, syncUid, key, keyId, { unless, sealed: onSealed });
              if (!sealed && !(await sync.discardIfSynced(userId, syncUid))) {
                throw new Error("This device's copy can't be encrypted here.");
              }
            } catch (e) {
              // Nothing was changed: it stays unlocked (see forgetKey), so show the data again.
              setSealing(false);
              setReloads((n) => n + 1);
              if (!elsewhere) {
                setLockError(
                  "Dosely couldn't encrypt this device's copy of your data, so the key wasn't forgotten and this device is still unlocked. Try again, or sign out instead.",
                );
              }
              throw e;
            }
          },
        });
        // startSync has synchronously attached its own medtracker-keys listener: safe to close the bridge.
        closeBridge();
        syncRef.current = handle;
        const earlyPushes = pendingSyncPushesRef.current;
        if (earlyPushes.length) {
          pendingSyncPushesRef.current = [];
          if (!invalidatedNow) {
            for (const p of earlyPushes) handle.push(p.prev, p.next, p.saved);
          }
        }
        setSyncControls(handle);
      },
      () => {
        closeBridge();
        if (cancelled || endedRef.current) return;
        setSyncStatus((prev) => ({
          state: 'error',
          lock: prev?.lock === 'unlocked' ? 'unlocked' : 'checking',
          problem: 'connection',
          message: "Couldn't load cloud sync. Check your connection and reload the page.",
          cloudLoaded: false,
        }));
      },
    );
    return () => {
      cancelled = true;
      closeBridge();
      pendingSyncPushesRef.current = [];
      if (handle) {
        handle.stop();
        if (syncRef.current === handle) syncRef.current = null;
        setSyncControls((h) => (h === handle ? null : h));
      }
    };
  }, [userId, syncUid, applyRemote, hydratedOnMount, preloadConfirmedLocked, show]);

  // Done encrypting this device's copy: the lock (no longer unlocked) keeps it closed from here.
  const lock = syncStatus?.lock;
  useEffect(() => {
    if (lock !== 'unlocked') setSealing(false);
    else if (lockedOutRef.current) {
      // Unlocked again: "locked in another tab" no longer applies.
      lockedOutRef.current = false;
      setLockError(null);
    }
  }, [lock]);

  // Locked with a readable copy here and no key to encrypt it with (e.g. from before this was
  // done): remove it if the cloud has all of it. Unlocking brings it back.
  useEffect(() => {
    if (lock === 'locked' && syncUid && !endedRef.current) {
      void loadSync()
        .then((s) => s.discardIfSynced(userId, syncUid))
        .catch(() => {});
    }
  }, [lock, userId, syncUid]);

  // Load once open, and follow edits made in this device's other tabs. Closed (locked): the data
  // is dropped from memory.
  useEffect(() => {
    let cancelled = false;
    if (!open) {
      needsLoadRef.current = true;
      loadedRef.current = false;
      setLoaded(false);
      show(EMPTY_DATA);
      if (readyRef.current!.done) readyRef.current = deferred();
      return;
    }
    if (ended()) {
      needsLoadRef.current = true;
      loadedRef.current = false;
      setLoaded(false);
      show(EMPTY_DATA);
      return;
    }
    const ch = dataChannel();
    const onStorage = (e: StorageEvent) => {
      if (!persistentRef.current && loadedRef.current && (e.key === null || e.key === legacyKey(userId))) {
        show(readLegacy(userId) ?? EMPTY_DATA);
      }
    };

    // Already hydrated from launch preload (StrictMode-safe: cleanup + remount keeps the data without
    // flashing EMPTY_DATA or re-reading IndexedDB). A lock/unlock or reload flips needsLoadRef true.
    if (!needsLoadRef.current && hydratedOnMount && reloads === 0) {
      const wasInvalidated = isLaunchInvalidated(userId, syncUid);
      const preloaded = takeLaunchLoad(userId, syncUid);
      // If another tab touched keys / locked the account between render and effect, drop the
      // preloaded data and wait for startSync (which already started with checking/no key) to reload.
      if (wasInvalidated || (hydratedOnMount.unlockedKey && syncRef.current && !syncRef.current.dataKey())) {
        needsLoadRef.current = true;
        loadedRef.current = false;
        setLoaded(false);
        show(EMPTY_DATA);
        if (readyRef.current!.done) readyRef.current = deferred();
        // If this was an unencrypted account whose `open` stays true, bump reloads so it reloads fresh.
        if (!hydratedOnMount.unlockedKey) setReloads((n) => n + 1);
        return;
      }
      const deltaStart = hydratedOnMount.appliedMessages ?? 0;
      if (preloaded && preloaded.messages.length > deltaStart) {
        let d = dataRef.current;
        for (let i = deltaStart; i < preloaded.messages.length; i++) {
          const msg = preloaded.messages[i]!;
          d = 'cleared' in msg ? EMPTY_DATA : applyChanges(d, msg.changes);
        }
        if (d !== dataRef.current) show(d);
      }
      const onMessage = (e: MessageEvent<TabMessage>) => {
        const msg = e.data;
        if (!msg || msg.userId !== userId || msg.from === tabId) return;
        show('cleared' in msg ? EMPTY_DATA : applyChanges(dataRef.current, msg.changes));
      };
      ch?.addEventListener('message', onMessage);
      window.addEventListener('storage', onStorage);
      loadedRef.current = true;
      setLoaded(true);
      noteMedsLoaded(true); // TEMP_BOOT_LOG
      if (!readyRef.current!.done) readyRef.current!.resolve();
      syncRef.current?.localShown?.();
      return () => {
        cancelled = true;
        loadedRef.current = false;
        ch?.removeEventListener('message', onMessage);
        window.removeEventListener('storage', onStorage);
      };
    }

    loadedRef.current = false;
    setLoaded(false);
    show(EMPTY_DATA);
    const handle = syncUid ? syncRef.current : null;
    // Defense-in-depth: never read local data for an encrypted/unknown Google account without a key.
    if (syncUid && markerFor(syncUid) !== 'off' && !handle?.dataKey()) {
      if (readyRef.current!.done) readyRef.current = deferred();
      return;
    }
    /** Still unlocked, and this load still wanted (see loadForUser). */
    const wanted = () => !cancelled && !ended() && syncRef.current === handle;
    /** Messages from other tabs that arrive while loading: applied once loaded. */
    let early: TabMessage[] | null = [];
    const onMessage = (e: MessageEvent<TabMessage>) => {
      const msg = e.data;
      if (!msg || msg.userId !== userId || msg.from === tabId) return;
      if (early) return void early.push(msg);
      show('cleared' in msg ? EMPTY_DATA : applyChanges(dataRef.current, msg.changes));
    };
    ch?.addEventListener('message', onMessage);
    window.addEventListener('storage', onStorage);

    // Started before the app rendered (see preloadLaunchData), with the other tabs' edits it heard
    // about meanwhile: this effect's listener took over from its listener just now.
    const preloaded = takeLaunchLoad(userId, syncUid, handle?.dataKey()?.keyId);
    if (preloaded?.result) early.unshift(...preloaded.messages);
    (
      preloaded?.result ??
      loadForUser(
        userId,
        handle?.dataKey() && syncUid ? { uid: syncUid, key: () => handle.dataKey(), wanted } : undefined,
        () => !cancelled && !ended(),
      )
    )
      // Locked in another tab meanwhile: not kept readable elsewhere instead.
      .catch((e) =>
        e instanceof LoadAbandonedError
          ? undefined
          : e instanceof LocalCopyLockedError
            ? null
            : { data: readLegacy(userId) ?? EMPTY_DATA, persistent: false },
      )
      .then((result) => {
        if (cancelled || ended()) return;
        if (result === undefined) {
          // Given up because the key changed while it waited (still open): load again with this one.
          if (!endedRef.current && syncRef.current === handle && handle?.dataKey()) setReloads((n) => n + 1);
          return;
        }
        if (!result) return lockedOut(false);
        const { data: loadedData, persistent } = result;
        persistentRef.current = persistent;
        let d = loadedData;
        for (const msg of early ?? []) d = 'cleared' in msg ? EMPTY_DATA : applyChanges(d, msg.changes);
        early = null;
        show(d);
        loadedRef.current = true;
        setLoaded(true);
        noteMedsLoaded(false); // TEMP_BOOT_LOG
        readyRef.current!.resolve();
        // Shown again (e.g. encrypting it failed): edits queued while it was hidden go up now.
        syncRef.current?.localShown?.();
      });
    return () => {
      cancelled = true;
      loadedRef.current = false;
      ch?.removeEventListener('message', onMessage);
      window.removeEventListener('storage', onStorage);
    };
  }, [userId, syncUid, open, show, reloads, lockedOut, ended, hydratedOnMount]);

  // Fetch the sync code and open Firestore's cache early ONLY when launch preload already
  // confirmed this device has no stored key (genuinely locked). Otherwise sync.ts defers
  // Firebase/Firestore until local medications have loaded and painted.
  useEffect(() => {
    if (syncUid && !hydratedOnMount && preloadConfirmedLocked) {
      void loadSync()
        .then((s) => s.preloadSync())
        .catch(() => {});
    }
  }, [syncUid, hydratedOnMount, preloadConfirmedLocked]);

  // Signing out or deleting the account (in this tab or another) clears this device: stop saving
  // and syncing first, and let a load already under way finish, so nothing is written back
  // afterwards. Another tab is also deleting Firestore's offline cache, which waits for this tab's
  // copy to close. (Guests too: deleting a guest's data in another tab ends it here.)
  useEffect(() => {
    return holdSession(
      userId,
      async (elsewhere) => {
        endedRef.current = true;
        pendingSyncPushesRef.current = [];
        // Sync stops first: a snapshot it's in the middle of mustn't queue, keep or upload anything
        // while the saves below finish. (Edits being saved still reach the upload queue, see push.)
        syncRef.current?.stop();
        await savingRef.current.catch(() => {});
        await navigator.locks?.request(`medtracker-load-${userId}`, () => {}).catch(() => {});
        if (elsewhere) {
          // Nothing of it stays in memory here (this tab's own sign-out keeps it on screen till done).
          loadedRef.current = false;
          show(EMPTY_DATA);
          if (syncUid && syncMod) await syncMod.releaseSyncClient().catch(() => {});
        }
      },
      { mark: sessionMark },
    );
  }, [userId, syncUid, sessionMark, show]);


  const saveMedication = useCallback(
    (med: Medication, supplyShownAs?: number) => commit((d) => applySaveMedication(d, med, supplyShownAs)),
    [commit],
  );

  const deleteMedication = useCallback(
    (id: string) =>
      commit((d) => ({
        ...d,
        medications: d.medications.filter((m) => m.id !== id),
        doseLogs: d.doseLogs.filter((l) => l.medId !== id),
      })),
    [commit],
  );

  const logDose = useCallback(
    (medId: string, scheduledFor: string, status: DoseStatus) =>
      commit((d) => applyLogDose(d, medId, scheduledFor, status)),
    [commit],
  );

  const undoDose = useCallback(
    (medId: string, scheduledFor: string) => commit((d) => applyUndoDose(d, medId, scheduledFor)),
    [commit],
  );

  /** Imports count as local edits, so they sync too. */
  const replaceData = useCallback(
    (next: AppData) => commit((d) => prepareImport(d, next, (id) => syncRef.current?.deletedInCloud(id) ?? false)),
    [commit],
  );

  /** The latest data, including what arrived since the last render. */
  const getData = useCallback(() => dataRef.current, []);
  const dismissLockError = useCallback(() => setLockError(null), []);

  return {
    data,
    loaded,
    access,
    /** Being locked (the key forgotten here): this device's copy is being encrypted. */
    locking: sealing,
    lockError,
    dismissLockError,
    saveError,
    syncStatus,
    syncControls,
    saveMedication,
    deleteMedication,
    logDose,
    undoDose,
    replaceData,
    getData,
  };
}
