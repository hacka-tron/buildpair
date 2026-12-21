import { DurableObject } from "cloudflare:workers";
import { InboxClientMessage, type InboxMessage, type ReadPositions } from "@buildpair/protocol";
import type { Env } from "./env";
import { ReminderAgenda } from "./reminders";
import { closeQuietly, USER_HEADER } from "./space-room";

/** Read positions kept per person. Past this, new spaces aren't saved (old ones still move on). */
export const MAX_READ_POSITIONS = 2000;

/**
 * Messages one socket may send per window. The app sends about one a second, plus a few chunks when it
 * connects, so this is far above that: an ignored message is never sent again.
 */
export const MAX_MESSAGES_PER_WINDOW = 100;
export const MESSAGE_WINDOW_MS = 10_000;

/** Password tries one counter allows in its window (see `attempt`): 10 in 10 minutes. */
export const GUESS_LIMIT = 10;
export const GUESS_WINDOW_MS = 10 * 60_000;

/** Kept on the socket (`serializeAttachment`) so a hibernating hub still remembers it. */
type Window = { start: number; count: number };

/**
 * One instance per person. Each of their devices keeps one hibernatable socket here; spaces poke it
 * when they have news, so a device knows which spaces to sync without holding a socket per space.
 * It also keeps how far they've read each space, so reading on one device clears the dot on the others, and their
 * reminders (reminders.ts). Later: push tokens and the Activity inbox.
 */
export class UserHub extends DurableObject<Env> {
  private tablesMade = false;
  private readonly agenda = new ReminderAgenda(this.ctx, this.env, (msg) => this.sendAll(msg));

  /**
   * Made when a person's hub is first used, not in the constructor. The same class also serves as the counter below,
   * and a counter instance must leave no tables behind once its window is over.
   */
  private tables() {
    if (this.tablesMade) return;
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS reads (space_id TEXT PRIMARY KEY, seq INTEGER NOT NULL)");
    // Set when the account is deleted, so a device still connecting can't save anything afterwards.
    sql.exec("CREATE TABLE IF NOT EXISTS erased (id INTEGER PRIMARY KEY CHECK (id = 1))");
    this.agenda.tables();
    this.tablesMade = true;
  }

  /**
   * Counts one password try for the instance named `signin:<key>` (never a person's hub, whose name is their id)
   * and says how long to wait, in milliseconds, or 0 when the try may go ahead. Exact, because this object runs
   * one call at a time and the count is written without waiting. The window starts at the first try and ends
   * GUESS_WINDOW_MS later, so tries can't outrun it by being spread over many addresses or sent all at once.
   * Tries over the limit are not counted again. An alarm at the end of the window erases everything here.
   */
  async attempt(): Promise<number> {
    const now = Date.now();
    const kv = this.ctx.storage.kv;
    let win = kv.get<Window>("w");
    // A clock that went backwards starts a new window too.
    const fresh = !win || now < win.start || now - win.start >= GUESS_WINDOW_MS;
    if (!win || fresh) win = { start: now, count: 0 };
    if (win.count >= GUESS_LIMIT) return win.start + GUESS_WINDOW_MS - now;
    win.count++;
    kv.put("w", win);
    // After the write, so nothing else runs between reading the count and saving it.
    if (fresh) await this.ctx.storage.setAlarm(now + GUESS_WINDOW_MS);
    return 0;
  }

  /** The two uses never meet: only a counter has a window, and only a person's hub has reminders. */
  override async alarm(): Promise<void> {
    const win = this.ctx.storage.kv.get<Window>("w");
    if (!win) return this.agenda.run();
    const left = win.start + GUESS_WINDOW_MS - Date.now();
    if (left > 0 && left <= GUESS_WINDOW_MS) await this.ctx.storage.setAlarm(Date.now() + left);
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

  /** A space has news. `mine`: items of this person changed, so their reminders there are looked at again. */
  async poke(spaceId: string, seq: number, mine = true): Promise<void> {
    this.sendAll({ t: "poke", spaceId, seq });
    if (mine) await this.agenda.news(spaceId);
  }

  /** This person left a space or was removed from it, so their reminders there end. */
  async leftSpace(spaceId: string): Promise<void> {
    await this.agenda.left(spaceId);
  }

  /** Someone asked to join this person's space, or the owner answered: the waiting count changed. */
  async requestsChanged(spaceId: string): Promise<void> {
    this.sendAll({ t: "requests", spaceId });
  }

  /** The account is being deleted: forget everything here and close its devices' sockets. */
  async erase(): Promise<void> {
    this.tables();
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO erased (id) VALUES (1)");
    this.ctx.storage.sql.exec("DELETE FROM reads");
    await this.agenda.erase();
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
