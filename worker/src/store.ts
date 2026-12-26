// The reminder store and scheduler: one SQLite-backed Durable Object holds every device's push
// subscription and reminder queue, and its alarm fires at the next due reminder.
import { DurableObject } from 'cloudflare:workers';
import { doseId, reminderText } from '../../shared/reminderText';
import type { PushDose } from '../../shared/types';
import {
  HttpError,
  MAX_DISMISSED,
  MAX_REMINDERS,
  asObject,
  bad,
  bodyLimitFor,
  parseDeviceId,
  parseOriginList,
  parseReminder,
  parseSubscription,
  readJson,
} from './validate';
import {
  MAX_PLAINTEXT,
  loadVapid,
  normaliseSubscriptionKeys,
  sendPush,
  type PushTarget,
  type SendResult,
  type VapidLoad,
  type VapidSigner,
} from './webpush';

export interface Env {
  PUSH_STORE: DurableObjectNamespace<PushStore>;
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  VAPID_SUBJECT?: string;
  ALLOWED_ORIGINS?: string;
  /** Dev/test only: exact origins accepted as push endpoints besides the real push services. */
  EXTRA_PUSH_ORIGINS?: string;
}

const DAY_MS = 86_400_000;
/** Same as server/index.ts: a reminder more than 15 minutes late is dropped, not sent. */
export const STALE_MS = 15 * 60_000;
/** First retry after a failed send (push service 4xx/5xx/network), like the old 20 s tick... */
export const RETRY_MS = 20_000;
/** ...then doubling up to this, so a failing endpoint costs a handful of tries before going stale. */
export const MAX_RETRY_MS = 5 * 60_000;
/** "Recently sent" dose ids are remembered for an hour so a late client sync can't re-queue them. */
export const SENT_TTL_MS = 3_600_000;
/** Per device, persisted (survives the object being evicted from memory). */
export const TEST_COOLDOWN_MS = 5_000;
/** All test pushes share a token bucket: a burst of this many, then one per TEST_REFILL_MS. */
export const TEST_BUCKET_SIZE = 10;
export const TEST_REFILL_MS = 60_000;
/**
 * Pushes per alarm run. Each is one subrequest (the free plan allows 50 per invocation) and
 * roughly 0.3-0.5 ms of CPU for the ECDH + HKDF + AES-GCM work (VAPID tokens are cached).
 * Leftovers re-arm the alarm immediately.
 */
export const BATCH_SIZE = 10;
/** Pushes in flight at once (Workers allow 6 simultaneous outbound connections). */
export const PUSH_CONCURRENCY = 6;
/** Bounds storage for this single-user deployment. When full, a new device evicts a stale one. */
export const MAX_DEVICES = 200;
/** A device with a successful delivery and activity within this long is never evicted. */
export const PROTECT_MS = 7 * 86_400_000;
/** No-op syncs refresh a device's "last seen" time at most this often (saves a row write). */
export const HEARTBEAT_MS = 3_600_000;
/** Push attempts per device per UTC day: devices that have received a push, and ones that haven't yet. */
export const DAILY_PUSHES = 120;
export const DAILY_PUSHES_UNPROVEN = 20;
/** Requests per client IP (IPv6: per /64) per window, by route kind. */
export const IP_WINDOW_MS = 10 * 60_000;
export const IP_LIMITS = { subscribe: 10, test: 6, write: 120 } as const;
const MAX_IP_KEYS = 5_000;
/**
 * Daily database budgets. The free plan allows 100,000 rows written and 5,000,000 rows read per UTC
 * day; past that the object can't start until midnight UTC, so every device's reminders would stop.
 * One unit is one row written or READS_PER_UNIT rows read. The API is unauthenticated, so devices
 * that aren't established (see ESTABLISHED_MS) share a pool of their own and can't use up the other
 * one. Both pools leave room for delivering what is already queued.
 */
export const READS_PER_UNIT = 50;
/** Requests from new devices, all together. */
export const NEW_POOL_UNITS = 30_000;
/** Requests from established devices, all together. */
export const ESTABLISHED_POOL_UNITS = 30_000;
/** Deliveries to new devices count towards their pool too, and stop here; established ones never stop. */
export const NEW_DELIVERY_CEILING = 40_000;
/**
 * Reminders stored for new devices, all together. Deleting a reminder is a row written too, perhaps
 * on a later day than it was paid for: this bounds what could be piled up and deleted in one day.
 */
export const MAX_NEW_ROWS = 10_000;
/** Any one device, and all new devices behind one address (in memory; the pools are persisted). */
export const DEVICE_UNITS = 15_000;
export const NEW_IP_UNITS = 15_000;
/**
 * Kept back in every budget for changes of at most SMALL_UNITS (logging a dose, a snooze, editing one
 * medication), so a used-up budget refuses large rewrites first.
 */
export const POOL_RESERVE = 3_000;
export const DEVICE_RESERVE = 1_000;
export const SMALL_UNITS = 250;
/** A device counts as established once it has received a push and was registered this long ago. */
export const ESTABLISHED_MS = 3 * DAY_MS;
/** A stored reminder: 3 rows (the table and two indexes), and 1 to delete it later. */
export const REMINDER_UNITS = 4;
/** A dose remembered as sent: 2 rows (the table and its index), and up to 2 to forget it later. */
const SENT_UNITS = 4;
/** Rescheduling a reminder: the row, and its old and new entry in both indexes. */
const RETRY_UNITS = 5;
/** What a changing request also writes: the device row and the alarm. */
const REQUEST_UNITS = 2;
/** A new device's row and its index, and the same again when it is removed. */
const REGISTER_UNITS = 4;
/** A test push: its bucket, and two updates of the device row. */
const TEST_UNITS = 3;
/** Saving the budget itself. */
const SAVE_UNITS = 1;
/** The cron watchdog re-arms an alarm that is missing or this overdue. */
export const ALARM_OVERDUE_MS = 2 * 60_000;
/** Alarm delay after an error, or while push is misconfigured. */
const BACKOFF_MS = 60_000;

type IpClass = keyof typeof IP_LIMITS;
type Pool = 'new' | 'established';

/** Units used this UTC day. */
interface Budget {
  day: number;
  /** Saved in `meta`. */
  pools: Record<Pool, number>;
  devices: Map<string, number>;
  ips: Map<string, number>;
}

export interface ReminderRow {
  device_id: string;
  id: string;
  med_id: string;
  at: number;
  /** Grouped reminder: JSON [[medId, at], ...] (2+ doses, earliest first); null for one dose. */
  doses: string | null;
  snoozed: number;
  orig_id: string | null;
  orig_at: number | null;
  [key: string]: SqlStorageValue;
}

interface DueRow extends ReminderRow {
  due_at: number;
  tries: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  rev: number;
  created_at: number;
  last_ok: number | null;
  day: number;
  day_sends: number;
}

interface DeviceRow {
  rev: number;
  endpoint: string;
  p256dh: string;
  auth: string;
  expiration: number | null;
  updated_at: number;
  created_at: number;
  last_ok: number | null;
  last_test: number | null;
  [key: string]: SqlStorageValue;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8' } });

const encodeDoses = (doses: PushDose[]): string => JSON.stringify(doses.map((d) => [d.medId, d.at]));

function decodeDoses(raw: string | null): PushDose[] | null {
  if (!raw) return null;
  try {
    const list = (JSON.parse(raw) as [string, number][]).map(([medId, at]) => ({ medId, at }));
    return list.length ? list : null;
  } catch {
    return null;
  }
}

/** The doses a queued reminder notifies about, with their ids (what "sent" and "dismissed" track). */
function membersOf(r: ReminderRow): Array<PushDose & { id: string }> {
  const doses = decodeDoses(r.doses);
  if (doses) return doses.map((d) => ({ ...d, id: doseId(d.medId, d.at) }));
  return [{ medId: r.med_id, at: r.orig_at ?? r.at, id: r.orig_id ?? r.id }];
}

const byteLength = (s: string) => new TextEncoder().encode(s).length;

/**
 * The push payload public/sw.js expects. Text is always the discreet wording for the number of
 * doses; whatever title/body the client sent is never stored or forwarded.
 */
export function payloadFor(deviceId: string, r: ReminderRow): string {
  const tag = r.orig_id ?? r.id;
  const doses = decodeDoses(r.doses);
  if (!doses) {
    const text = reminderText(1);
    const at = r.orig_at ?? r.at;
    const reminder = { id: tag, medId: r.med_id, at, ...text };
    return JSON.stringify({
      ...text,
      tag,
      data: { medId: r.med_id, scheduledFor: new Date(at).toISOString(), reminderId: tag, deviceId, reminder },
    });
  }
  const count = doses.length;
  const text = reminderText(count);
  const anchor = doses[0];
  const build = (list: PushDose[]) =>
    JSON.stringify({
      ...text,
      tag,
      count,
      data: {
        medId: anchor.medId,
        scheduledFor: new Date(anchor.at).toISOString(),
        reminderId: tag,
        deviceId,
        count,
        reminder: { id: tag, medId: anchor.medId, at: anchor.at, ...text, doses: list },
      },
    });
  // Validation bounds a group (20 doses, ids of at most 100 characters) to fit; if it somehow
  // doesn't, keep the count and send fewer doses for "Snooze" to carry (UTF-8 bytes, not UTF-16).
  let list = doses;
  let out = build(list);
  while (byteLength(out) > MAX_PLAINTEXT && list.length > 1) {
    list = list.slice(0, -1);
    out = build(list);
  }
  return out;
}

/** Rate-limit key for a client address: IPv4 as is, IPv6 by its /64 (one subscriber's block). */
export function ipKey(ip: string): string {
  const raw = ip.trim().toLowerCase();
  if (!raw.includes(':')) return raw;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(raw);
  if (mapped) return mapped[1];
  const [head, tail] = raw.split('::');
  const h = head ? head.split(':') : [];
  const t = tail !== undefined && tail !== '' ? tail.split(':') : [];
  const groups = tail === undefined ? h : [...h, ...new Array(Math.max(0, 8 - h.length - t.length)).fill('0'), ...t];
  return `${groups
    .slice(0, 4)
    .map((g) => g.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

/** Runs `fn` over `items` with at most `limit` in flight. `fn` must not throw. */
async function runPool<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.allSettled(lanes);
}

const poolOf = (d: { created_at: number; last_ok: number | null }, now: number): Pool =>
  d.last_ok !== null && now - d.created_at >= ESTABLISHED_MS ? 'established' : 'new';

/** Adds to a counter in `map`, forgetting the oldest counters when it is full. */
function addTo(map: Map<string, number>, key: string, units: number): void {
  const total = (map.get(key) ?? 0) + units;
  map.delete(key);
  for (const k of map.keys()) {
    if (map.size < MAX_IP_KEYS) break;
    map.delete(k);
  }
  map.set(key, total);
}

const retryDelay = (tries: number) => Math.min(RETRY_MS * 2 ** Math.min(tries, 10), MAX_RETRY_MS);

const ROUTE_CLASS: Record<string, IpClass> = {
  '/api/push/subscribe': 'subscribe',
  '/api/push/test': 'test',
  '/api/push/unsubscribe': 'write',
  '/api/push/reminders': 'write',
  '/api/push/snooze': 'write',
};

const DUE_COLUMNS = `r.device_id, r.id, r.med_id, r.at, r.doses, r.snoozed, r.orig_id, r.orig_at, r.due_at, r.tries,
  d.endpoint, d.p256dh, d.auth, d.rev, d.created_at, d.last_ok, d.day, d.day_sends`;

export class PushStore extends DurableObject<Env> {
  private sql: SqlStorage;
  private vapidLoad: Promise<VapidLoad> | null = null;
  private ticking = false;
  /** Set by a failing tick so requests that re-arm don't cut its backoff short (in memory only). */
  private backoffUntil = 0;
  private extraOrigins: Set<string>;
  /** Per-IP request counts. In memory: a flood keeps the object alive, and losing it only resets limits. */
  private ipHits = new Map<string, { n: number; start: number }>();
  private budgetState: Budget | null = null;
  /** For /api/health, which anyone can call at any rate: counting reads every device row. */
  private deviceCount: number | null = null;
  /** At least the number of reminders stored for new devices (counted again when it matters). */
  private newRows: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.extraOrigins = parseOriginList(env.EXTRA_PUSH_ORIGINS, 'EXTRA_PUSH_ORIGINS');
    this.ensureSchema();
  }

  /**
   * Creates the tables. Tables from the first version of this Worker (no `doses` / `created_at`
   * columns) are rebuilt: their devices simply re-register (the client re-subscribes on a 404).
   */
  ensureSchema(): void {
    const columns = (table: string) =>
      new Set(this.sql.exec<{ name: string }>(`SELECT name FROM pragma_table_info('${table}')`).toArray().map((c) => c.name));
    const reminderCols = columns('reminders');
    const deviceCols = columns('devices');
    if ((reminderCols.size && !reminderCols.has('doses')) || (deviceCols.size && !deviceCols.has('created_at'))) {
      console.warn('[push] old storage schema found; rebuilding (devices will re-register).');
      this.sql.exec('DROP TABLE IF EXISTS reminders; DROP TABLE IF EXISTS sent; DROP TABLE IF EXISTS devices;');
    }
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY,
        endpoint TEXT NOT NULL,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        expiration REAL,
        rev INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        last_ok INTEGER,
        last_test INTEGER,
        day INTEGER NOT NULL DEFAULT 0,
        day_sends INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS reminders (
        device_id TEXT NOT NULL,
        id TEXT NOT NULL,
        med_id TEXT NOT NULL,
        at INTEGER NOT NULL,
        doses TEXT,
        snoozed INTEGER NOT NULL DEFAULT 0,
        orig_id TEXT,
        orig_at INTEGER,
        due_at INTEGER NOT NULL,
        tries INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (device_id, id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS reminders_due ON reminders (due_at);
      CREATE INDEX IF NOT EXISTS reminders_device_due ON reminders (device_id, due_at);
      CREATE TABLE IF NOT EXISTS sent (
        device_id TEXT NOT NULL,
        id TEXT NOT NULL,
        at INTEGER NOT NULL,
        PRIMARY KEY (device_id, id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS sent_at ON sent (at);
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        num REAL NOT NULL,
        at INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
    // Leftovers of the retired temporary startup-log endpoint (Dec 2026). Both are no-ops once gone;
    // this can be deleted after it has run in production.
    this.sql.exec(`DROP TABLE IF EXISTS temp_boot_logs; DELETE FROM meta WHERE key = 'temp_boot_log_day';`);
  }

  // ---------- HTTP (called by the Worker for /api/* after CORS) ----------

  async fetch(request: Request): Promise<Response> {
    try {
      return await this.route(request);
    } catch (err) {
      if (err instanceof HttpError) return json({ error: err.message }, err.status);
      console.error('[push] unhandled error:', err);
      return json({ error: 'internal error' }, 500);
    }
  }

  private async route(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    const method = request.method;
    if (method === 'GET' && path === '/api/health') {
      const devices = (this.deviceCount ??= this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM devices').one().n);
      const v = await this.vapid();
      const time = new Date().toISOString();
      return v.ok
        ? json({ ok: true, devices, push: 'ready', time })
        : json({ ok: false, devices, push: 'misconfigured', problem: v.problem, time }, 503);
    }
    if (method === 'POST' && path in ROUTE_CLASS) {
      // Cloudflare sets CF-Connecting-IP on every request it receives (clients can't forge it).
      const ip = request.headers.get('CF-Connecting-IP');
      if (ip && !this.allowIp(ROUTE_CLASS[path], ip)) throw new HttpError(429, 'slow down');
      const body = await readJson(request, bodyLimitFor(path));
      switch (path) {
        case '/api/push/subscribe':
          return json(await this.subscribe(body, ip));
        case '/api/push/unsubscribe':
          return json(await this.unsubscribe(body));
        case '/api/push/reminders':
          return json(await this.setReminders(body, ip));
        case '/api/push/snooze':
          return json(await this.snooze(body, ip));
        case '/api/push/test':
          return json(await this.test(body));
      }
    }
    return json({ error: 'not found' }, 404);
  }

  /** Fixed-window counter per (route kind, client IP). */
  private allowIp(kind: IpClass, ip: string, now = Date.now()): boolean {
    const key = `${kind}|${ipKey(ip)}`;
    let entry = this.ipHits.get(key);
    if (!entry || now - entry.start >= IP_WINDOW_MS) {
      if (this.ipHits.size >= MAX_IP_KEYS) {
        for (const [k, e] of this.ipHits) if (now - e.start >= IP_WINDOW_MS) this.ipHits.delete(k);
        // Still full: forget the oldest windows (Maps iterate in insertion order).
        for (const k of this.ipHits.keys()) {
          if (this.ipHits.size < MAX_IP_KEYS) break;
          this.ipHits.delete(k);
        }
      }
      entry = { n: 0, start: now };
      this.ipHits.delete(key);
      this.ipHits.set(key, entry);
    }
    entry.n++;
    return entry.n <= IP_LIMITS[kind];
  }

  /** Test hook: forget everything counted in memory (as when the object restarts). */
  resetRateLimits(): void {
    this.ipHits.clear();
    this.budgetState = null;
    this.deviceCount = null;
    this.newRows = null;
  }

  // ---------- daily database budget ----------

  private budget(now: number): Budget {
    const day = Math.floor(now / DAY_MS);
    // Never back to an earlier day: work that started before midnight UTC counts towards the new one.
    if (this.budgetState && this.budgetState.day >= day) return this.budgetState;
    const load = (pool: Pool) =>
      this.sql.exec<{ num: number }>('SELECT num FROM meta WHERE key = ? AND at = ?', `units_${pool}`, day).toArray()[0]?.num ?? 0;
    this.budgetState = { day, pools: { new: load('new'), established: load('established') }, devices: new Map(), ips: new Map() };
    return this.budgetState;
  }

  /** Refuses (429) work that would take the device, its address or its pool past today's budget. */
  private requireBudget(pool: Pool, deviceId: string, ip: string | null, units: number, now: number): void {
    const b = this.budget(now);
    const small = units <= SMALL_UNITS;
    const own = small ? DEVICE_RESERVE : 0;
    const over =
      b.pools[pool] + units > (pool === 'new' ? NEW_POOL_UNITS : ESTABLISHED_POOL_UNITS) + (small ? POOL_RESERVE : 0) ||
      (b.devices.get(deviceId) ?? 0) + units > DEVICE_UNITS + own ||
      (pool === 'new' && ip !== null && (b.ips.get(ipKey(ip)) ?? 0) + units > NEW_IP_UNITS + own);
    if (!over) return;
    console.warn(`[push] ${deviceId.slice(0, 6)}… refused: over today's database budget (${pool} devices have used ${Math.round(b.pools[pool])}).`);
    throw new HttpError(429, 'daily limit reached');
  }

  /** Saved every time: an idle object can be evicted within seconds, and must not forget what was used. */
  private charge(pool: Pool, deviceId: string, ip: string | null, cost: number, now: number): void {
    const b = this.budget(now);
    const units = cost + SAVE_UNITS;
    b.pools[pool] += units;
    addTo(b.devices, deviceId, units);
    if (pool === 'new' && ip !== null) addTo(b.ips, ipKey(ip), units);
    this.sql.exec('INSERT OR REPLACE INTO meta (key, num, at) VALUES (?, ?, ?)', `units_${pool}`, b.pools[pool], b.day);
  }

  /**
   * Keeps new devices' stored reminders within MAX_NEW_ROWS when one of them adds `adding`. Over it,
   * devices that never received a push are dropped, largest queue first (their app registers again on
   * its next sync); if that isn't enough, the sync is refused.
   */
  private makeRoom(deviceId: string, ip: string | null, adding: number, now: number): void {
    if (this.newRows === null || this.newRows + adding > MAX_NEW_ROWS) {
      const cursor = this.sql.exec<{ device_id: string; last_ok: number | null; n: number }>(
        `SELECT d.device_id, d.last_ok, (SELECT COUNT(*) FROM reminders r WHERE r.device_id = d.device_id) AS n
         FROM devices d WHERE d.last_ok IS NULL OR d.created_at > ?`,
        now - ESTABLISHED_MS,
      );
      const queues = cursor.toArray();
      this.charge('new', deviceId, ip, cursor.rowsRead / READS_PER_UNIT, now);
      let total = queues.reduce((sum, q) => sum + q.n, 0);
      const victims = queues.filter((q) => q.last_ok === null && q.n > 0 && q.device_id !== deviceId).sort((a, b) => a.n - b.n);
      const droppable = victims.reduce((sum, q) => sum + q.n, 0);
      this.newRows = total;
      // Already over it (only possible with rows stored before this limit existed): refuse, because
      // dropping the whole excess at once could use up the day's quota. It shrinks as reminders pass.
      if (total > MAX_NEW_ROWS || total - droppable + adding > MAX_NEW_ROWS) throw new HttpError(429, 'daily limit reached');
      while (total + adding > MAX_NEW_ROWS) {
        const victim = victims.pop()!;
        console.warn(`[push] too many reminders stored for new devices; evicting ${victim.device_id.slice(0, 6)}… (never delivered).`);
        this.dropDevice(victim.device_id);
        total -= victim.n;
      }
      this.newRows = total;
    }
    this.newRows += adding;
  }

  /**
   * VAPID settings, validated once per object lifetime (a secret change restarts the object).
   * Misconfigured: no public key (503), health says so, nothing is sent and no device is dropped.
   */
  private vapid(): Promise<VapidLoad> {
    this.vapidLoad ??= loadVapid({
      publicKey: this.env.VAPID_PUBLIC_KEY,
      privateKey: this.env.VAPID_PRIVATE_KEY,
      subject: this.env.VAPID_SUBJECT,
    }).then((v) => {
      if (!v.ok) console.error(`[push] push is not configured, no reminders will be sent: ${v.problem}`);
      return v;
    });
    return this.vapidLoad;
  }

  private device(deviceId: string): DeviceRow | null {
    return (
      this.sql
        .exec<DeviceRow>(
          'SELECT rev, endpoint, p256dh, auth, expiration, updated_at, created_at, last_ok, last_test FROM devices WHERE device_id = ?',
          deviceId,
        )
        .toArray()[0] ?? null
    );
  }

  private deviceRev(deviceId: string): number | null {
    const row = this.sql.exec<{ rev: number }>('SELECT rev FROM devices WHERE device_id = ?', deviceId).toArray()[0];
    return row ? row.rev : null;
  }

  private requireDevice(deviceId: string): DeviceRow {
    const d = this.device(deviceId);
    if (!d) throw new HttpError(404, 'device not subscribed');
    return d;
  }

  private dropDevice(deviceId: string): void {
    this.ctx.storage.transactionSync(() => {
      const gone = this.sql.exec('DELETE FROM devices WHERE device_id = ?', deviceId);
      if (gone.rowsWritten) this.deviceCount = null;
      this.sql.exec('DELETE FROM reminders WHERE device_id = ?', deviceId);
      this.sql.exec('DELETE FROM sent WHERE device_id = ?', deviceId);
    });
  }

  /**
   * Makes room for a new device. /subscribe is unauthenticated, so a flood of fake devices must
   * not lock out real ones: evict a device that has never received a push (least recently seen
   * first), else one that has been inactive for PROTECT_MS. Devices that receive pushes and keep
   * syncing are never evicted; if every slot holds one, the new device is refused.
   */
  private evictForNewDevice(now: number): void {
    const victim = this.sql
      .exec<{ device_id: string; last_ok: number | null; seen: number }>(
        `SELECT device_id, last_ok, MAX(updated_at, COALESCE(last_ok, 0)) AS seen FROM devices
         ORDER BY (last_ok IS NOT NULL), seen LIMIT 1`,
      )
      .toArray()[0];
    if (!victim || (victim.last_ok !== null && now - victim.seen < PROTECT_MS)) throw new HttpError(503, 'server full');
    console.warn(`[push] device limit reached; evicting ${victim.device_id.slice(0, 6)}… (${victim.last_ok === null ? 'never delivered' : 'inactive'}).`);
    this.dropDevice(victim.device_id);
  }

  async subscribe(raw: unknown, ip: string | null = null) {
    const body = asObject(raw);
    const deviceId = parseDeviceId(body.deviceId);
    const sub = parseSubscription(body.subscription, this.extraOrigins);
    // Keys that can't encrypt would fail every send: refuse them now, stored normalised.
    const keys = (await normaliseSubscriptionKeys(sub.keys)) ?? bad('invalid subscription keys');
    const now = Date.now();
    const existing = this.device(deviceId);
    if (
      existing &&
      existing.endpoint === sub.endpoint &&
      existing.p256dh === keys.p256dh &&
      existing.auth === keys.auth &&
      existing.expiration === sub.expirationTime
    ) {
      // Same subscription again: nothing to write but a heartbeat.
      if (now - existing.updated_at >= HEARTBEAT_MS) {
        this.sql.exec('UPDATE devices SET updated_at = ? WHERE device_id = ?', now, deviceId);
      }
      return { ok: true };
    }
    let evicted = false;
    // An established device is never refused here: without its rotated subscription it would stop
    // getting reminders.
    const pool = existing ? poolOf(existing, now) : 'new';
    if (pool === 'new') this.requireBudget(pool, deviceId, ip, REGISTER_UNITS, now);
    if (!existing) {
      const n = this.sql.exec<{ n: number }>('SELECT COUNT(*) AS n FROM devices').one().n;
      if (n >= MAX_DEVICES) {
        // Reads every device a few times over, whether or not one can be evicted.
        this.charge(pool, deviceId, ip, (4 * n) / READS_PER_UNIT, now);
        this.evictForNewDevice(now);
        evicted = true;
      }
    }
    this.charge(pool, deviceId, ip, REGISTER_UNITS, now);
    if (!existing) this.deviceCount = null;
    // Existing reminders are kept (same as server/index.ts); `rev` changes so an in-flight send
    // to the old subscription can't remove the new one.
    this.sql.exec(
      `INSERT INTO devices (device_id, endpoint, p256dh, auth, expiration, rev, updated_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (device_id) DO UPDATE SET endpoint = excluded.endpoint, p256dh = excluded.p256dh,
         auth = excluded.auth, expiration = excluded.expiration, rev = excluded.rev, updated_at = excluded.updated_at`,
      deviceId,
      sub.endpoint,
      keys.p256dh,
      keys.auth,
      sub.expirationTime,
      (existing?.rev ?? 0) + 1,
      now,
      now,
    );
    if (evicted) await this.rearm();
    return { ok: true };
  }

  async unsubscribe(raw: unknown) {
    const deviceId = parseDeviceId(asObject(raw).deviceId);
    this.dropDevice(deviceId);
    await this.rearm();
    return { ok: true };
  }

  async setReminders(raw: unknown, ip: string | null = null) {
    const body = asObject(raw);
    const deviceId = parseDeviceId(body.deviceId);
    if (!Array.isArray(body.reminders)) return bad('reminders must be an array');
    if (body.reminders.length > MAX_REMINDERS) return bad(`at most ${MAX_REMINDERS} reminders`);
    const dismissed = new Set<string>(
      Array.isArray(body.dismissed)
        ? body.dismissed.filter((x): x is string => typeof x === 'string').slice(0, MAX_DISMISSED)
        : [],
    );
    const activeMedIds = Array.isArray(body.activeMedIds)
      ? body.activeMedIds.filter((x): x is string => typeof x === 'string').slice(0, MAX_REMINDERS)
      : null;
    // Same order as server/index.ts: an unknown device is a 404 (the client re-subscribes on it)
    // before any item is validated; a bad item then rejects the whole request untouched.
    const device = this.requireDevice(deviceId);
    const parsed = body.reminders.map(parseReminder);
    const now = Date.now();
    const pool = poolOf(device, now);
    if (!parsed.length && !activeMedIds?.length) {
      // Nothing to remind about (locked, signed out, no reminders left): clear the queue, snoozes
      // included. Always allowed. It touches only rows it deletes, which were paid for when stored.
      const cleared = this.sql.exec('DELETE FROM reminders WHERE device_id = ?', deviceId).rowsWritten > 0;
      if (cleared || now - device.updated_at >= HEARTBEAT_MS) {
        this.sql.exec('UPDATE devices SET updated_at = ? WHERE device_id = ?', now, deviceId);
      }
      if (cleared) await this.rearm();
      return { ok: true, count: 0 };
    }
    // Refused before reading anything once over budget.
    this.requireBudget(pool, deviceId, ip, 1, now);
    const sentRows = this.sql.exec<{ id: string }>(
      'SELECT id FROM sent WHERE device_id = ? AND at >= ?',
      deviceId,
      now - SENT_TTL_MS,
    );
    const sent = new Set(sentRows.toArray().map((r) => r.id));
    const storedRows = this.sql.exec<ReminderRow>(
      'SELECT device_id, id, med_id, at, doses, snoozed, orig_id, orig_at FROM reminders WHERE device_id = ?',
      deviceId,
    );
    const existing = new Map(storedRows.toArray().map((r) => [r.id, r]));
    // Charged even if the request is refused below: the rows have been read.
    this.charge(pool, deviceId, ip, (sentRows.rowsRead + storedRows.rowsRead) / READS_PER_UNIT, now);

    const row = (medId: string, at: number, id: string, doses: PushDose[] | null): ReminderRow => ({
      device_id: deviceId,
      id,
      med_id: medId,
      at,
      doses: doses && doses.length >= 2 ? encodeDoses(doses) : null,
      snoozed: 0,
      orig_id: null,
      orig_at: null,
    });
    const seen = new Set<string>();
    const next: ReminderRow[] = [];
    // Each dose is queued once, in the earliest reminder that has it (the app never sends it twice).
    // Otherwise delivering it could mean rewriting every other row it is in.
    const placed = new Set<string>();
    const unplaced = (d: PushDose) => {
      const id = doseId(d.medId, d.at);
      return !placed.has(id) && Boolean(placed.add(id));
    };
    parsed.sort((a, b) => a.at - b.at);
    for (const r of parsed) {
      // Row ids are always the anchor dose's id (what the app sends): "sent", "dismissed" and
      // stripDelivered all work on dose ids, so a client's own id or anchor is not trusted.
      let out: ReminderRow | null;
      if (!r.doses) {
        const id = doseId(r.medId, r.at);
        out = r.at <= now || sent.has(id) || !unplaced(r) ? null : row(r.medId, r.at, id, null);
      } else {
        // A group never re-notifies a dose already delivered (e.g. in an earlier, larger group):
        // those doses leave it, and what is left fires at its earliest remaining dose.
        const left = r.doses.filter((d) => d.at > now && !sent.has(doseId(d.medId, d.at)) && unplaced(d));
        const first = left[0];
        out = first ? row(first.medId, first.at, doseId(first.medId, first.at), left) : null;
      }
      if (!out || seen.has(out.id)) continue;
      seen.add(out.id);
      next.push(out);
    }
    // Snoozes are server-side only, and ordinary reminders that just became due (or are waiting for
    // a retry) are omitted from the client's future-only list. Keep each dose in both unless it was
    // handled in the app (dismissed), already delivered (for non-snoozes), or its medication no
    // longer has reminders (deleted, or notifications turned off).
    const activeMeds = new Set<string>(activeMedIds ?? []);
    for (const r of next) for (const m of membersOf(r)) activeMeds.add(m.medId);
    for (const s of existing.values()) {
      const isDueOrdinary = !s.snoozed && s.at <= now;
      if ((!s.snoozed && !isDueOrdinary) || s.at < now - STALE_MS || seen.has(s.id)) continue;
      const members = membersOf(s);
      const keep = members.filter(
        (m) => activeMeds.has(m.medId) && !dismissed.has(m.id) && (Boolean(s.snoozed) || (m.at <= now && !sent.has(m.id))),
      );
      if (!keep.length) continue;
      if (keep.length === members.length) {
        seen.add(s.id);
        next.push(s);
      } else if (s.snoozed) {
        const group = keep.length >= 2;
        seen.add(s.id);
        next.push({
          ...s,
          med_id: keep[0].medId,
          doses: group ? encodeDoses(keep) : null,
          orig_id: group ? s.orig_id : keep[0].id,
          orig_at: keep[0].at,
        });
      } else {
        const first = keep[0];
        const id = doseId(first.medId, first.at);
        if (seen.has(id)) continue;
        seen.add(id);
        next.push(row(first.medId, first.at, id, keep));
      }
    }
    next.sort((a, b) => a.at - b.at);
    const final = next.slice(0, MAX_REMINDERS);

    // Write only the difference: a typical sync changes a handful of rows, not all of them.
    const keepIds = new Set(final.map((r) => r.id));
    const removed = [...existing.keys()].filter((id) => !keepIds.has(id));
    const upserts = final.filter((r) => {
      const old = existing.get(r.id);
      // The same row keeps its due_at and tries (e.g. a pending retry).
      return !(
        old &&
        old.med_id === r.med_id &&
        old.at === r.at &&
        old.doses === r.doses &&
        old.snoozed === r.snoozed &&
        old.orig_id === r.orig_id &&
        old.orig_at === r.orig_at
      );
    });
    const changed = removed.length > 0 || upserts.length > 0;
    if (changed) {
      // Removing a row was paid for when it was stored. All or nothing: a refused sync leaves the
      // stored queue as it was, and the app uses its own reminders until a later sync succeeds.
      const units = upserts.length * REMINDER_UNITS + REQUEST_UNITS;
      if (upserts.length) this.requireBudget(pool, deviceId, ip, units, now);
      const added = final.length - existing.size;
      if (added > 0 && pool === 'new') this.makeRoom(deviceId, ip, added, now);
      this.charge(pool, deviceId, ip, units, now);
    }
    this.ctx.storage.transactionSync(() => {
      for (const id of removed) this.sql.exec('DELETE FROM reminders WHERE device_id = ? AND id = ?', deviceId, id);
      for (const r of upserts) {
        this.sql.exec(
          `INSERT OR REPLACE INTO reminders (device_id, id, med_id, at, doses, snoozed, orig_id, orig_at, due_at, tries)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
          deviceId,
          r.id,
          r.med_id,
          r.at,
          r.doses,
          r.snoozed,
          r.orig_id,
          r.orig_at,
          r.at,
        );
      }
      // "Last seen" (used to pick eviction victims): on a change, else at most once per HEARTBEAT_MS.
      if (changed || now - device.updated_at >= HEARTBEAT_MS) {
        this.sql.exec('UPDATE devices SET updated_at = ? WHERE device_id = ?', now, deviceId);
      }
    });
    if (changed) await this.rearm();
    return { ok: true, count: final.length };
  }

  async snooze(raw: unknown, ip: string | null = null) {
    const body = asObject(raw);
    const deviceId = parseDeviceId(body.deviceId);
    const reminder = parseReminder(body.reminder);
    const minutes = Number(body.minutes);
    if (!Number.isFinite(minutes) || minutes < 1 || minutes > 120) return bad('minutes must be between 1 and 120');
    const device = this.requireDevice(deviceId);
    const now = Date.now();
    const pool = poolOf(device, now);
    this.requireBudget(pool, deviceId, ip, REMINDER_UNITS + REQUEST_UNITS, now);
    const at = now + Math.round(minutes * 60_000);
    // One pending snooze per original reminder (for a group: the whole group): this one replaces it.
    const counted = this.sql.exec<{ n: number; same: number | null }>(
      'SELECT COUNT(*) AS n, SUM(snoozed = 1 AND orig_id = ?) AS same FROM reminders WHERE device_id = ?',
      reminder.id,
      deviceId,
    );
    const { n, same } = counted.one();
    // Twice the reads: the DELETE below looks through the same rows.
    this.charge(pool, deviceId, ip, REMINDER_UNITS + REQUEST_UNITS + (2 * counted.rowsRead) / READS_PER_UNIT, now);
    const added = same ? 0 : 1;
    if (n + added > MAX_REMINDERS) return bad('too many reminders');
    if (added && pool === 'new') this.makeRoom(deviceId, ip, added, now);
    this.ctx.storage.transactionSync(() => {
      this.sql.exec('DELETE FROM reminders WHERE device_id = ? AND snoozed = 1 AND orig_id = ?', deviceId, reminder.id);
      this.sql.exec(
        `INSERT OR REPLACE INTO reminders (device_id, id, med_id, at, doses, snoozed, orig_id, orig_at, due_at, tries)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, 0)`,
        deviceId,
        `${reminder.medId.slice(0, 40)}~snooze@${at}`,
        reminder.medId,
        at,
        reminder.doses ? encodeDoses(reminder.doses) : null,
        reminder.id,
        reminder.at,
        at,
      );
      this.sql.exec('UPDATE devices SET updated_at = ? WHERE device_id = ?', now, deviceId);
    });
    await this.rearm();
    return { ok: true, at };
  }

  async test(raw: unknown) {
    const deviceId = parseDeviceId(asObject(raw).deviceId);
    const device = this.requireDevice(deviceId);
    const v = await this.vapid();
    if (!v.ok) throw new HttpError(503, 'push not configured');
    const now = Date.now();
    if (device.last_test !== null && now - device.last_test < TEST_COOLDOWN_MS) throw new HttpError(429, 'slow down');
    if (!this.takeTestToken(now)) throw new HttpError(429, 'slow down');
    this.sql.exec('UPDATE devices SET last_test = ? WHERE device_id = ?', now, deviceId);
    this.charge(poolOf(device, now), deviceId, null, TEST_UNITS, now); // bounded by the shared bucket
    const result = await this.push(
      v.signer,
      deviceId,
      { endpoint: device.endpoint, keys: { p256dh: device.p256dh, auth: device.auth } },
      JSON.stringify({
        title: 'Dosely test',
        body: 'Notifications are working on this device.',
        tag: 'medtracker-test',
        data: { test: true, deviceId },
      }),
    );
    const sameDevice = this.deviceRev(deviceId) === device.rev;
    if (result === 'ok') {
      if (sameDevice) this.sql.exec('UPDATE devices SET last_ok = ? WHERE device_id = ?', Date.now(), deviceId);
      return { ok: true };
    }
    if (result === 'gone') {
      if (sameDevice) {
        this.dropDevice(deviceId);
        await this.rearm();
      }
      throw new HttpError(410, 'subscription expired');
    }
    throw new HttpError(502, 'push service rejected the message');
  }

  /** Global token bucket for test pushes (persisted), so rotating device ids can't spam pushes. */
  private takeTestToken(now: number): boolean {
    const row = this.sql.exec<{ num: number; at: number }>("SELECT num, at FROM meta WHERE key = 'test_bucket'").toArray()[0];
    const tokens = Math.min(TEST_BUCKET_SIZE, row ? row.num + Math.max(0, now - row.at) / TEST_REFILL_MS : TEST_BUCKET_SIZE);
    if (tokens < 1) return false;
    this.sql.exec("INSERT OR REPLACE INTO meta (key, num, at) VALUES ('test_bucket', ?, ?)", tokens - 1, now);
    return true;
  }

  private async push(signer: VapidSigner, deviceId: string, target: PushTarget, payload: string): Promise<SendResult> {
    const { result, status, detail } = await sendPush(signer, target, payload);
    const who = `${deviceId.slice(0, 6)}…`;
    const why = `${status || 'no response'}${detail ? `: ${detail}` : ''}`;
    if (result === 'gone') console.warn(`[push] ${who} subscription no longer valid (${why}); removing device.`);
    else if (result === 'drop') console.warn(`[push] ${who} message can't be sent (${why}); dropping it.`);
    else if (result === 'error') console.warn(`[push] send failed for ${who} (${why}); will retry.`);
    return result;
  }

  // ---------- scheduling ----------

  /**
   * Points the alarm at the earliest queued reminder, or clears it, writing only when that
   * changes (each setAlarm is a billed row write). `notBefore` keeps a failing tick from
   * re-firing in a tight loop; `force` re-sets an alarm that looks stuck.
   */
  async rearm(notBefore = Date.now(), force = false): Promise<void> {
    notBefore = Math.max(notBefore, this.backoffUntil);
    const next = this.sql.exec<{ t: number | null }>('SELECT MIN(due_at) AS t FROM reminders').one().t;
    const current = await this.ctx.storage.getAlarm();
    if (next === null) {
      if (current !== null) await this.ctx.storage.deleteAlarm();
      return;
    }
    const want = Math.max(next, notBefore);
    if (current === want && !force) return;
    await this.ctx.storage.setAlarm(want);
  }

  /** Called by the per-minute cron. Re-arms a lost or stuck alarm; normally reads one value. */
  async watchdog(): Promise<void> {
    const alarm = await this.ctx.storage.getAlarm();
    const now = Date.now();
    if (alarm !== null && alarm >= now - ALARM_OVERDUE_MS) return;
    await this.rearm(now, true); // nothing queued and no alarm: reads one index row, writes nothing
  }

  async alarm(): Promise<void> {
    await this.tick();
  }

  /**
   * Due reminders for one run (at most BATCH_SIZE). Normally just the earliest ones. With a
   * backlog, devices take turns (each one's earliest first, devices that have received pushes
   * before new ones), so one device with thousands of due reminders can't starve the others. Only
   * each device's first few are read, not the whole backlog.
   */
  private selectDue(now: number): { due: DueRow[]; read: number } {
    const headRows = this.sql.exec<DueRow>(
      `SELECT ${DUE_COLUMNS} FROM reminders r JOIN devices d ON d.device_id = r.device_id
       WHERE r.due_at <= ? ORDER BY r.due_at, r.device_id LIMIT ?`,
      now,
      BATCH_SIZE + 1,
    );
    const head = headRows.toArray();
    let read = headRows.rowsRead;
    if (head.length <= BATCH_SIZE) return { due: head, read };
    // One indexed query per device: a single windowed query reads every due row.
    const ids = this.sql.exec<{ device_id: string }>('SELECT device_id FROM devices').toArray();
    read += ids.length;
    const ranked = ids.flatMap(({ device_id }) => {
      const rows = this.sql.exec<DueRow>(
        `SELECT ${DUE_COLUMNS} FROM reminders r JOIN devices d ON d.device_id = r.device_id
         WHERE r.device_id = ? AND r.due_at <= ? ORDER BY r.due_at, r.id LIMIT ?`,
        device_id,
        now,
        BATCH_SIZE,
      );
      const list = rows.toArray().map((row, rank) => ({ row, rank }));
      read += rows.rowsRead;
      return list;
    });
    ranked.sort(
      (a, b) =>
        a.rank - b.rank ||
        Number(b.row.last_ok !== null) - Number(a.row.last_ok !== null) ||
        a.row.due_at - b.row.due_at ||
        (a.row.device_id < b.row.device_id ? -1 : 1),
    );
    return { due: ranked.slice(0, BATCH_SIZE).map((x) => x.row), read };
  }

  /**
   * Removes just-delivered doses from this device's other queued (non-snoozed) reminders: a row
   * left with no doses is deleted, a shrunken one fires at its earliest remaining dose. Call inside
   * a transaction. A row holding a dose is anchored at or before it, so only rows up to the latest
   * delivered dose are read.
   */
  private stripDelivered(deviceId: string, delivered: Array<PushDose & { id: string }>): { read: number; written: number } {
    const done = new Set(delivered.map((m) => m.id));
    const hi = Math.max(...delivered.map((m) => m.at));
    // due_at is `at`, or for a retry at most MAX_RETRY_MS from when it was set: bounding it too keeps
    // this on the index instead of reading the device's whole queue for every push.
    const cursor = this.sql.exec<ReminderRow>(
      'SELECT * FROM reminders WHERE device_id = ? AND snoozed = 0 AND at <= ? AND due_at <= ?',
      deviceId,
      hi,
      Math.max(hi, Date.now() + MAX_RETRY_MS),
    );
    const rows = cursor.toArray();
    let written = 0;
    for (const row of rows) {
      const members = membersOf(row);
      const left = members.filter((m) => !done.has(m.id));
      if (left.length === members.length) continue;
      this.sql.exec('DELETE FROM reminders WHERE device_id = ? AND id = ?', deviceId, row.id);
      const first = left[0];
      if (!first) continue;
      written += REMINDER_UNITS;
      this.sql.exec(
        `INSERT OR REPLACE INTO reminders (device_id, id, med_id, at, doses, snoozed, orig_id, orig_at, due_at, tries)
         VALUES (?, ?, ?, ?, ?, 0, NULL, NULL, ?, 0)`,
        deviceId,
        first.id,
        first.medId,
        first.at,
        left.length >= 2 ? encodeDoses(left) : null,
        first.at,
      );
    }
    return { read: cursor.rowsRead, written };
  }

  /** Sends one device's share of a run, in order, stopping if the subscription is gone. */
  private async sendForDevice(signer: VapidSigner, rows: DueRow[], now: number, share: number): Promise<void> {
    const d = rows[0];
    const deviceId = d.device_id;
    const today = Math.floor(now / DAY_MS);
    const used = d.day === today ? d.day_sends : 0;
    const cap = d.last_ok !== null ? DAILY_PUSHES : DAILY_PUSHES_UNPROVEN;
    if (used >= cap) {
      // Bounds what one device (e.g. a fake one with thousands of reminders) can cost per day.
      console.warn(`[push] ${deviceId.slice(0, 6)}… reached its daily limit of ${cap} pushes; dropping its due reminders.`);
      this.sql.exec('DELETE FROM reminders WHERE device_id = ? AND due_at <= ?', deviceId, now);
      return;
    }
    const pool = poolOf(d, now);
    if (pool === 'new' && this.budget(now).pools.new >= NEW_DELIVERY_CEILING) {
      // Something is flooding the server with new devices: keep what is left for established ones.
      console.warn(`[push] ${deviceId.slice(0, 6)}… new devices reached today's database budget; dropping its due reminders.`);
      this.sql.exec('DELETE FROM reminders WHERE device_id = ? AND due_at <= ?', deviceId, now);
      return;
    }
    let attempts = 0;
    let lastOk: number | null = null;
    // Counted as it goes and charged at the end, so accounting can't come between a push and
    // recording it. Starts with the device row and the alarm.
    let units = REQUEST_UNITS + share;
    for (const snap of rows) {
      // Over a limit now: the rest stay due, and the next run drops them.
      if (used + attempts >= cap) break;
      if (pool === 'new' && this.budget(now).pools.new + units >= NEW_DELIVERY_CEILING) break;
      // `rows` is a snapshot, and every push is awaited: a request (or this loop's own
      // stripDelivered) may have changed things since. Unsubscribed or re-subscribed: stop, and the
      // next run sends what is left to the current subscription.
      if (this.deviceRev(deviceId) !== d.rev) break;
      // Send the reminder as it is stored now; skip it if it was removed (e.g. dismissed, or already
      // delivered in another row) or rescheduled.
      const cur = this.sql
        .exec<ReminderRow & { due_at: number; tries: number }>(
          'SELECT device_id, id, med_id, at, doses, snoozed, orig_id, orig_at, due_at, tries FROM reminders WHERE device_id = ? AND id = ?',
          deviceId,
          snap.id,
        )
        .toArray()[0];
      if (!cur || cur.due_at > now) continue;
      if (cur.at < now - STALE_MS) {
        this.sql.exec('DELETE FROM reminders WHERE device_id = ? AND id = ?', deviceId, cur.id);
        continue;
      }
      const r: DueRow = { ...snap, ...cur };
      attempts++;
      const target = { endpoint: r.endpoint, keys: { p256dh: r.p256dh, auth: r.auth } };
      const result = await this.push(signer, deviceId, target, payloadFor(deviceId, r));
      // The device may have re-subscribed or unsubscribed while we awaited the push service.
      if (this.deviceRev(deviceId) !== d.rev) {
        // Unsubscribed: its rows are gone already. Re-subscribed (its queue is kept): whatever the
        // result, leave this reminder queued for the new subscription. The old one may no longer
        // reach the device, and for a medication reminder a rare duplicate (same tag, so it
        // replaces the first notification) is better than a missed dose.
        break;
      }
      if (result === 'ok') {
        lastOk = Date.now();
        const delivered = membersOf(r);
        this.ctx.storage.transactionSync(() => {
          // stripDelivered removes a non-snoozed row itself (or keeps, regrouped, any dose a sync
          // added to it in the meantime); a snoozed copy is removed here.
          if (r.snoozed) this.sql.exec('DELETE FROM reminders WHERE device_id = ? AND id = ?', deviceId, r.id);
          for (const m of delivered) {
            this.sql.exec('INSERT OR REPLACE INTO sent (device_id, id, at) VALUES (?, ?, ?)', deviceId, m.id, lastOk);
          }
          // A sync that ran while the push was in flight couldn't see these doses as sent yet, so it
          // may have re-queued them in a regrouped row (e.g. the group's later dose on its own).
          const strip = this.stripDelivered(deviceId, delivered);
          units += delivered.length * SENT_UNITS + strip.written + strip.read / READS_PER_UNIT;
        });
      } else if (result === 'gone') {
        this.dropDevice(deviceId);
        this.charge(pool, deviceId, null, units, Date.now());
        return; // skip the device's other reminders
      } else if (result === 'drop') {
        this.sql.exec('DELETE FROM reminders WHERE device_id = ? AND id = ?', deviceId, r.id);
      } else {
        // Kept and retried with backoff until it goes stale (server/index.ts retried every 20 s).
        this.sql.exec(
          'UPDATE reminders SET due_at = ?, tries = tries + 1 WHERE device_id = ? AND id = ? AND due_at <= ?',
          Date.now() + retryDelay(r.tries),
          deviceId,
          r.id,
          now,
        );
        units += RETRY_UNITS;
      }
    }
    this.sql.exec(
      'UPDATE devices SET day = ?, day_sends = ?, last_ok = COALESCE(?, last_ok) WHERE device_id = ? AND rev = ?',
      today,
      used + attempts,
      lastOk,
      deviceId,
      d.rev,
    );
    this.charge(pool, deviceId, null, units, Date.now());
  }

  /** Sends up to BATCH_SIZE due reminders, then re-arms for the rest. */
  async tick(): Promise<void> {
    // A tick already in flight re-arms when it ends.
    if (this.ticking) return;
    this.ticking = true;
    let backoff = 0;
    try {
      const now = Date.now();
      this.sql.exec('DELETE FROM sent WHERE at < ?', now - SENT_TTL_MS);
      // Stale reminders are dropped, not sent. due_at is never before `at`, so these all are, and
      // only they are read; one that went stale between retries is dropped in sendForDevice.
      this.sql.exec('DELETE FROM reminders WHERE due_at < ?', now - STALE_MS);
      const v = await this.vapid();
      if (!v.ok) {
        // Misconfigured (logged once): send nothing, drop nothing, check again later.
        backoff = BACKOFF_MS;
        return;
      }
      const { due, read } = this.selectDue(now);
      const byDevice = new Map<string, DueRow[]>();
      for (const r of due) {
        const list = byDevice.get(r.device_id);
        if (list) list.push(r);
        else byDevice.set(r.device_id, [r]);
      }
      // Each device in the run is charged its share of finding what was due.
      const share = byDevice.size ? read / byDevice.size / READS_PER_UNIT : 0;
      // Devices in parallel (bounded), each device's own reminders in order.
      await runPool([...byDevice.values()], PUSH_CONCURRENCY, async (rows) => {
        try {
          await this.sendForDevice(v.signer, rows, now, share);
        } catch (err) {
          console.error('[push] send error:', err);
          backoff = BACKOFF_MS;
        }
      });
      // Due rows without a device can't be sent (shouldn't exist: devices are dropped with their rows).
      if (due.length < BATCH_SIZE) {
        this.sql.exec('DELETE FROM reminders WHERE due_at <= ? AND device_id NOT IN (SELECT device_id FROM devices)', now);
      }
    } catch (err) {
      console.error('[push] scheduler error:', err);
      backoff = BACKOFF_MS;
    } finally {
      this.ticking = false;
      this.backoffUntil = backoff ? Date.now() + backoff : 0;
      try {
        // Leftovers from a full batch are due now, so the alarm fires again right away.
        await this.rearm();
      } catch (err) {
        console.error('[push] could not re-arm alarm:', err);
      }
    }
  }
}
