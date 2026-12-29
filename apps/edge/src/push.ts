import type { Env } from "./env";
import { safeError } from "./safe-error";
import {
  encryptPush,
  type Keys,
  loadVapid,
  MAX_ENDPOINT,
  pushAddress,
  readKeys,
  sendPush,
  type Vapid,
} from "./webpush";

/** Browsers kept per person. A new one past this pushes the oldest out. */
export const MAX_SUBSCRIPTIONS = 20;
/** Waits before the second, third and fourth try at one message. After the fourth it is let go. */
export const PUSH_RETRY_MS = [30_000, 120_000, 600_000];
/** A message being sent is held this long, so a second run (the alarm) doesn't send it twice. */
const LEASE_MS = 60_000;
/** How long a reminder may be held by the push service (it is dropped when over an hour late anyway). */
export const REMINDER_TTL_S = 3600;
export const REQUEST_TTL_S = 86_400;
/** Join requests in the same space, and invitations to it, give a new notification at most this often. */
export const REQUEST_AGAIN_MS = 3_600_000;
/** Most messages waiting at once, for all browsers. */
const MAX_JOBS = 100;
/** A browser that is refused this many times in a row, for reasons that don't pass, is taken off. */
export const NEVER_LIMIT = 3;

/** The longest name of a time zone that is looked at. */
export const MAX_ZONE = 64;

/** What a notification says. Short, and about one thing. */
export type PushMessage = {
  k: "reminder" | "request" | "invitation" | "summary" | "message" | "reaction";
  title: string;
  body: string;
  /** A newer notification with the same tag replaces the older. */
  tag: string;
  spaceId: string;
  itemId?: string;
};

type Job = {
  id: number;
  endpoint: string;
  body: ArrayBuffer;
  ttl: number;
  urgency: "normal" | "high";
  tries: number;
  next_at: number;
  stop_at: number;
  /** A newer job with the same tag for the same browser takes this one's place. Null on jobs from before. */
  tag: string | null;
  /** What a job of news is about (JSON), worded and encrypted at each try. Null on a job stored encrypted. */
  news: string | null;
};

/**
 * One person's browsers and the messages on their way to them, kept in their UserHub. A subscription is a
 * browser's address at its push service and the keys to encrypt for it. A reminder or a request is stored already
 * encrypted, so nothing readable waits here, and is sent again (by the hub's alarm) for a short time when the service
 * didn't answer. News (messages and reactions) is stored as what it is about, never as text, and is worded and
 * encrypted again at every try (`fresh`), so a try never says what is no longer true. Each browser has its own job,
 * so one that fails is tried again alone. Without the VAPID secret nothing here does anything.
 */
export class PushBox {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    /** Called when the next waiting message may have changed, so the hub sets its alarm. */
    private readonly changed: () => Promise<void>,
    /** What a job of news says now, or null when nothing of it is to be told any more. Throws to try again later. */
    private readonly fresh: (news: unknown, now: number) => Promise<PushMessage | null> = async () => null,
  ) {}

  /** Made with the hub's other tables, also on a hub that already holds data. */
  tables() {
    const sql = this.ctx.storage.sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS push_subs (
      endpoint TEXT PRIMARY KEY,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      added INTEGER NOT NULL,
      -- Refusals in a row that can never work (a bad request, not allowed, too big, a redirect).
      never INTEGER NOT NULL DEFAULT 0
    )`);
    // A table made before the count of refusals existed gets it.
    const cols = sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('push_subs')").toArray();
    if (!cols.some((c) => c.name === "never"))
      sql.exec("ALTER TABLE push_subs ADD COLUMN never INTEGER NOT NULL DEFAULT 0");
    sql.exec(`CREATE TABLE IF NOT EXISTS push_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint TEXT NOT NULL,
      body BLOB NOT NULL,
      ttl INTEGER NOT NULL,
      urgency TEXT NOT NULL,
      tries INTEGER NOT NULL DEFAULT 0,
      next_at INTEGER NOT NULL,
      stop_at INTEGER NOT NULL,
      tag TEXT,
      news TEXT
    )`);
    // Jobs that waited in a table from before these were kept are sent as they were.
    const jobCols = sql.exec<{ name: string }>("SELECT name FROM pragma_table_info('push_jobs')").toArray();
    for (const col of ["tag", "news"])
      if (!jobCols.some((c) => c.name === col)) sql.exec(`ALTER TABLE push_jobs ADD COLUMN ${col} TEXT`);
    // The last time a join request in a space, or an invitation to it, was told, so asking again and again is one
    // notification an hour.
    sql.exec("CREATE TABLE IF NOT EXISTS push_asked (space_id TEXT PRIMARY KEY, at INTEGER NOT NULL)");
  }

  /** False on a hub whose tables haven't been made, and on one that counts password tries. */
  private ready(): boolean {
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'push_jobs'")
        .toArray().length > 0
    );
  }

  /** The VAPID key, or null when this environment has none: then nothing is offered and nothing is sent. */
  vapid(): Promise<Vapid | null> {
    return loadVapid(this.env.VAPID_PRIVATE_KEY);
  }

  /** Save this browser. False when there is no key here, or the address or keys are not acceptable. */
  async subscribe(endpoint: string, keys: Keys): Promise<boolean> {
    if (!(await this.vapid()) || !this.ready()) return false;
    if (!pushAddress(endpoint) || !readKeys(keys)) return false;
    const sql = this.ctx.storage.sql;
    sql.exec(
      `INSERT INTO push_subs (endpoint, p256dh, auth, added) VALUES (?, ?, ?, ?)
       ON CONFLICT (endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth, added = excluded.added,
         never = 0`,
      endpoint,
      keys.p256dh,
      keys.auth,
      Date.now(),
    );
    // Oldest out. The one saved just now is the newest, so it is never among them.
    const old = sql
      .exec<{ endpoint: string }>(
        "SELECT endpoint FROM push_subs ORDER BY added DESC, rowid DESC LIMIT -1 OFFSET ?",
        MAX_SUBSCRIPTIONS,
      )
      .toArray();
    for (const { endpoint: gone } of old) this.remove(gone);
    return true;
  }

  /** This browser no longer gets anything. Safe for an address that isn't here. */
  remove(endpoint: string) {
    if (!this.ready()) return;
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM push_subs WHERE endpoint = ?", endpoint);
    sql.exec("DELETE FROM push_jobs WHERE endpoint = ?", endpoint);
  }

  /** Pushes are possible here and this person has a browser to push to. */
  async active(): Promise<boolean> {
    return (
      Boolean(await this.vapid()) &&
      this.ready() &&
      this.ctx.storage.sql.exec("SELECT 1 FROM push_subs LIMIT 1").toArray().length > 0
    );
  }

  has(endpoint: string): boolean {
    return (
      this.ready() &&
      this.ctx.storage.sql.exec("SELECT 1 FROM push_subs WHERE endpoint = ?", endpoint).toArray().length > 0
    );
  }

  /** The account is being deleted. */
  erase() {
    if (!this.ready()) return;
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM push_subs");
    sql.exec("DELETE FROM push_jobs");
    sql.exec("DELETE FROM push_asked");
  }

  /** Whether a join request in this space, or an invitation to it, may be told now. Counts it as told when it may. */
  askedAgain(spaceId: string, now: number): boolean {
    if (!this.ready()) return false;
    const sql = this.ctx.storage.sql;
    const last = sql
      .exec<{ at: number }>("SELECT at FROM push_asked WHERE space_id = ?", spaceId)
      .toArray()[0]?.at;
    if (last !== undefined && now >= last && now - last < REQUEST_AGAIN_MS) return false;
    this.told(spaceId, now);
    return true;
  }

  /** News of this space is being told now, which starts its hour. */
  told(spaceId: string, now: number) {
    const sql = this.ctx.storage.sql;
    sql.exec("INSERT OR REPLACE INTO push_asked (space_id, at) VALUES (?, ?)", spaceId, now);
    // Old rows go, so the table only holds spaces asked about in the last hour.
    sql.exec("DELETE FROM push_asked WHERE at < ?", now - REQUEST_AGAIN_MS);
  }

  /**
   * Encrypt `msg` for every browser and queue it, and make sure an alarm is set to send it. Never waits for a push
   * service, so a request from a person is never held up by one. Does nothing without a key or a browser. `claim`
   * runs right before the message is queued, in the same step, so what it writes is saved together with the message
   * or not at all. If it returns false, nothing is queued. Returns whether anything was. With `news`, what is queued
   * is that (what it is about) and not `msg`, which is only looked at for its tag and kind. A job waiting for a browser
   * with the same tag is replaced, so an older notification can never come after a newer one.
   */
  async send(
    msg: PushMessage,
    ttl: number,
    now = Date.now(),
    claim?: () => boolean,
    news?: object,
  ): Promise<boolean> {
    const vapid = await this.vapid();
    if (!vapid || !this.ready()) return false;
    const sql = this.ctx.storage.sql;
    const subs = sql
      .exec<{ endpoint: string; p256dh: string; auth: string }>(
        "SELECT endpoint, p256dh, auth FROM push_subs",
      )
      .toArray();
    if (!subs.length) return false;
    const plain = new TextEncoder().encode(JSON.stringify(msg));
    const sealed: { endpoint: string; body: Uint8Array }[] = [];
    for (const sub of subs) {
      const body = news ? new Uint8Array(0) : await encryptPush(plain, sub).catch(() => null);
      if (body) sealed.push({ endpoint: sub.endpoint, body });
      // Keys that can't be used never can.
      else this.remove(sub.endpoint);
    }
    // From here to the last row nothing waits, so it is all one step. Jobs this one replaces leave room.
    const room =
      MAX_JOBS -
      sql.exec<{ n: number }>("SELECT count(*) AS n FROM push_jobs WHERE tag IS NOT ?", msg.tag).one().n;
    // Without those taken off while this waited.
    const ready = sealed.filter((s) => this.has(s.endpoint)).slice(0, Math.max(0, room));
    if (!ready.length || claim?.() === false) return false;
    for (const { endpoint, body } of ready) {
      sql.exec("DELETE FROM push_jobs WHERE endpoint = ? AND tag = ?", endpoint, msg.tag);
      sql.exec(
        "INSERT INTO push_jobs (endpoint, body, ttl, urgency, next_at, stop_at, tag, news) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        endpoint,
        body,
        ttl,
        msg.k === "reminder" ? "high" : "normal",
        now,
        now + ttl * 1000,
        msg.tag,
        news ? JSON.stringify(news) : null,
      );
    }
    // Before anything can be sent, so a hub that is evicted now still has its alarm.
    await this.changed();
    return true;
  }

  /** When the next waiting message is to be tried, or null. */
  nextAt(): number | null {
    if (!this.ready()) return null;
    return this.ctx.storage.sql.exec<{ at: number | null }>("SELECT MIN(next_at) AS at FROM push_jobs").one()
      .at;
  }

  /** Try every message that is due. Never throws. */
  async run(now = Date.now()): Promise<void> {
    if (!this.ready()) return;
    const sql = this.ctx.storage.sql;
    const vapid = await this.vapid();
    if (!vapid) {
      // The key was taken away: let go of everything waiting.
      sql.exec("DELETE FROM push_jobs");
      return;
    }
    const due = sql.exec<Job>("SELECT * FROM push_jobs WHERE next_at <= ? ORDER BY id", now).toArray();
    // Held first, so a second run (the alarm, while a send is under way) leaves these alone.
    for (const job of due) sql.exec("UPDATE push_jobs SET next_at = ? WHERE id = ?", now + LEASE_MS, job.id);
    // The alarm moves to when the lease ends first, so an object evicted mid-send still has one and tries again.
    if (due.length) await this.changed();
    // The jobs of one notification of news are worded once, and only when they are tried.
    const worded = new Map<string, Promise<PushMessage | null>>();
    const words = (news: string) => {
      let w = worded.get(news);
      if (!w) {
        w = this.fresh(JSON.parse(news), Date.now());
        // Each job that waits on it handles the failure.
        w.catch(() => undefined);
        worded.set(news, w);
      }
      return w;
    };
    await Promise.all(due.map((job) => this.attempt(vapid, job, now, words)));
    await this.changed();
  }

  /** The words of a job of news as they are now, encrypted for its browser. Null: nothing to tell. */
  private async seal(job: Job, words: (news: string) => Promise<PushMessage | null>) {
    const msg = await words(job.news!);
    if (!msg) return null;
    const sub = this.ctx.storage.sql
      .exec<{ endpoint: string; p256dh: string; auth: string }>(
        "SELECT endpoint, p256dh, auth FROM push_subs WHERE endpoint = ?",
        job.endpoint,
      )
      .toArray()[0];
    if (!sub) return null;
    const body = await encryptPush(new TextEncoder().encode(JSON.stringify(msg)), sub).catch(() => null);
    // Keys that can't be used never can.
    if (!body) this.remove(job.endpoint);
    return body;
  }

  private async attempt(
    vapid: Vapid,
    job: Job,
    now: number,
    words: (news: string) => Promise<PushMessage | null>,
  ) {
    const sql = this.ctx.storage.sql;
    const drop = () => sql.exec("DELETE FROM push_jobs WHERE id = ?", job.id);
    // The browser may have been taken off while this waited.
    if (!this.has(job.endpoint) || now > job.stop_at) return drop();
    let body: Uint8Array = new Uint8Array(job.body);
    if (job.news) {
      let sealed: Uint8Array | null;
      try {
        sealed = await this.seal(job, words);
      } catch (e) {
        console.error("message notice could not be asked", safeError(e));
        return this.again(job, job.tries);
      }
      if (!sealed) return drop();
      // Replaced by a newer one, or let go, while the rooms were asked.
      if (!sql.exec("SELECT 1 FROM push_jobs WHERE id = ?", job.id).toArray().length) return;
      body = sealed;
    }
    const outcome = await sendPush(vapid, job.endpoint, body, {
      ttl: job.ttl,
      urgency: job.urgency,
    });
    if (outcome.kind === "sent") {
      sql.exec("UPDATE push_subs SET never = 0 WHERE endpoint = ?", job.endpoint);
      return drop();
    }
    // The service says this browser is gone: so is its subscription, and with it everything waiting for it.
    if (outcome.kind === "gone") return this.remove(job.endpoint);
    // Only the kind of failure is said, never where or what.
    console.error("push failed", { status: outcome.status, tries: job.tries + 1 });
    if (outcome.kind === "never") {
      // Refused for good, again and again: this browser can't be reached, so it is let go with what waits for it.
      sql.exec("UPDATE push_subs SET never = never + 1 WHERE endpoint = ?", job.endpoint);
      const n = sql
        .exec<{ never: number }>("SELECT never FROM push_subs WHERE endpoint = ?", job.endpoint)
        .toArray()[0]?.never;
      if (n !== undefined && n >= NEVER_LIMIT) return this.remove(job.endpoint);
      return drop();
    }
    this.again(job, job.tries);
  }

  /** Tried again after the next wait, or let go after the last. Nothing happens to a job already gone. */
  private again(job: Job, tries: number) {
    const sql = this.ctx.storage.sql;
    const wait = PUSH_RETRY_MS[tries];
    const at = Date.now() + (wait ?? 0);
    if (wait === undefined || at > job.stop_at) sql.exec("DELETE FROM push_jobs WHERE id = ?", job.id);
    else sql.exec("UPDATE push_jobs SET tries = tries + 1, next_at = ? WHERE id = ?", at, job.id);
  }
}

/**
 * A subscription as a device sends it, or null. Where it points and the keys are checked when it is saved. The
 * device's time zone comes along (an older app sends none), and one that is no zone is left out.
 */
export function readSubscription(v: unknown): { endpoint: string; keys: Keys; zone?: string } | null {
  if (typeof v !== "object" || v === null) return null;
  const { endpoint, keys, zone } = v as {
    endpoint?: unknown;
    keys?: { p256dh?: unknown; auth?: unknown };
    zone?: unknown;
  };
  if (typeof endpoint !== "string" || endpoint.length > MAX_ENDPOINT) return null;
  if (typeof keys?.p256dh !== "string" || typeof keys.auth !== "string") return null;
  return {
    endpoint,
    keys: { p256dh: keys.p256dh, auth: keys.auth },
    ...(typeof zone === "string" && zone.length <= MAX_ZONE ? { zone } : {}),
  };
}

/** The words of a reminder: "Call the bank is due today 3:00 PM". Dates are as the person's zone sees them. */
export function reminderWords(
  item: { title: string; dueOn: string | null; dueTime: string | null },
  zone: string,
  now: number,
): { title: string; body: string } {
  const chars = [...item.title];
  const title = chars.length > 80 ? `${chars.slice(0, 79).join("").trimEnd()}…` : item.title;
  if (!item.dueOn) return { title: "Reminder", body: title };
  let today = item.dueOn;
  try {
    today = new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(now);
  } catch {
    // An unknown zone: the date is read as it stands.
  }
  const day = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86_400_000;
  const diff = day(item.dueOn) - day(today);
  const date = new Date(`${item.dueOn}T12:00:00Z`);
  const on = (o: Intl.DateTimeFormatOptions) => date.toLocaleDateString("en-US", { ...o, timeZone: "UTC" });
  const when =
    diff === 0
      ? "today"
      : diff === 1
        ? "tomorrow"
        : diff === -1
          ? "yesterday"
          : diff > 1 && diff < 7
            ? on({ weekday: "short" })
            : on({ month: "short", day: "numeric" });
  let time = "";
  if (item.dueTime) {
    const [h = 0, m = 0] = item.dueTime.split(":").map(Number);
    time = ` ${h % 12 === 0 ? 12 : h % 12}:${String(m).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
  }
  return { title: "Reminder", body: `${title} ${diff < 0 ? "was" : "is"} due ${when}${time}` };
}
