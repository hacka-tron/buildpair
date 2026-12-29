import { DurableObject } from "cloudflare:workers";
import { InboxClientMessage, type InboxMessage, type ReadPositions } from "@buildpair/protocol";
import type { Env } from "./env";
import { NEWS_KINDS, News, type NewsKind } from "./news";
import {
  type HeldWhat,
  type NewsJob,
  type NoticeSettings,
  type NoticeState,
  Notices,
  requestMessage,
} from "./notices";
import { PushBox, REMINDER_TTL_S, REQUEST_TTL_S, reminderWords } from "./push";
import { ReminderAgenda } from "./reminders";
import { throwSafely } from "./safe-error";
import { closeQuietly, USER_HEADER } from "./space-room";
import type { Keys } from "./webpush";

/** Read positions kept per person. Past this, new spaces aren't saved (old ones still move on). */
export const MAX_READ_POSITIONS = 2000;
/** The most spaces whose seen position a hub keeps. */
export const MAX_SEEN_POSITIONS = 2000;

/**
 * Messages one socket may send per window. The app sends about one a second, plus a few chunks when it
 * connects, so this is far above that: an ignored message is never sent again.
 */
export const MAX_MESSAGES_PER_WINDOW = 100;
export const MESSAGE_WINDOW_MS = 10_000;

/** Password tries one counter allows in its window (see `attempt`): 10 in 10 minutes. */
export const GUESS_LIMIT = 10;
export const GUESS_WINDOW_MS = 10 * 60_000;
/** Emailed codes of one kind (reset or confirm) one counter allows in its window: 10 in 24 hours (owner, 2026-12-29). */
export const CODE_LIMIT = 10;
export const CODE_WINDOW_MS = 24 * 60 * 60_000;

/** Kept on the socket (`serializeAttachment`) so a hibernating hub still remembers it. */
type Window = { start: number; count: number };
/** What a counter keeps. `ms` is the length of its window, missing on one written before there were two lengths. */
type Counted = Window & { ms?: number };

/**
 * One instance per person. Each of their devices keeps one hibernatable socket here; spaces poke it
 * when they have news, so a device knows which spaces to sync without holding a socket per space.
 * It also keeps how far they've read each space, so reading on one device clears the dot on the others, and their
 * reminders (reminders.ts), and their browsers' push subscriptions with the messages waiting to go (push.ts), what
 * they want to be told and when (notices.ts), and the messages and reactions in their spaces that may be told (news.ts).
 * Later: phone push tokens and the Activity inbox.
 */
export class UserHub extends DurableObject<Env> {
  static {
    throwSafely(UserHub);
  }

  private tablesMade = false;
  private readonly push = new PushBox(
    this.ctx,
    this.env,
    () => this.reschedule(),
    // A notification of news is worded at every try, from what is true then.
    (job, now) => this.notices.fresh(job as NewsJob, now),
  );
  private readonly agenda = new ReminderAgenda(
    this.ctx,
    this.env,
    (msg) => this.sendAll(msg),
    () => this.reschedule(),
    (due) => this.pushDue(due),
  );
  private readonly notices = new Notices(
    this.ctx,
    this.env,
    this.push,
    () => this.agenda.person(),
    () => this.news,
  );
  private readonly news = new News(
    this.ctx,
    this.env,
    this.push,
    (kind, spaceId, now) => this.notices.may(kind, spaceId, now),
    () => this.agenda.person(),
    () => this.reschedule(),
  );

  /**
   * Made when a person's hub is first used, not in the constructor. The same class also serves as the counter below,
   * and a counter instance must leave no tables behind once its window is over.
   */
  private tables() {
    if (this.tablesMade) return;
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS reads (space_id TEXT PRIMARY KEY, seq INTEGER NOT NULL)");
    // What they have seen in Activity: `s:<spaceId>` for a space, and `requests` for the newest join request.
    sql.exec("CREATE TABLE IF NOT EXISTS seen (k TEXT PRIMARY KEY, n INTEGER NOT NULL)");
    // Set when the account is deleted, so a device still connecting can't save anything afterwards.
    sql.exec("CREATE TABLE IF NOT EXISTS erased (id INTEGER PRIMARY KEY CHECK (id = 1))");
    this.agenda.tables();
    this.push.tables();
    this.notices.tables();
    this.news.tables();
    this.tablesMade = true;
  }

  /** One alarm serves reminders, pushes, news from spaces and what quiet hours hold: whichever comes first. */
  private async reschedule(): Promise<void> {
    const times = [
      this.agenda.nextAt(),
      this.push.nextAt(),
      this.notices.nextAt(),
      this.news.nextAt(),
    ].filter((t): t is number => t !== null);
    if (times.length) await this.ctx.storage.setAlarm(Math.min(...times));
    else await this.ctx.storage.deleteAlarm();
  }

  /**
   * Counts one password try for the instance named `signin:<key>`, or one request for an emailed code for the one
   * named `reset:<key>` or `confirm:<key>` (never a person's hub, whose name is their id), and says how long to wait, in milliseconds, or 0
   * when it may go ahead. An instance only ever counts one of these. Exact, because this object runs
   * one call at a time and the count is written without waiting. The window starts at the first try and has a fixed
   * length, so tries can't outrun it by being spread over many addresses or sent all at once.
   * Tries over the limit are not counted again. An alarm at the end of the window erases everything here.
   */
  async attempt(what: "password" | "reset" | "confirm" = "password"): Promise<number> {
    const [limit, ms] = what === "password" ? [GUESS_LIMIT, GUESS_WINDOW_MS] : [CODE_LIMIT, CODE_WINDOW_MS];
    const now = Date.now();
    const kv = this.ctx.storage.kv;
    let win = kv.get<Counted>("w");
    // A clock that went backwards starts a new window too.
    const fresh = !win || now < win.start || now - win.start >= ms;
    if (!win || fresh) win = { start: now, count: 0, ms };
    if (win.count >= limit) return win.start + ms - now;
    win.count++;
    kv.put("w", win);
    // After the write, so nothing else runs between reading the count and saving it.
    if (fresh) await this.ctx.storage.setAlarm(now + ms);
    return 0;
  }

  /** The two uses never meet: only a counter has a window, and only a person's hub has reminders. */
  override async alarm(): Promise<void> {
    const win = this.ctx.storage.kv.get<Counted>("w");
    if (!win) {
      // A hub that holds reminders is a person's, so its newer tables are made now if nobody has connected since.
      if (this.agenda.ready()) this.tables();
      await this.agenda.run();
      await this.notices.run();
      await this.news.run();
      await this.push.run();
      return this.reschedule();
    }
    const ms = win.ms ?? GUESS_WINDOW_MS;
    const left = win.start + ms - Date.now();
    if (left > 0 && left <= ms) await this.ctx.storage.setAlarm(Date.now() + left);
    else await this.ctx.storage.deleteAll();
  }

  override async fetch(request: Request): Promise<Response> {
    this.tables();
    if (request.headers.get("upgrade") !== "websocket")
      return new Response("Expected a WebSocket", { status: 426 });
    const userId = request.headers.get(USER_HEADER);
    if (!userId) return new Response("Unauthorized", { status: 401 });
    if (this.erased()) return new Response("Gone", { status: 410 });
    this.agenda.owner(userId);
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }

  /**
   * A space has news. `mine`: items of this person changed, so their reminders there are looked at again. `tell`: the
   * room found a line or a reaction that may concern this person, from that position on (an older room sends none).
   */
  async poke(
    spaceId: string,
    seq: number,
    mine = true,
    tell?: Partial<Record<NewsKind, number>>,
  ): Promise<void> {
    this.sendAll({ t: "poke", spaceId, seq });
    if (mine) await this.agenda.news(spaceId);
    if (!tell) return;
    // Made first: a hub that was never used has no table that says it was erased.
    this.tables();
    if (this.erased()) return;
    for (const kind of NEWS_KINDS) {
      const first = tell[kind];
      if (typeof first === "number" && first <= seq) await this.news.heard(spaceId, kind, first, seq);
    }
  }

  /** This person left a space or was removed from it, so their reminders there end and a mute is forgotten. */
  async leftSpace(spaceId: string): Promise<void> {
    this.notices.left(spaceId);
    this.news.forget(spaceId);
    await this.agenda.left(spaceId);
  }

  /**
   * Someone asked to join this person's space, or the owner answered, or an invitation to this person changed: the
   * waiting count changed. `news` is given for a new request or invitation, with the space's name, and then their
   * browsers are told too, if and when their settings let it.
   */
  async requestsChanged(spaceId: string, news?: { name: string; what?: HeldWhat }): Promise<void> {
    this.sendAll({ t: "requests", spaceId });
    if (!news) return;
    this.tables();
    if (this.erased() || !(await this.push.active())) return;
    const what = news.what ?? "request";
    const now = Date.now();
    const may = this.notices.may("requests", spaceId, now);
    if (may === "never") return;
    if (may === "held") {
      this.notices.hold(what, spaceId);
      return this.reschedule();
    }
    if (!this.push.askedAgain(spaceId, now)) return;
    await this.push.send(requestMessage(what, spaceId, news.name), REQUEST_TTL_S);
  }

  /** What this person wants to be told, with mutes only for `spaceIds`, the spaces they are in. */
  async noticeState(spaceIds: string[]): Promise<NoticeState> {
    this.tables();
    this.notices.keepOnly(spaceIds);
    return this.notices.state();
  }

  /** Save a change to the settings. Null when it can't be: quiet hours that start and end at the same time. */
  async saveNotices(
    userId: string,
    change: Partial<NoticeSettings>,
    zone?: string,
  ): Promise<NoticeState | null> {
    this.tables();
    const was = this.notices.state().settings;
    if (this.erased() || !this.notices.save(change)) return null;
    // Switched off, or on again: nothing from before counts.
    for (const kind of NEWS_KINDS)
      if (change[kind] !== undefined && change[kind] !== was[kind]) this.news.forget(undefined, kind);
    return this.noticesChanged(userId, zone);
  }

  /** Mute a space, or no longer. Null when too many are muted. The caller has checked that they are in it. */
  async muteSpace(
    userId: string,
    spaceId: string,
    muted: boolean,
    zone?: string,
  ): Promise<NoticeState | null> {
    this.tables();
    if (this.erased() || !this.notices.mute(spaceId, muted)) return null;
    // Nothing said while it was muted is told later.
    this.news.forget(spaceId);
    return this.noticesChanged(userId, zone);
  }

  /** The end of quiet hours may have moved, for what waits. */
  private async noticesChanged(userId: string, zone?: string): Promise<NoticeState> {
    this.agenda.device(userId, zone);
    await this.reschedule();
    return this.notices.state();
  }

  /** The key a browser needs to subscribe, or null when this environment can't send pushes. */
  async pushKey(): Promise<string | null> {
    return (await this.push.vapid())?.publicKey ?? null;
  }

  /** Save this browser's subscription. False when it is refused (not a push service's address, bad keys, no key here). */
  async pushSubscribe(
    endpoint: string,
    keys: Keys,
    device?: { userId: string; zone?: string },
  ): Promise<boolean> {
    this.tables();
    // The first browser: nothing from before counts.
    const first = !(await this.push.active());
    if (this.erased() || !(await this.push.subscribe(endpoint, keys))) return false;
    if (first) this.news.forget();
    if (device) this.agenda.device(device.userId, device.zone);
    await this.reschedule();
    return true;
  }

  /** Take this browser off. */
  async pushRemove(endpoint: string): Promise<void> {
    this.tables();
    this.push.remove(endpoint);
    if (!(await this.push.active())) this.news.forget();
    await this.reschedule();
  }

  /** Whether this browser is on the list. */
  async pushHas(endpoint: string): Promise<boolean> {
    this.tables();
    return this.push.has(endpoint);
  }

  /** A reminder is due: the room says what it is about right now, and the person's browsers are told. */
  private async pushDue(due: { userId: string; zone: string; spaceId: string; itemId: string }) {
    // Switched off, it still shows in the open app.
    if (this.notices.may("reminders", due.spaceId, Date.now()) === "never") return;
    if (!(await this.push.active())) return;
    let words = { title: "Reminder", body: "You have a reminder" };
    try {
      const item = await this.env.SPACE_ROOM.get(this.env.SPACE_ROOM.idFromName(due.spaceId)).reminderItem(
        due.userId,
        due.itemId,
      );
      // Closed, moved on or gone by now: nothing to say.
      if (!item?.open) return;
      words = reminderWords(item, due.zone, Date.now());
    } catch {
      // The room can't be reached: still a reminder, with no words.
    }
    await this.push.send(
      { k: "reminder", ...words, tag: `reminder:${due.itemId}`, spaceId: due.spaceId, itemId: due.itemId },
      REMINDER_TTL_S,
    );
  }

  /** The account is being deleted: forget everything here and close its devices' sockets. */
  async erase(): Promise<void> {
    this.tables();
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO erased (id) VALUES (1)");
    this.ctx.storage.sql.exec("DELETE FROM reads");
    this.ctx.storage.sql.exec("DELETE FROM seen");
    await this.agenda.erase();
    this.push.erase();
    this.notices.erase();
    this.news.forget();
    await this.ctx.storage.deleteAlarm();
    for (const ws of this.ctx.getWebSockets()) closeQuietly(ws, 1000, "Account deleted");
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    this.tables();
    if (typeof data !== "string" || data.length > 20_000 || this.erased()) return;
    if (!this.withinLimit(ws)) return;
    let raw: unknown;
    try {
      raw = JSON.parse(data);
    } catch {
      return;
    }
    const msg = InboxClientMessage.safeParse(raw);
    if (!msg.success) return;
    if (msg.data.t === "remind") {
      const answer = await this.agenda.receive(msg.data);
      if (answer) this.send(ws, answer);
      return;
    }
    if (msg.data.t === "seen") {
      const moved = this.saveSeen(msg.data.spaces, msg.data.requests);
      if (Object.keys(moved.spaces).length || moved.requests !== undefined)
        this.sendAll({ t: "seen", ...moved }, ws);
      if (msg.data.all) this.send(ws, { t: "seen", ...this.allSeen(), all: true });
      return;
    }
    const moved = this.saveReads(msg.data.reads);
    if (Object.keys(moved).length) this.sendAll({ t: "reads", reads: moved }, ws);
    if (msg.data.all) this.send(ws, { t: "reads", reads: this.allReads(), all: true });
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    closeQuietly(ws, code, reason);
  }

  /** Counts this message against the socket's own window. Other devices have their own count. */
  private withinLimit(ws: WebSocket): boolean {
    const now = Date.now();
    const saved = ws.deserializeAttachment() as Window | null;
    // A clock that went backwards starts a new window too.
    const win =
      saved && now >= saved.start && now - saved.start < MESSAGE_WINDOW_MS ? saved : { start: now, count: 0 };
    win.count++;
    ws.serializeAttachment(win);
    return win.count <= MAX_MESSAGES_PER_WINDOW;
  }

  /** Positions only move forward. Returns the ones that did. */
  private saveReads(reads: ReadPositions): ReadPositions {
    const sql = this.ctx.storage.sql;
    let count = sql.exec<{ n: number }>("SELECT count(*) AS n FROM reads").one().n;
    const moved: ReadPositions = {};
    for (const [spaceId, seq] of Object.entries(reads)) {
      const had = sql.exec<{ seq: number }>("SELECT seq FROM reads WHERE space_id = ?", spaceId).toArray()[0];
      if (had && had.seq >= seq) continue;
      if (!had && count >= MAX_READ_POSITIONS) continue;
      if (!had) count++;
      sql.exec("INSERT OR REPLACE INTO reads (space_id, seq) VALUES (?, ?)", spaceId, seq);
      moved[spaceId] = seq;
    }
    return moved;
  }

  /** Seen positions only move forward, like read ones. Returns what moved. */
  private saveSeen(
    spaces: ReadPositions,
    requests: number | undefined,
  ): { spaces: ReadPositions; requests?: number } {
    const sql = this.ctx.storage.sql;
    let count = sql.exec<{ n: number }>("SELECT count(*) AS n FROM seen WHERE k <> 'requests'").one().n;
    const moved: { spaces: ReadPositions; requests?: number } = { spaces: {} };
    const take = (k: string, n: number, isNew: boolean): boolean => {
      const had = sql.exec<{ n: number }>("SELECT n FROM seen WHERE k = ?", k).toArray()[0];
      if (had && had.n >= n) return false;
      if (!had && isNew && count >= MAX_SEEN_POSITIONS) return false;
      if (!had && isNew) count++;
      sql.exec("INSERT OR REPLACE INTO seen (k, n) VALUES (?, ?)", k, n);
      return true;
    };
    for (const [spaceId, seq] of Object.entries(spaces))
      if (take(`s:${spaceId}`, seq, true)) moved.spaces[spaceId] = seq;
    if (requests !== undefined && take("requests", requests, false)) moved.requests = requests;
    return moved;
  }

  private allSeen(): { spaces: ReadPositions; requests?: number } {
    const rows = this.ctx.storage.sql.exec<{ k: string; n: number }>("SELECT k, n FROM seen").toArray();
    const out: { spaces: ReadPositions; requests?: number } = { spaces: {} };
    for (const r of rows) {
      if (r.k === "requests") out.requests = r.n;
      else out.spaces[r.k.slice(2)] = r.n;
    }
    return out;
  }

  private erased(): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM erased").toArray().length > 0;
  }

  private allReads(): ReadPositions {
    const rows = this.ctx.storage.sql
      .exec<{ space_id: string; seq: number }>("SELECT * FROM reads")
      .toArray();
    return Object.fromEntries(rows.map((r) => [r.space_id, r.seq]));
  }

  private send(ws: WebSocket, msg: InboxMessage) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // Closed socket; the device catches up when it reconnects.
    }
  }

  private sendAll(msg: InboxMessage, except?: WebSocket) {
    for (const ws of this.ctx.getWebSockets()) if (ws !== except) this.send(ws, msg);
  }
}
