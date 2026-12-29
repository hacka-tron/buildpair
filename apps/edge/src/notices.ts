import { quietUntil } from "@buildpair/domain";
import { TimeOfDay } from "@buildpair/protocol";
import { z } from "zod";
import type { Env } from "./env";
import { blockedFor } from "./invitations";
import { type Gathered, isNew, NEWS_TTL_S, type News, type NewsRef, newsMessage, refOf } from "./news";
import { MAX_ZONE, type PushBox, type PushMessage, REQUEST_AGAIN_MS, REQUEST_TTL_S } from "./push";
import { reminderRetryDelay } from "./reminders";
import { safeError } from "./safe-error";

/** The most spaces one person can mute. */
export const MAX_MUTED = 500;
const WEEK_MS = 7 * 86_400_000;

const Kinds = {
  reminders: z.boolean(),
  messages: z.boolean(),
  /** Requests to join a space, and invitations to one. */
  requests: z.boolean(),
  highFives: z.boolean(),
};
/** What a person can choose to hear about. */
export type NoticeKind = keyof typeof Kinds;

const Settings = z.strictObject({ ...Kinds, quiet: z.boolean(), from: TimeOfDay, until: TimeOfDay });
export type NoticeSettings = z.infer<typeof Settings>;

/** What holds until a person chooses. The times are there for when they turn quiet hours on. Only their own choices are stored. */
export const DEFAULT_NOTICES: NoticeSettings = {
  reminders: true,
  messages: true,
  requests: true,
  highFives: false,
  quiet: false,
  from: "22:00",
  until: "07:00",
};

const Zone = z.string().min(1).max(MAX_ZONE).optional();
/** A change to the settings as a device sends it: only what changed, and the device's time zone. */
export const NoticeChange = z.strictObject({
  set: Settings.partial().refine((s) => Object.keys(s).length > 0),
  zone: Zone,
});
export const MuteChange = z.strictObject({
  spaceId: z.string().min(1).max(MAX_ZONE),
  muted: z.boolean(),
  zone: Zone,
});

/** What the app shows. */
export type NoticeState = { settings: NoticeSettings; muted: string[] };

/** What can wait for the end of quiet hours. Both are of the kind `requests`. */
export type HeldWhat = "request" | "invitation";
type Held = { what: HeldWhat; space_id: string; n: number; tries: number };
/** Something that still waits for an answer, with the name of its space. */
type Waiting = { what: HeldWhat; spaceId: string; name: string; n: number };

/**
 * What a waiting notification of news is about, in place of its text: the news of each space, and the requests and
 * invitations told with it after quiet hours (kind, space and count). Worded again at every try (`fresh`).
 */
export type NewsJob = { rows: NewsRef[]; held?: { w: HeldWhat; s: string; n: number }[] };

/**
 * One person's notification settings, kept in their UserHub, and what waits for the end of their quiet hours: the
 * kind, the space and a count, never a name or a text. `may` is the one place that says whether something is told.
 * When quiet ends is worked out anew every time from the settings and the time zone, never stored, so a change to
 * either moves it. Nobody else is ever told what is set here.
 */
export class Notices {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly push: PushBox,
    /** Whose hub this is, and the time zone their devices last named ("" until one has). */
    private readonly person: () => { user_id: string; zone: string } | undefined,
    /** Messages and reactions, which quiet hours hold too. */
    private readonly news: () => News,
  ) {}

  /** Made with the hub's other tables, also on a hub that already holds data. */
  tables() {
    const sql = this.ctx.storage.sql;
    sql.exec(
      "CREATE TABLE IF NOT EXISTS notice_settings (id INTEGER PRIMARY KEY CHECK (id = 1), chosen TEXT NOT NULL)",
    );
    sql.exec("CREATE TABLE IF NOT EXISTS notice_muted (space_id TEXT PRIMARY KEY)");
    sql.exec(`CREATE TABLE IF NOT EXISTS notice_held (
      what TEXT NOT NULL,
      space_id TEXT NOT NULL,
      n INTEGER NOT NULL,
      -- Not before this time, after a try that failed.
      next_at INTEGER NOT NULL DEFAULT 0,
      tries INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (what, space_id)
    )`);
  }

  /** False on a hub whose tables haven't been made, and on one that counts password tries. */
  private ready(): boolean {
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notice_held'")
        .toArray().length > 0
    );
  }

  private settings(): NoticeSettings {
    const row = this.ctx.storage.sql
      .exec<{ chosen: string }>("SELECT chosen FROM notice_settings")
      .toArray()[0];
    return { ...DEFAULT_NOTICES, ...(row ? (JSON.parse(row.chosen) as Partial<NoticeSettings>) : {}) };
  }

  private isMuted(spaceId: string): boolean {
    return (
      this.ctx.storage.sql.exec("SELECT 1 FROM notice_muted WHERE space_id = ?", spaceId).toArray().length > 0
    );
  }

  state(): NoticeState {
    return {
      settings: this.settings(),
      muted: this.ctx.storage.sql
        .exec<{ space_id: string }>("SELECT space_id FROM notice_muted ORDER BY space_id")
        .toArray()
        .map((r) => r.space_id),
    };
  }

  /** Save what changed. False when quiet hours would start and end at the same time, and then nothing is saved. */
  save(change: Partial<NoticeSettings>): boolean {
    const next = { ...this.settings(), ...change };
    if (next.from === next.until) return false;
    const sql = this.ctx.storage.sql;
    const row = sql.exec<{ chosen: string }>("SELECT chosen FROM notice_settings").toArray()[0];
    const chosen = { ...(row ? (JSON.parse(row.chosen) as object) : {}), ...change };
    sql.exec("INSERT OR REPLACE INTO notice_settings (id, chosen) VALUES (1, ?)", JSON.stringify(chosen));
    return true;
  }

  /** Mute a space or not. False when too many are muted already. */
  mute(spaceId: string, muted: boolean): boolean {
    const sql = this.ctx.storage.sql;
    if (!muted) sql.exec("DELETE FROM notice_muted WHERE space_id = ?", spaceId);
    else if (!this.isMuted(spaceId)) {
      if (sql.exec<{ n: number }>("SELECT count(*) AS n FROM notice_muted").one().n >= MAX_MUTED)
        return false;
      sql.exec("INSERT INTO notice_muted (space_id) VALUES (?)", spaceId);
    }
    return true;
  }

  /** They left this space, or were removed. */
  left(spaceId: string) {
    if (this.ready()) this.mute(spaceId, false);
  }

  /** Forget spaces they are no longer in, in case news of leaving one got lost. */
  keepOnly(spaceIds: string[]) {
    const mine = new Set(spaceIds);
    for (const id of this.state().muted) if (!mine.has(id)) this.mute(id, false);
  }

  /** The account is being deleted. */
  erase() {
    for (const t of ["notice_settings", "notice_muted", "notice_held"])
      this.ctx.storage.sql.exec(`DELETE FROM ${t}`);
  }

  /** When it stops being quiet, or null when it isn't quiet now. Without a known time zone it never is. */
  private quietEnd(now: number): number | null {
    const { quiet, from, until } = this.settings();
    const zone = this.person()?.zone;
    return quiet && zone ? quietUntil(now, from, until, zone) : null;
  }

  /**
   * The one question before anything is told: may this kind, from this space, be told now, is it held until quiet
   * hours end, or is it not told at all? Reminders are never held, since the person picked their time. Muting a space
   * is about what is said and done in it, so requests to join it still come.
   */
  may(kind: NoticeKind, spaceId: string, now: number): "now" | "held" | "never" {
    if (!this.settings()[kind]) return "never";
    if ((kind === "messages" || kind === "highFives") && this.isMuted(spaceId)) return "never";
    return kind !== "reminders" && this.quietEnd(now) !== null ? "held" : "now";
  }

  /** Keep one for the end of quiet hours. The caller sets the hub's alarm. */
  hold(what: HeldWhat, spaceId: string) {
    this.ctx.storage.sql.exec(
      "INSERT INTO notice_held (what, space_id, n) VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET n = n + 1",
      what,
      spaceId,
    );
  }

  /** From when each held row may be told: after a failed try, and an hour after its space was last told. */
  private static readonly FROM = `max(h.next_at, coalesce(a.at + ${REQUEST_AGAIN_MS}, 0))`;
  private static readonly ROWS = "notice_held h LEFT JOIN push_asked a ON a.space_id = h.space_id";

  /** When the hub next has to look at what is held, or null when nothing is. */
  nextAt(now = Date.now()): number | null {
    if (!this.ready()) return null;
    const { at } = this.ctx.storage.sql
      .exec<{ at: number | null }>(`SELECT min(${Notices.FROM}) AS at FROM ${Notices.ROWS}`)
      .one();
    // Messages don't wait for the hour of join requests, and requests don't wait for messages.
    const times = [at, this.news().heldAt()].filter((t): t is number => t !== null);
    return times.length ? Math.max(Math.min(...times), this.quietEnd(now) ?? now) : null;
  }

  /**
   * The hub's alarm: when it isn't quiet (any more), tell what still waits as one notification, join requests,
   * invitations, messages and reactions together. Never throws.
   */
  async run(now = Date.now()): Promise<void> {
    if (!this.ready() || this.quietEnd(now) !== null) return;
    const news = this.news();
    let held = this.ctx.storage.sql
      .exec<Held>(`SELECT h.* FROM ${Notices.ROWS} WHERE ${Notices.FROM} <= ? ORDER BY h.rowid`, now)
      .toArray();
    const waiting = news.dueHeld(now);
    if (!held.length && !waiting.length) return;
    const userId = this.person()?.user_id;
    // No browser left to tell.
    if (!userId || !(await this.push.active())) {
      this.done(held);
      return news.forget();
    }
    let tell: Waiting[] = [];
    // Switched off meanwhile.
    if (held.length && !this.settings().requests) {
      this.done(held);
      held = [];
    }
    if (held.length) {
      try {
        const open = await stillWaiting(this.env, userId, now);
        tell = held.flatMap((h) => {
          const still = open.find((o) => o.what === h.what && o.spaceId === h.space_id);
          return still ? [{ ...still, n: Math.min(h.n, still.n) }] : [];
        });
      } catch (e) {
        console.error("held notices could not be checked", safeError(e));
        this.later(held, now);
        held = [];
      }
      if (held.length && !tell.length) {
        this.done(held);
        held = [];
      }
    }
    const told: Gathered[] = [];
    for (const g of waiting.length ? await news.gather(waiting, now) : [])
      if (isNew(g, g.row.told_to) && newsMessage(g.row.kind, g.row.space_id, g.words)) told.push(g);
      // Nothing left to say there: it waits for more.
      else news.settle([g], Date.now(), false);
    if (!tell.length && !told.length) return;
    // What leaves the lists goes in the same step as the message is queued, so it is neither lost nor told twice. A
    // change to the settings, a space read, or quiet hours that began while the database and the rooms were asked
    // count too, so the claim is judged at its own moment. With news in it, what is queued is what it is about, and
    // it is worded again at every try. Requests and invitations alone are queued as before.
    const sent = await this.push.send(
      awayMessage(tell, told),
      tell.length ? REQUEST_TTL_S : NEWS_TTL_S,
      now,
      () => {
        const at = Date.now();
        if (held.some((h) => this.may("requests", h.space_id, at) !== "now")) return false;
        if (told.length && !news.claim(told, at, true)) return false;
        this.done(held);
        for (const t of tell) this.push.told(t.spaceId, at);
        return true;
      },
      told.length
        ? ({
            rows: told.map(refOf),
            held: tell.map((t) => ({ w: t.what, s: t.spaceId, n: t.n })),
          } satisfies NewsJob)
        : undefined,
    );
    if (sent) return;
    this.later(held, now);
    for (const g of told) news.later(g.row, now);
  }

  /**
   * What a waiting notification of news says now, at one of its tries: only the news still to be told (`recheck`),
   * and the requests and invitations with it that still wait, by the same rules as after quiet hours. Null when
   * nothing is left. Throws when D1 or a room can't be asked.
   */
  async fresh(job: NewsJob, now: number): Promise<PushMessage | null> {
    const userId = this.person()?.user_id;
    if (!userId || !this.ready()) return null;
    const held = (job.held ?? []).filter((h) => this.may("requests", h.s, now) === "now");
    let tell: Waiting[] = [];
    if (held.length) {
      const open = await stillWaiting(this.env, userId, now);
      tell = held.flatMap((h) => {
        const still = open.find((o) => o.what === h.w && o.spaceId === h.s);
        return still ? [{ ...still, n: Math.min(h.n, still.n) }] : [];
      });
    }
    // The rooms last, so what they say is the newest, and then what may have changed while anything was asked.
    const told = await this.news().recheck(job.rows, now);
    tell = tell.filter((t) => this.may("requests", t.spaceId, Date.now()) === "now");
    if (!tell.length && !told.length) return null;
    return awayMessage(tell, told);
  }

  /** These are dealt with. One more that came for the same space meanwhile stays. */
  private done(held: Held[]) {
    const sql = this.ctx.storage.sql;
    for (const h of held)
      sql.exec("UPDATE notice_held SET n = n - ? WHERE what = ? AND space_id = ?", h.n, h.what, h.space_id);
    sql.exec("DELETE FROM notice_held WHERE n <= 0");
  }

  private later(held: Held[], now: number) {
    for (const h of held)
      this.ctx.storage.sql.exec(
        "UPDATE notice_held SET tries = tries + 1, next_at = ? WHERE what = ? AND space_id = ?",
        now + reminderRetryDelay(h.tries + 1),
        h.what,
        h.space_id,
      );
  }
}

/**
 * The requests to join this person's spaces that nobody answered yet, and the open invitations that reach them, by
 * the same rules as the lists in the app: a week at most, not from anyone blocked, not for an archived space.
 */
async function stillWaiting(env: Env, userId: string, now: number): Promise<Waiting[]> {
  const requests = env.DB.prepare(
    `SELECT 'request' AS what, spaces.id AS spaceId, spaces.name AS name, count(*) AS n
     FROM join_requests JOIN spaces ON spaces.id = join_requests.space_id
     WHERE spaces.owner_id = ?1 AND spaces.archived IS NOT 1 AND join_requests.created_at > ?2
       AND NOT EXISTS (SELECT 1 FROM blocks WHERE blocker_id = ?1 AND blocked_id = join_requests.user_id)
     GROUP BY spaces.id`,
  ).bind(userId, now - WEEK_MS);
  // Several people may have invited them to one space, which they see as one.
  const invited = env.DB.prepare(
    `SELECT DISTINCT 'invitation' AS what, spaces.id AS spaceId, spaces.name AS name, 1 AS n
     FROM invitations JOIN spaces ON spaces.id = invitations.space_id
     WHERE invitations.user_id = ?1 AND spaces.archived IS NOT 1 AND invitations.created_at > ?2
       AND EXISTS (SELECT 1 FROM memberships WHERE space_id = spaces.id AND user_id = invitations.inviter_id)
       AND NOT EXISTS (SELECT 1 FROM memberships WHERE space_id = spaces.id AND user_id = ?1)
       AND NOT ${blockedFor("?1")}`,
  ).bind(userId, now - WEEK_MS);
  const found = await env.DB.batch<Waiting>([requests, invited]);
  return found.flatMap((r) => r.results);
}

const short = (name: string) => {
  const chars = [...name];
  return chars.length > 60 ? `${chars.slice(0, 59).join("").trimEnd()}…` : name;
};

/** One request or one invitation, as it is told when it comes. Never who it is from. */
export function requestMessage(what: HeldWhat, spaceId: string, name: string): PushMessage {
  return {
    k: what,
    ...(what === "request"
      ? { title: "Join request", body: `Someone asks to join ${short(name)}` }
      : { title: "Invitation", body: `Someone invites you to ${short(name)}` }),
    tag: `${what}:${spaceId}`,
    spaceId,
  };
}

/** What waited, in one notification: a single one as it would have been told, and several as counts. */
export function waitingMessage(waiting: Waiting[]): PushMessage {
  const [first] = waiting as [Waiting, ...Waiting[]];
  if (waiting.length === 1 && first.n === 1) return requestMessage(first.what, first.spaceId, first.name);
  const of = (what: HeldWhat) => {
    const some = waiting.filter((w) => w.what === what);
    return { n: some.reduce((sum, w) => sum + w.n, 0), names: some.map((w) => short(w.name)) };
  };
  const requests = of("request");
  const invitations = of("invitation");
  const asks = `${requests.n} join request${requests.n === 1 ? "" : "s"}`;
  const invites = `${invitations.n} invitation${invitations.n === 1 ? "" : "s"}`;
  const places = (names: string[]) => (names.length > 2 ? `${names.length} spaces` : names.join(" and "));
  const body = !invitations.n
    ? `${asks} in ${places(requests.names)}`
    : !requests.n
      ? `${invites} to ${places(invitations.names)}`
      : `${asks} and ${invites}`;
  return { k: "summary", title: "While you were away", body, tag: "summary", spaceId: first.spaceId };
}

/**
 * Everything that waited for the end of quiet hours, in one notification. Only requests and invitations: as before.
 * One space's messages or reactions alone: as they are told by day. Anything more: "While you were away", with counts.
 */
export function awayMessage(waiting: Waiting[], told: Pick<Gathered, "row" | "words">[]): PushMessage {
  const [one] = told;
  if (!one) return waitingMessage(waiting);
  if (!waiting.length && told.length === 1) {
    const msg = newsMessage(one.row.kind, one.row.space_id, one.words);
    if (msg) return msg;
  }
  const parts: string[] = [];
  const messages = told.filter((t) => t.row.kind === "messages");
  const n = messages.reduce((sum, t) => sum + t.words.count, 0);
  const places = (names: string[]) => (names.length > 2 ? `${names.length} spaces` : names.join(" and "));
  if (n)
    parts.push(
      `${n} new message${n === 1 ? "" : "s"} in ${places(messages.map((t) => short(t.words.space)))}`,
    );
  const reactions = told.filter((t) => t.row.kind === "highFives").reduce((sum, t) => sum + t.words.count, 0);
  if (reactions) parts.push(`${reactions} reaction${reactions === 1 ? "" : "s"}`);
  const count = (what: HeldWhat) => waiting.filter((w) => w.what === what).reduce((sum, w) => sum + w.n, 0);
  const requests = count("request");
  const invitations = count("invitation");
  if (requests) parts.push(`${requests} join request${requests === 1 ? "" : "s"}`);
  if (invitations) parts.push(`${invitations} invitation${invitations === 1 ? "" : "s"}`);
  const body = parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : (parts[0] ?? "");
  return { k: "summary", title: "While you were away", body, tag: "summary", spaceId: one.row.space_id };
}
