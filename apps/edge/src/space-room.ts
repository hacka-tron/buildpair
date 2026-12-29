import { DurableObject } from "cloudflare:workers";
import {
  applyEvents,
  canSee,
  decide,
  decideArrive,
  decideMoveOut,
  decideRemove,
  emptySpace,
  forgetPlan,
  normalizeSpace,
  privateLines,
  type SpaceState,
  sequence,
  stillToDo,
  viewFor,
  withoutPersonLines,
} from "@buildpair/domain";
import {
  ClientMessage,
  Command,
  type Item,
  type Member,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  type ServerMessage,
  SpaceEvent,
  symbolToText,
  type UnsequencedEvent,
} from "@buildpair/protocol";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { invitations, listings, profileStats, spaces, user } from "./db/schema";
import { type Env, SLOW_DOWN, withinLimit } from "./env";
import { countsFor, lineWords, type NewsKind, type NewsWords } from "./news";
import type { ReminderFact } from "./reminders";
import { throwSafely } from "./safe-error";

const SCHEMA_VERSION = 9;
/** A move whose space can't be reached is tried this many times (about a day in all), then comes back. */
export const MOVE_MAX_TRIES = 30;
/** What a refused or closed move ID is stored as on the receiving side (no item set can match it). */
const CLOSED = "closed";
const GAVE_UP = "The other space could not be reached.";
const moveKey = (fromSpaceId: string, items: Item[]) => `${fromSpaceId}:${items.map((i) => i.id).join(",")}`;
const REFUSED = "The other space didn't take it, so it's back here.";
/** The longest a waiting move's saved chat lines may be (a row holds 2 MB). Older lines beyond it are dropped. */
const LINES_MAX_BYTES = 900_000;
/** The wait before try number `tries`: 30 seconds, doubling, at most an hour. */
export const moveRetryDelay = (tries: number) => Math.min(30_000 * 2 ** (tries - 1), 3_600_000);
/**
 * What a saved snapshot was built with. Bump the last part whenever applyEvent's results change for the same
 * events, so rooms rebuild from their log instead of trusting an old snapshot.
 */
const SNAPSHOT_VERSION = PROTOCOL_VERSION * 100 + 6;
/** A copy up to this size is one row (a row holds 2 MB). Bigger ones are split into parts. */
const SNAPSHOT_MAX_BYTES = 1_500_000;
/** Each part of a split copy, in bytes of UTF-8 (well under the row limit). */
const SNAPSHOT_PART_BYTES = 1_000_000;
/**
 * The most a split copy may hold in total (UTF-8 bytes of JSON). A room has 128 MB of memory. Saving holds the
 * state, its text and the encoded bytes at once, and waking holds the text and the parsed state, and text
 * with one emoji takes two bytes a character in memory. Near 16 MB that measured 103 to 117 MB, so the
 * ceiling is 8 MB. A space that grows past it keeps its last copy and replays only what came after.
 */
const SNAPSHOT_TOTAL_MAX_BYTES = 8_000_000;
/** `v` of the one-row marker that says "the copy is in parts". Older code looks for its own version only, so it ignores the marker. */
const SNAPSHOT_SPLIT = -1;

/** The JSON of a value as UTF-8 bytes. The text lives only inside this call. */
const encodeJson = (value: unknown) => new TextEncoder().encode(JSON.stringify(value));

/**
 * Cut UTF-8 bytes into pieces of at most `max` bytes, one decoded piece at a time, never inside a character
 * (so never inside a surrogate pair). A byte order mark at the start of a piece is kept.
 */
export function* utf8Pieces(bytes: Uint8Array, max: number): Generator<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  for (let at = 0; at < bytes.length; ) {
    let end = Math.min(at + max, bytes.length);
    // 0b10xxxxxx continues a character, so step back to the start of one.
    while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
    yield decoder.decode(bytes.subarray(at, end));
    at = end;
  }
}
const MAX_EVENTS_PER_BATCH = 500;
/** The app sends a typing notice about every three seconds. */
export const MAX_TYPING_PER_WINDOW = 10;
export const TYPING_WINDOW_MS = 10_000;
/** The Worker sets this after verifying a ticket; Durable Objects are not reachable from the internet directly. */
export const USER_HEADER = "x-buildpair-user";

interface SocketInfo {
  userId: string;
  // Kept on the socket so hibernation does not reset its allowance.
  typing?: { start: number; count: number };
  /** Its hello was refused (a version too old), so it gets no live events either. */
  refused?: boolean;
}

interface PendingIndex {
  seq: number;
  tries: number;
  retryAt: number;
  /** The space was archived and its Discover card may still be up. Carried over until it is gone. */
  delist?: boolean;
}

/** Echo a close, mapping reserved codes (1005 "no status", 1006 "abnormal") that can't be sent back. */
export function closeQuietly(ws: WebSocket, code: number, reason: string) {
  try {
    ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
  } catch {
    // Already closed.
  }
}

type VisibilityPayload = Extract<SpaceEvent, { type: "item.visibility" }>["payload"];

/** A shared-again event's copies with one person's items, chat lines and reactions removed. */
export function withoutPerson(p: VisibilityPayload, userId: string): VisibilityPayload {
  const messages = p.messages.filter((m) => m.authorId !== userId);
  const kept = new Set(messages.map((m) => m.id));
  const reactions = Object.fromEntries(
    Object.entries(p.reactions)
      .filter(([messageId]) => kept.has(messageId))
      .map(([messageId, byEmoji]) => [
        messageId,
        Object.fromEntries(
          Object.entries(byEmoji)
            .map(([emoji, users]) => [emoji, users.filter((u) => u !== userId)] as const)
            .filter(([, users]) => users.length > 0),
        ),
      ]),
  );
  return { ...p, items: p.items.filter((i) => i.ownerId !== userId), messages, reactions };
}

export type CommandResult = { ok: true; seq: number } | { ok: false; reason: string };

/**
 * One instance per space. The only writer for the space: every change gets the next sequence
 * number here, so all devices see the same order. Stores the space's event log in its own SQLite
 * database and runs the space's live WebSocket connections (hibernatable, so idle rooms cost nothing).
 *
 * Rules: no in-memory timers (use alarms), so the room can hibernate between messages.
 */
export class SpaceRoom extends DurableObject<Env> {
  static {
    throwSafely(SpaceRoom);
  }

  private state: SpaceState | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.migrate();
      const sql = ctx.storage.sql;
      // Moves queued before deadlines were stored use their old alarm, or are due now.
      if (sql.exec("SELECT 1 FROM outbox WHERE retry_at = 0").toArray().length)
        sql.exec(
          "UPDATE outbox SET retry_at = ? WHERE retry_at = 0",
          (await ctx.storage.getAlarm()) ?? Date.now(),
        );
      await this.scheduleAlarm();
    });
  }

  private migrate() {
    const sql = this.ctx.storage.sql;
    sql.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const row = sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'")
      .toArray()[0];
    const version = row ? Number(row.value) : 0;
    if (version < 1) {
      sql.exec(`CREATE TABLE IF NOT EXISTS events (
        seq INTEGER PRIMARY KEY,
        type TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        command_id TEXT,
        at TEXT NOT NULL,
        payload TEXT NOT NULL
      )`);
      sql.exec("CREATE TABLE IF NOT EXISTS commands (id TEXT PRIMARY KEY, seq INTEGER NOT NULL)");
    }
    if (version < 2) {
      // Moving items between spaces: copies waiting to be delivered, move IDs used here, and arrivals.
      sql.exec(`CREATE TABLE IF NOT EXISTS outbox (
        move_id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        to_space TEXT NOT NULL,
        actor_id TEXT NOT NULL,
        items TEXT NOT NULL
      )`);
      sql.exec(`CREATE TABLE IF NOT EXISTS moves (
        move_id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        to_space TEXT NOT NULL,
        actor_id TEXT NOT NULL
      )`);
      sql.exec("CREATE TABLE IF NOT EXISTS arrivals (move_id TEXT PRIMARY KEY, key TEXT NOT NULL)");
    }
    if (version < 3) {
      // The state as of `seq`, so waking up replays only what came after. One row at most.
      sql.exec(`CREATE TABLE IF NOT EXISTS snapshot (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        seq INTEGER NOT NULL,
        v INTEGER NOT NULL,
        data TEXT NOT NULL
      )`);
    }
    if (version < 4) {
      // Failed delivery tries, so retries slow down and finally give up.
      sql.exec("ALTER TABLE outbox ADD COLUMN tries INTEGER NOT NULL DEFAULT 0");
    }
    if (version < 5) {
      // People the owner removed. Only an approval (`allowBack`) lets one back in, so a stale invite
      // link or a half-finished join can't. Nothing else is kept about them.
      sql.exec("CREATE TABLE IF NOT EXISTS removed (user_id TEXT PRIMARY KEY)");
    }
    if (version < 6) {
      sql.exec("ALTER TABLE outbox ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0");
    }
    if (version < 7) {
      // A waiting move keeps a private item's chat lines, to give back if the move is refused. A refused
      // move ID is remembered, so sending it again is answered, not run as a new move.
      // Written to be safe to run again, in case a wake stopped halfway.
      const has = (table: string, column: string) =>
        sql
          .exec<{ name: string }>(`PRAGMA table_info(${table})`)
          .toArray()
          .some((c) => c.name === column);
      if (!has("outbox", "lines")) sql.exec("ALTER TABLE outbox ADD COLUMN lines TEXT");
      if (!has("moves", "refused"))
        sql.exec("ALTER TABLE moves ADD COLUMN refused INTEGER NOT NULL DEFAULT 0");
    }
    if (version < 8) {
      // Finished shared goals not yet counted on their owner's profile, one row per finishing event. No titles.
      sql.exec(`CREATE TABLE IF NOT EXISTS pending_counts (
        seq INTEGER PRIMARY KEY,
        item_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        tries INTEGER NOT NULL DEFAULT 0,
        retry_at INTEGER NOT NULL
      )`);
    }
    if (version < 9) {
      // The parts of a copy too big for one row. Kept apart from `snapshot` so older code never reads them.
      sql.exec(`CREATE TABLE IF NOT EXISTS snapshot_part (
        save TEXT NOT NULL,
        n INTEGER NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY (save, n)
      )`);
      // These live in the room's database, so they also run under older code (after a rollback): whenever it
      // deletes or replaces the copy, as an erase does, no part is left. Our own marker write is exempt.
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS snapshot_gone AFTER DELETE ON snapshot BEGIN DELETE FROM snapshot_part; END",
      );
      sql.exec(
        "CREATE TRIGGER IF NOT EXISTS snapshot_replaced AFTER INSERT ON snapshot WHEN new.v != -1 BEGIN DELETE FROM snapshot_part; END",
      );
    }
    sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)", String(SCHEMA_VERSION));
  }

  /** Current state, rebuilt from the log after the room wakes up. */
  private load(): SpaceState {
    if (!this.state) {
      // Start from the snapshot if it was made by this version of the rules; otherwise replay everything.
      const snap = this.readSnapshot();
      const base = snap ?? emptySpace();
      this.snapshotSeq = snap ? base.seq : 0;
      this.state = applyEvents(base, this.readLog(base.seq));
    }
    return this.state;
  }

  private snapshotSeq = 0;

  /**
   * The saved state, or null when there is none to trust: an old version, a missing, mixed or unreadable part.
   * Never throws; the caller then replays the whole log.
   */
  private readSnapshot(): SpaceState | null {
    const sql = this.ctx.storage.sql;
    try {
      const row = sql
        .exec<{ seq: number; v: number; data: string }>(
          "SELECT seq, v, data FROM snapshot WHERE id = 1 AND v IN (?, ?)",
          SNAPSHOT_VERSION,
          SNAPSHOT_SPLIT,
        )
        .toArray()[0];
      if (!row) return null;
      if (row.v !== SNAPSHOT_SPLIT) return normalizeSpace(JSON.parse(row.data) as SpaceState);
      const marker = JSON.parse(row.data) as { save: string; v: number; count: number };
      if (marker.v !== SNAPSHOT_VERSION) return null;
      // Joined one row at a time, so the rows are not also held in an array beside the text.
      let text = "";
      let found = 0;
      for (const part of sql.exec<{ data: string }>(
        "SELECT data FROM snapshot_part WHERE save = ? AND n < ? ORDER BY n",
        marker.save,
        marker.count,
      )) {
        text += part.data;
        found++;
      }
      if (found !== marker.count) return null;
      const state = normalizeSpace(JSON.parse(text) as SpaceState);
      return state.seq === row.seq ? state : null;
    } catch {
      console.error("snapshot unreadable", { spaceId: this.spaceId() });
      return null;
    }
  }

  /**
   * Save the state now and then, so a long history isn't replayed on every wake. Never fails a change: the
   * events are already stored, and a missing snapshot only means a slower wake. Up to 1.5 MB it is one row;
   * up to 8 MB it is split over parts, written together with the marker row in one transaction, so the
   * old copy is replaced all or nothing.
   */
  private maybeSnapshot() {
    const state = this.state;
    const every = Number(this.env.SNAPSHOT_EVERY) || 500;
    if (!state || state.seq - this.snapshotSeq < every) return;
    // Counted as done either way, so a space too big to save isn't re-measured on every change.
    this.snapshotSeq = state.seq;
    try {
      // The text is encoded once and only the bytes are kept (the text is garbage as soon as this returns).
      const bytes = encodeJson(state);
      if (bytes.length > SNAPSHOT_TOTAL_MAX_BYTES) return;
      const sql = this.ctx.storage.sql;
      this.ctx.storage.transactionSync(() => {
        // The old copy goes first, so the writes below replace no row and can't set off the delete trigger.
        sql.exec("DELETE FROM snapshot");
        sql.exec("DELETE FROM snapshot_part");
        if (bytes.length <= SNAPSHOT_MAX_BYTES) {
          sql.exec(
            "INSERT INTO snapshot (id, seq, v, data) VALUES (1, ?, ?, ?)",
            state.seq,
            SNAPSHOT_VERSION,
            new TextDecoder().decode(bytes),
          );
          return;
        }
        const save = crypto.randomUUID();
        let count = 0;
        // One piece at a time, so only one decoded piece is alive.
        for (const piece of utf8Pieces(bytes, SNAPSHOT_PART_BYTES))
          sql.exec("INSERT INTO snapshot_part (save, n, data) VALUES (?, ?, ?)", save, count++, piece);
        sql.exec(
          "INSERT INTO snapshot (id, seq, v, data) VALUES (1, ?, ?, ?)",
          state.seq,
          SNAPSHOT_SPLIT,
          JSON.stringify({ save, v: SNAPSHOT_VERSION, count }),
        );
      });
    } catch {
      console.error("snapshot failed", { spaceId: this.spaceId() });
    }
  }

  /** The log was rewritten (an erase, an item moved out or deleted): the old snapshot would bring things back. */
  private dropSnapshot() {
    // A trigger removes every part with the row (see migrate).
    this.ctx.storage.sql.exec("DELETE FROM snapshot");
    this.snapshotSeq = 0;
  }

  private readLog(afterSeq = 0, limit = -1): SpaceEvent[] {
    return this.ctx.storage.sql
      .exec<{
        seq: number;
        type: string;
        actor_id: string;
        command_id: string | null;
        at: string;
        payload: string;
      }>("SELECT * FROM events WHERE seq > ? ORDER BY seq LIMIT ?", afterSeq, limit)
      .toArray()
      .map(
        (r) =>
          ({
            seq: r.seq,
            type: r.type,
            actorId: r.actor_id,
            commandId: r.command_id,
            at: r.at,
            payload: JSON.parse(r.payload),
          }) as SpaceEvent,
      );
  }

  private commandSeq(id: string): number | undefined {
    return this.ctx.storage.sql
      .exec<{ seq: number }>("SELECT seq FROM commands WHERE id = ?", id)
      .toArray()[0]?.seq;
  }

  /**
   * Store events. `inside` runs in the same transaction (for rewriting the log when items leave); when it
   * says the log changed, the state is rebuilt from the log on next use.
   */
  private commit(
    unsequenced: UnsequencedEvent[],
    commandId?: string,
    inside?: (events: SpaceEvent[]) => boolean,
  ): SpaceEvent[] {
    const current = this.load();
    const events = sequence(unsequenced, current.seq);
    const sql = this.ctx.storage.sql;
    let rewritten = false;
    const next = applyEvents(current, events);
    this.ctx.storage.transactionSync(() => {
      // Only shared goals count: a count that moves for a private one would tell others it exists.
      for (const e of events) {
        const item = e.type === "item.completed" ? next.items[e.payload.itemId] : undefined;
        if (item?.kind === "goal" && item.status === "done" && item.visibility === "space")
          sql.exec(
            "INSERT OR IGNORE INTO pending_counts (seq, item_id, user_id, retry_at) VALUES (?, ?, ?, ?)",
            e.seq,
            item.id,
            item.ownerId,
            Date.now(),
          );
      }
      for (const e of events) {
        sql.exec(
          "INSERT INTO events (seq, type, actor_id, command_id, at, payload) VALUES (?, ?, ?, ?, ?, ?)",
          e.seq,
          e.type,
          e.actorId,
          e.commandId,
          e.at,
          JSON.stringify(e.payload),
        );
      }
      if (commandId) {
        sql.exec(
          "INSERT INTO commands (id, seq) VALUES (?, ?)",
          commandId,
          events.at(-1)?.seq ?? current.seq,
        );
      }
      if (inside) rewritten = inside(events);
    });
    if (rewritten) {
      this.dropSnapshot();
      this.state = null;
      return events;
    }
    this.state = next;
    this.maybeSnapshot();
    return events;
  }

  private spaceId(): string {
    return (
      this.ctx.storage.sql
        .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'space_id'")
        .toArray()[0]?.value ?? ""
    );
  }

  // --- RPC, called by the API Worker ---

  async init(input: {
    spaceId: string;
    name: string;
    purpose: string;
    owner: { userId: string; name: string };
  }) {
    if (this.load().seq > 0) return;
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('space_id', ?)",
      input.spaceId,
    );
    const at = new Date().toISOString();
    const base = { actorId: input.owner.userId, commandId: null, at };
    this.commit([
      { ...base, type: "space.created", payload: { name: input.name, purpose: input.purpose } },
      {
        ...base,
        type: "member.joined",
        payload: { member: { userId: input.owner.userId, role: "owner", name: input.owner.name } },
      },
    ]);
  }

  /**
   * Adds a supporter. False when the space is archived, or the owner removed them and hasn't let them back in
   * since.
   */
  async addMember(member: Member): Promise<boolean> {
    if (this.load().members[member.userId]) return true;
    if (this.load().archived || this.wasRemoved(member.userId)) return false;
    const events = this.commit([
      {
        type: "member.joined",
        actorId: member.userId,
        commandId: null,
        at: new Date().toISOString(),
        payload: { member },
      },
    ]);
    this.publish(events);
    return true;
  }

  private wasRemoved(userId: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM removed WHERE user_id = ?", userId).toArray().length > 0;
  }

  /** The owner is letting this person in on purpose (approving their request): forget the removal. */
  async allowBack(userId: string): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM removed WHERE user_id = ?", userId);
  }

  /**
   * Someone deleted their account. Records that they left (so open devices drop their things), then
   * deletes every earlier event they made from the log, so nothing of theirs is stored or sent again.
   * Safe to run twice.
   */
  async eraseMember(userId: string): Promise<void> {
    const sql = this.ctx.storage.sql;
    sql.exec("DELETE FROM removed WHERE user_id = ?", userId);
    const theirs = sql
      .exec<{ seq: number; command_id: string | null }>(
        "SELECT seq, command_id FROM events WHERE actor_id = ? AND type != 'member.erased'",
        userId,
      )
      .toArray();
    // Other people's nudges that name them hold their ID, so those go too.
    const nudgedThem = sql
      .exec<{ seq: number }>(
        `SELECT seq FROM events WHERE type = 'message.posted'
           AND json_extract(payload, '$.message.kind') = 'nudge'
           AND json_extract(payload, '$.message.targetId') = ?`,
        userId,
      )
      .toArray();
    // Their other devices may still be connected. They hear nothing more from this space.
    for (const ws of this.ctx.getWebSockets(userId))
      closeQuietly(ws, 4003, "You're no longer in this space.");
    this.forgetWaitingMoves(userId);
    if (!this.load().members[userId] && theirs.length === 0 && nudgedThem.length === 0) return;
    const [left] = this.commit([
      {
        type: "member.erased",
        actorId: userId,
        commandId: null,
        at: new Date().toISOString(),
        payload: { userId },
      },
    ]);
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM events WHERE actor_id = ? AND type != 'member.erased'", userId);
      for (const { seq } of nudgedThem) sql.exec("DELETE FROM events WHERE seq = ?", seq);
      // Sharing an item copies its chat lines and reactions into someone else's event. Take theirs out too.
      const copies = sql
        .exec<{ seq: number; payload: string }>(
          "SELECT seq, payload FROM events WHERE type = 'item.visibility' AND payload LIKE ?",
          `%${userId}%`,
        )
        .toArray();
      for (const { seq, payload } of copies)
        sql.exec(
          "UPDATE events SET payload = ? WHERE seq = ?",
          JSON.stringify(withoutPerson(JSON.parse(payload), userId)),
          seq,
        );
      // Only their own retry records. Other people's stay, so their retries still get the original answer.
      for (const { command_id } of theirs)
        if (command_id) sql.exec("DELETE FROM commands WHERE id = ?", command_id);
    });
    // Rebuild from the trimmed log, the same way a new device would.
    this.dropSnapshot();
    this.state = null;
    this.publish([left!]);
    await this.scheduleAlarm();
  }

  /**
   * Someone's account is going: their waiting moves and move records go, and so does anything of theirs in
   * other people's waiting chat lines (a reaction they made while the item was shared).
   */
  private forgetWaitingMoves(userId: string) {
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec("DELETE FROM outbox WHERE actor_id = ?", userId);
      sql.exec("DELETE FROM moves WHERE actor_id = ?", userId);
      sql.exec("DELETE FROM pending_counts WHERE user_id = ?", userId);
      const rows = sql
        .exec<{ move_id: string; lines: string }>(
          "SELECT move_id, lines FROM outbox WHERE lines IS NOT NULL AND lines LIKE ?",
          `%${userId}%`,
        )
        .toArray();
      for (const row of rows)
        sql.exec(
          "UPDATE outbox SET lines = ? WHERE move_id = ?",
          JSON.stringify(withoutPersonLines(JSON.parse(row.lines) as SpaceEvent[], userId)),
          row.move_id,
        );
    });
  }

  /** The owner deleted their account: close every connection and delete everything the space stored. */
  async destroy(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) closeQuietly(ws, 4004, "This space was deleted.");
    await this.ctx.storage.deleteAll();
    this.state = null;
    this.snapshotSeq = 0;
    // Leave empty tables behind so any late request finds an empty space instead of failing.
    this.migrate();
  }

  /** Someone leaves, or the owner removes them. Their open connections close. */
  async removeMember(
    userId: string,
    actorId: string,
  ): Promise<{ ok: true; removed: boolean } | { ok: false; reason: string }> {
    const d = decideRemove(this.load(), userId, actorId, new Date().toISOString());
    if (!d.ok) return d;
    // The owner removing someone is remembered even when they aren't in yet (an approval may be
    // finishing), so they can't slip in afterwards. Leaving by yourself is not remembered.
    const byOwner = actorId !== userId && this.load().members[actorId]?.role === "owner";
    if (byOwner) this.ctx.storage.sql.exec("INSERT OR IGNORE INTO removed (user_id) VALUES (?)", userId);
    if (d.events.length === 0) return { ok: true, removed: false };
    const events = this.commit(d.events);
    for (const ws of this.ctx.getWebSockets(userId))
      closeQuietly(ws, 4003, "You're no longer in this space.");
    this.publish(events);
    // Best-effort, like pokes: their hub also finds out at its next check.
    this.ctx.waitUntil(
      this.env.USER_HUB.get(this.env.USER_HUB.idFromName(userId))
        .leftSpace(this.spaceId())
        .catch(() => undefined),
    );
    return { ok: true, removed: true };
  }

  /**
   * What a person's hub needs to know about the items they have reminders on: whether each is open and when it is
   * due, or where it went. Only their own items are described, and never a title. Someone else's private item gets
   * the same answer as one that was never here.
   */
  async reminderFacts(userId: string, itemIds: string[]): Promise<Record<string, ReminderFact>> {
    const state = this.load();
    const member = Boolean(state.members[userId]);
    const facts: Record<string, ReminderFact> = {};
    const absent = new Set<string>();
    for (const id of itemIds) {
      const item = state.items[id];
      if (!item || (item.ownerId !== userId && item.visibility === "owner")) absent.add(id);
      else if (!member || item.ownerId !== userId || item.kind === "habit") facts[id] = { at: "ended" };
      else {
        const { dueOn, dueTime } = item;
        facts[id] = state.archived
          ? // Silent for now, but kept: it counts again when the space is back.
            { at: "here", open: false, held: true, dueOn, dueTime }
          : { at: "here", open: stillToDo(item, state.items), dueOn, dueTime };
      }
    }
    if (absent.size === 0) return facts;
    for (const id of absent) facts[id] = { at: member ? "unknown" : "ended" };
    const sql = this.ctx.storage.sql;
    // Their own moves and deletes, oldest first, so the last word on an item is the one that counts.
    const gone = sql.exec<{ type: string; payload: string; to_space: string | null }>(
      `SELECT e.type, e.payload, m.to_space FROM events e
         LEFT JOIN moves m ON m.move_id = e.command_id AND m.refused = 0
         WHERE e.type IN ('item.moved', 'item.deleted') AND e.actor_id = ? ORDER BY e.seq`,
      userId,
    );
    for (const e of gone)
      for (const id of (JSON.parse(e.payload) as { itemIds: string[] }).itemIds) {
        if (!absent.has(id)) continue;
        facts[id] = e.type === "item.moved" && e.to_space ? { at: "moved", to: e.to_space } : { at: "ended" };
      }
    const waiting = sql.exec<{ items: string }>("SELECT items FROM outbox WHERE actor_id = ?", userId);
    for (const { items } of waiting)
      for (const { id } of JSON.parse(items) as Item[]) if (absent.has(id)) facts[id] = { at: "moving" };
    return facts;
  }

  /**
   * What a browser notification says about one of this person's own items: its title, date and time, and whether
   * it is still to do. Null for anything else (someone else's item, a habit, no longer a member), the same as an
   * item that never existed, so an ID can't be tried.
   */
  async reminderItem(
    userId: string,
    itemId: string,
  ): Promise<{ title: string; dueOn: string | null; dueTime: string | null; open: boolean } | null> {
    const state = this.load();
    const item = state.items[itemId];
    if (!item || !state.members[userId] || item.ownerId !== userId || item.kind === "habit") return null;
    return {
      title: item.title,
      dueOn: item.dueOn,
      dueTime: item.dueTime,
      open: !state.archived && stillToDo(item, state.items),
    };
  }

  /**
   * What a browser notification says about one person's news between two log positions, as they see the space now:
   * only lines and reactions they may see, never their own, nothing from anyone in `blocked` and nothing taken away
   * meanwhile. Null when they are no longer a member or the space is archived. Messages: how many lines count for
   * them, their newest writers, and the words when there is one. Reactions: on their own lines and finished items,
   * still there now, how many people and which emoji.
   */
  async newsFor(
    userId: string,
    kind: NewsKind,
    from: number,
    to: number,
    blocked: string[],
  ): Promise<NewsWords | null> {
    const state = this.load();
    if (!state.members[userId] || state.archived) return null;
    const view = viewFor(state, userId);
    const skip = new Set(blocked);
    const nameOf = (id: string) => state.members[id]?.name ?? "Someone";
    const people: string[] = [];
    const add = (id: string) => {
      const at = people.indexOf(id);
      if (at >= 0) people.splice(at, 1);
      people.unshift(id);
    };
    const answer = (count: number, extra: Partial<NewsWords>): NewsWords => ({
      space: state.name,
      count,
      names: people.slice(0, 2).map(nameOf),
      others: Math.max(0, people.length - 2),
      ...extra,
    });
    if (kind === "messages") {
      const lines = view.messages.filter(
        (m) => m.seq > from && m.seq <= to && !skip.has(m.authorId) && countsFor(m, userId),
      );
      for (const m of lines) add(m.authorId);
      return answer(lines.length, {
        ...(lines.length === 1 ? { text: lineWords(lines[0]!) } : {}),
        ...(lines.length ? { last: lines.at(-1)!.seq } : {}),
      });
    }
    // Reactions put on in that stretch of the log, on this person's own lines, that are still there. The newest 2000
    // of a long stretch, read oldest first, so the newest people and emoji come first.
    const mine = new Set(view.messages.filter((m) => m.authorId === userId).map((m) => m.id));
    const emoji: string[] = [];
    let last: number | undefined;
    const found = this.ctx.storage.sql
      .exec<{ seq: number; payload: string }>(
        "SELECT seq, payload FROM events WHERE type = 'reaction.toggled' AND seq > ? AND seq <= ? ORDER BY seq DESC LIMIT 2000",
        from,
        to,
      )
      .toArray()
      .reverse();
    for (const { seq, payload } of found) {
      const r = JSON.parse(payload) as { messageId: string; emoji: string; userId: string; on: boolean };
      if (!r.on || r.userId === userId || skip.has(r.userId) || !mine.has(r.messageId)) continue;
      if (!view.reactions[r.messageId]?.[r.emoji]?.includes(r.userId)) continue;
      add(r.userId);
      if (!emoji.includes(r.emoji)) emoji.unshift(r.emoji);
      last = seq;
    }
    return answer(people.length, { emoji, ...(last === undefined ? {} : { last }) });
  }

  /** Whether `viewerId` (a member) shares this space with `userId`: they're in it, or wrote something the viewer sees. */
  async knows(userId: string, viewerId: string): Promise<boolean> {
    const state = this.load();
    if (!state.members[viewerId]) return false;
    return (
      Boolean(state.members[userId]) || viewFor(state, viewerId).messages.some((m) => m.authorId === userId)
    );
  }

  /** A message as the person reporting it sees it, or null if they can't see it. */
  async messageFor(messageId: string, userId: string): Promise<{ authorId: string; body: string } | null> {
    const state = this.load();
    if (!state.members[userId]) return null;
    const message = viewFor(state, userId).messages.find((m) => m.id === messageId);
    return message ? { authorId: message.authorId, body: message.body } : null;
  }

  /** What a member's nudge ending is now, for a report about them (null if none or not a member). */
  async endingOf(userId: string): Promise<string | null> {
    const state = this.load();
    return state.members[userId] ? (state.endings[userId] ?? null) : null;
  }

  async isArchived(): Promise<boolean> {
    return this.load().archived;
  }

  async isMember(userId: string): Promise<boolean> {
    return Boolean(this.load().members[userId]);
  }

  /** A readable retry from a member can be acknowledged without counting another write. */
  async hasAppliedCommand(raw: unknown, userId: string): Promise<boolean> {
    if (!this.load().members[userId]) return false;
    const parsed = Command.safeParse(raw);
    if (!parsed.success) return false;
    const seq = this.commandSeq(parsed.data.id);
    if (seq === undefined) return false;
    // Members see each other's command IDs in events, and sending someone else's is not a retry.
    const theirs = this.ctx.storage.sql.exec(
      "SELECT 1 FROM events WHERE seq = ? AND command_id = ? AND actor_id != ?",
      seq,
      parsed.data.id,
      userId,
    );
    return theirs.toArray().length === 0;
  }

  async runCommand(raw: unknown, actorId: string): Promise<CommandResult> {
    const parsed = Command.safeParse(raw);
    if (!parsed.success) return { ok: false, reason: "That change isn't valid." };
    if (!this.load().members[actorId]) return { ok: false, reason: "You're not a member of this space." };
    // The limits and the undo window read times, and a device can claim any time it likes. So the room puts
    // its own time on nudges and undos. A device's copy is replaced by the room's line when it comes back.
    const command =
      parsed.data.type === "nudge.send" || parsed.data.type === "nudge.undo"
        ? { ...parsed.data, at: new Date().toISOString() }
        : parsed.data;
    // A retried command (same ID) returns its original result instead of applying twice.
    const seen = this.commandSeq(command.id);
    if (seen !== undefined) return { ok: true, seq: seen };
    // An item on its way to another space still owns its ID here: it may come back. The answer is the one for
    // any ID in use, so nobody can tell from it that somebody's private item is being moved.
    if (command.type === "item.create" && this.onItsWay(command.payload.itemId))
      return { ok: false, reason: "An item with this ID already exists." };
    const decision = decide(this.load(), command, actorId);
    if (!decision.ok) return decision;
    // Never store an event a device couldn't read back.
    const at = this.load().seq;
    if (sequence(decision.events, at).some((e) => !SpaceEvent.safeParse(e).success)) {
      console.error("event failed validation", { type: command.type });
      return { ok: false, reason: "That change couldn't be saved. Try making it shorter." };
    }
    const sql = this.ctx.storage.sql;
    // A delete rewrites the log in the same transaction, so a private item's history can't outlive it.
    const events = this.commit(decision.events, command.id, (stored) => {
      let changed = false;
      for (const e of stored) {
        if (e.type === "item.deleted") {
          this.forget(new Set(e.payload.itemIds), e.payload.visibility === "space", e.seq);
          changed = true;
        }
        const closed = e.type === "space.archived" && e.payload.archived;
        // Off Discover in the same transaction. Bringing the space back does not list it again.
        if (closed) sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('listed', '0')");
        if (e.type === "space.edited" || e.type === "space.archived")
          this.savePendingIndex({
            seq: e.seq,
            tries: 0,
            retryAt: Date.now() + moveRetryDelay(1),
            delist: closed || this.pendingIndex()?.delist,
          });
      }
      return changed;
    });
    // The list of spaces is updated before anyone hears about the change, so a sidebar that refreshes
    // on the news already sees it.
    const edited = events.find((e) => e.type === "space.edited" || e.type === "space.archived");
    if (edited) {
      await this.scheduleAlarm();
      await this.updateIndex(edited.seq);
    }
    this.publish(events);
    return { ok: true, seq: this.load().seq };
  }

  /**
   * Items left the log (moved or deleted) at `seq`: delete their earlier events, so nothing about them is
   * stored or sent again. Chat lines about shared items stay (`keepLines`); lines about private ones go,
   * with their reactions.
   */
  private forget(ids: ReadonlySet<string>, keepLines: boolean, seq: number) {
    const sql = this.ctx.storage.sql;
    // Callers run this inside the commit's transaction, so the two land together or not at all.
    const { drop, rewrite } = forgetPlan(
      this.readLog().filter((e) => e.seq < seq),
      ids,
      keepLines,
    );
    for (const s of drop) sql.exec("DELETE FROM events WHERE seq = ?", s);
    for (const e of rewrite)
      sql.exec("UPDATE events SET payload = ? WHERE seq = ?", JSON.stringify(e.payload), e.seq);
  }

  // --- Moving an item to another space ---

  /**
   * The item (a goal with its steps) leaves this space for `toSpaceId`. In one step it's taken out, its
   * earlier events are deleted from this log, and a copy waits in the outbox. Nothing can change it in
   * between, and the copy is kept until the other space has it. Delivery is tried at once, then by alarm.
   * Chat lines about a shared item stay; lines about a private one go, with their reactions.
   * Sending the same moveId again only resumes delivery; a moveId used for something else is refused.
   * If the other space refuses it, the item is already back here when this answers.
   */
  async moveOut(
    moveId: string,
    itemId: string,
    toSpaceId: string,
    actorId: string,
  ): Promise<{ ok: true; delivered: boolean } | { ok: false; reason: string }> {
    const sql = this.ctx.storage.sql;
    const used = sql
      .exec<{ item_id: string; to_space: string; actor_id: string; refused: number }>(
        "SELECT item_id, to_space, actor_id, refused FROM moves WHERE move_id = ?",
        moveId,
      )
      .toArray()[0];
    if (used) {
      if (used.item_id !== itemId || used.to_space !== toSpaceId || used.actor_id !== actorId)
        return { ok: false, reason: "That move didn't go through. Try again." };
      // Refused before: the same answer again, never a new move under the old ID.
      if (used.refused) return { ok: false, reason: REFUSED };
      // The same move sent again: finish delivering it if it hasn't landed yet.
      return this.answer(moveId, await this.deliver());
    }
    const d = decideMoveOut(this.load(), itemId, actorId, {
      commandId: moveId,
      at: new Date().toISOString(),
    });
    if (!d.ok) return d;
    const ids = new Set(d.items.map((i) => i.id));
    // Taken out, its history forgotten and its copy queued, all in one transaction.
    const [moved] = this.commit([d.event], undefined, ([e]) => {
      const shared = d.items[0]!.visibility === "space";
      // A private item's chat lines are kept with its copy, in case the other space refuses it.
      const lines = shared
        ? null
        : this.fitLines(
            privateLines(
              this.readLog().filter((x) => x.seq < e!.seq),
              ids,
            ),
          );
      this.forget(ids, shared, e!.seq);
      sql.exec(
        "INSERT INTO moves (move_id, item_id, to_space, actor_id) VALUES (?, ?, ?, ?)",
        moveId,
        itemId,
        toSpaceId,
        actorId,
      );
      sql.exec(
        "INSERT INTO outbox (move_id, item_id, to_space, actor_id, items, retry_at, lines) VALUES (?, ?, ?, ?, ?, ?, ?)",
        moveId,
        itemId,
        toSpaceId,
        actorId,
        JSON.stringify(d.items),
        Date.now() + moveRetryDelay(1),
        lines,
      );
      return true;
    });
    const scheduled = this.scheduleAlarm();
    this.publish([moved!]);
    await scheduled;
    return this.answer(moveId, await this.deliver());
  }

  private answer(
    moveId: string,
    sent: { waiting: boolean; refused: Set<string> },
  ): { ok: true; delivered: boolean } | { ok: false; reason: string } {
    // Another run may have settled this move while this one waited, so the record is the truth.
    const refused = this.ctx.storage.sql.exec(
      "SELECT 1 FROM moves WHERE move_id = ? AND refused = 1",
      moveId,
    );
    if (sent.refused.has(moveId) || refused.toArray().length > 0) return { ok: false, reason: REFUSED };
    return { ok: true, delivered: !sent.waiting };
  }

  /**
   * Items arriving from another space. Each moveId lands once: the same move again is a no-op, and a
   * moveId already used for different items is refused (so the sender takes them back).
   */
  async receiveItems(
    moveId: string,
    fromSpaceId: string,
    items: Item[],
    actorId: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    const sql = this.ctx.storage.sql;
    const key = moveKey(fromSpaceId, items);
    const seen = sql.exec<{ key: string }>("SELECT key FROM arrivals WHERE move_id = ?", moveId).toArray()[0];
    if (seen) return seen.key === key ? { ok: true } : { ok: false, reason: "This move was already used." };
    const d = decideArrive(this.load(), items, actorId, { commandId: moveId, at: new Date().toISOString() });
    if (!d.ok) {
      // A refusal is final: remembered, so a late copy of the same delivery gets the same answer.
      sql.exec("INSERT INTO arrivals (move_id, key) VALUES (?, ?)", moveId, CLOSED);
      return d;
    }
    const events = this.commit(d.events);
    sql.exec("INSERT INTO arrivals (move_id, key) VALUES (?, ?)", moveId, key);
    this.publish(events);
    return { ok: true };
  }

  /**
   * The sender is giving up on a move it never got an answer to. If the items arrived, say so (it must not
   * take them back). If not, close the move ID so a late copy of the delivery is refused.
   */
  async cancelMove(moveId: string, fromSpaceId: string, items: Item[]): Promise<{ arrived: boolean }> {
    const sql = this.ctx.storage.sql;
    const seen = sql.exec<{ key: string }>("SELECT key FROM arrivals WHERE move_id = ?", moveId).toArray()[0];
    if (seen) return { arrived: seen.key === moveKey(fromSpaceId, items) };
    sql.exec("INSERT INTO arrivals (move_id, key) VALUES (?, ?)", moveId, CLOSED);
    return { arrived: false };
  }

  /**
   * Send waiting moves to their spaces. A space that refuses for good (it was deleted, or the person left)
   * means the items come back here, and the move ID is kept as refused. A space that can't be reached is tried again
   * later, more slowly each time, and after about a day the items come back too. Only the alarm's tries
   * count, so resending a move doesn't use them up.
   */
  private async deliver(dueBy?: number): Promise<{ waiting: boolean; refused: Set<string> }> {
    const sql = this.ctx.storage.sql;
    const rows = sql
      .exec<{
        move_id: string;
        to_space: string;
        actor_id: string;
        items: string;
        tries: number;
      }>(
        "SELECT move_id, to_space, actor_id, items, tries FROM outbox WHERE retry_at <= ?",
        dueBy ?? Number.MAX_SAFE_INTEGER,
      )
      .toArray();
    const refused = new Set<string>();
    for (const row of rows) {
      const items = JSON.parse(row.items) as Item[];
      const there = this.env.SPACE_ROOM.get(this.env.SPACE_ROOM.idFromName(row.to_space));
      let result: { ok: true } | { ok: false; reason: string };
      try {
        result = await there.receiveItems(row.move_id, this.spaceId(), items, row.actor_id);
      } catch (e) {
        // No answer. Whether the other space even got it is unknown, so the same delivery is tried again.
        this.logMove(e, row.tries);
        // Another run may have settled this move while we waited.
        if (!this.waiting(row.move_id)) continue;
        const tries = dueBy !== undefined ? row.tries + 1 : row.tries;
        if (tries < MOVE_MAX_TRIES) {
          if (dueBy !== undefined)
            sql.exec(
              "UPDATE outbox SET tries = ?, retry_at = ? WHERE move_id = ? AND tries = ?",
              tries,
              Date.now() + moveRetryDelay(tries + 1),
              row.move_id,
              row.tries,
            );
          continue;
        }
        // Giving up. First ask the other space whether it has the items after all, and close the move
        // there, so the items can't end up in both spaces. If it can't be reached even now, they come back.
        try {
          if ((await there.cancelMove(row.move_id, this.spaceId(), items)).arrived) {
            sql.exec("DELETE FROM outbox WHERE move_id = ?", row.move_id);
            continue;
          }
        } catch (err) {
          this.logMove(err, row.tries);
        }
        result = { ok: false, reason: GAVE_UP };
      }
      if (!this.waiting(row.move_id)) continue;
      if (!result.ok) {
        // Reasons are fixed sentences, never item text.
        console.warn("move taken back", {
          kind: result.reason === GAVE_UP ? "gave_up" : "refused",
          reason: result.reason,
          spaceId: this.spaceId(),
        });
        // Read now, not before the wait: someone's account may have been deleted meanwhile.
        const saved = sql
          .exec<{ lines: string | null }>("SELECT lines FROM outbox WHERE move_id = ?", row.move_id)
          .one();
        this.takeBack(row.actor_id, items, saved.lines);
        sql.exec("UPDATE moves SET refused = 1 WHERE move_id = ?", row.move_id);
        refused.add(row.move_id);
      }
      sql.exec("DELETE FROM outbox WHERE move_id = ?", row.move_id);
    }
    const waiting = sql.exec("SELECT 1 FROM outbox LIMIT 1").toArray().length > 0;
    await this.scheduleAlarm();
    return { waiting, refused };
  }

  /**
   * Chat lines to keep with a waiting move, as JSON that fits a database row. Too long a history keeps the
   * newest lines that fit (and the reactions on them) and logs only how many were left behind.
   */
  private fitLines(events: SpaceEvent[]): string {
    const enc = new TextEncoder();
    let size = 2;
    let from = events.length;
    while (from > 0) {
      const n = enc.encode(JSON.stringify(events[from - 1])).length + 1;
      if (size + n > LINES_MAX_BYTES) break;
      size += n;
      from--;
    }
    let kept = events.slice(from);
    if (from > 0) {
      const have = new Set(kept.flatMap((e) => (e.type === "message.posted" ? [e.payload.message.id] : [])));
      kept = kept.filter((e) => e.type !== "reaction.toggled" || have.has(e.payload.messageId));
      console.warn("move lines trimmed", { kind: "lines_left_behind", count: from, spaceId: this.spaceId() });
    }
    return JSON.stringify(kept);
  }

  private onItsWay(itemId: string): boolean {
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM outbox WHERE items LIKE ?", `%"id":"${itemId.replace(/[^A-Za-z0-9]/g, "")}"%`)
        .toArray().length > 0
    );
  }

  private waiting(moveId: string): boolean {
    return this.ctx.storage.sql.exec("SELECT 1 FROM outbox WHERE move_id = ?", moveId).toArray().length > 0;
  }

  /**
   * An error from the other space during a move, told apart: it ran and threw (`remote`), or it could not
   * be reached. Only the kind and error name are logged, never text, which could hold item titles or names.
   */
  private logMove(e: unknown, tries: number) {
    const remote = typeof e === "object" && e !== null && (e as { remote?: unknown }).remote === true;
    console.error("move delivery failed", {
      kind: remote ? "other_space_error" : "unreachable",
      error: e instanceof Error ? e.name : "unknown",
      tries,
      spaceId: this.spaceId(),
    });
  }

  /**
   * A move the other space refused (or never took): the items return here, with a private item's chat lines.
   * Someone who has left since still gets their items back, as with anything a person leaves in a space.
   */
  private takeBack(actorId: string, items: Item[], lines: string | null) {
    const state = this.load();
    if (items.some((i) => state.items[i.id])) return;
    const at = new Date().toISOString();
    const back = lines ? (JSON.parse(lines) as SpaceEvent[]) : [];
    const events = this.commit([
      { type: "item.arrived", actorId, commandId: null, at, payload: { items } },
      ...back.map(
        ({ type, actorId, at, payload }) =>
          ({ type, actorId, commandId: null, at, payload }) as UnsequencedEvent,
      ),
    ]);
    this.publish(events);
  }

  override async alarm(): Promise<void> {
    const dueBy = Date.now();
    const pending = this.pendingIndex();
    await Promise.all([
      this.deliver(dueBy),
      this.countGoals(dueBy),
      pending && pending.retryAt <= dueBy ? this.updateIndex(pending.seq, dueBy) : undefined,
    ]);
    await this.scheduleAlarm();
  }

  /** Each kind of work keeps its own deadline; either can wake the room. */
  private scheduleAlarm(): Promise<void> {
    const move = this.ctx.storage.sql
      .exec<{ at: number | null }>("SELECT MIN(retry_at) AS at FROM outbox")
      .toArray()[0]?.at;
    const count = this.ctx.storage.sql
      .exec<{ at: number | null }>("SELECT MIN(retry_at) AS at FROM pending_counts")
      .toArray()[0]?.at;
    const at = Math.min(move ?? Infinity, count ?? Infinity, this.pendingIndex()?.retryAt ?? Infinity);
    return at < Infinity ? this.ctx.storage.setAlarm(at) : this.ctx.storage.deleteAlarm();
  }

  /**
   * Everything after `afterSeq` that this person may see. A "went private" notice names item IDs, so it goes
   * only to someone who was in the space when it happened (after their first join), whatever cursor they
   * send. Without a join in the log, they get it: a stale item is worse than an ID.
   */
  async eventsAfter(
    afterSeq: number,
    userId: string,
  ): Promise<{ after: number; upTo: number; more: boolean; events: SpaceEvent[] } | null> {
    const state = this.load();
    if (!state.members[userId]) return null;
    const events = this.readLog(afterSeq, MAX_EVENTS_PER_BATCH);
    const upTo = events.length === MAX_EVENTS_PER_BATCH ? events.at(-1)!.seq : state.seq;
    const wentPrivate = (e: SpaceEvent) =>
      e.type === "item.visibility" && e.payload.visibility === "owner" && e.actorId !== userId;
    // Looked up only when there is such a notice, because it can read much of a long log.
    const joined = events.some(wentPrivate) ? this.firstJoin(userId) : null;
    return {
      after: afterSeq,
      upTo,
      more: upTo < state.seq,
      events: events.filter(
        (e) => canSee(state, userId, e) && !(joined !== null && e.seq < joined && wentPrivate(e)),
      ),
    };
  }

  /** The number of this person's first join, or null if the log has none. */
  private firstJoin(userId: string): number | null {
    return this.ctx.storage.sql
      .exec<{ seq: number | null }>(
        "SELECT MIN(seq) AS seq FROM events WHERE type = 'member.joined' AND json_extract(payload, '$.member.userId') = ?",
        userId,
      )
      .one().seq;
  }

  // --- Live connections ---

  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("upgrade") !== "websocket")
      return new Response("Expected a WebSocket", { status: 426 });
    const userId = request.headers.get(USER_HEADER);
    if (!userId || !this.load().members[userId])
      return new Response("Not a member of this space", { status: 403 });
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server, [userId]);
    server.serializeAttachment({ userId } satisfies SocketInfo);
    this.broadcastPresence();
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const info = ws.deserializeAttachment() as SocketInfo;
    const { userId } = info;
    let msg: ClientMessage;
    try {
      msg = ClientMessage.parse(JSON.parse(typeof data === "string" ? data : new TextDecoder().decode(data)));
    } catch {
      this.send(ws, { t: "error", reason: "Unreadable message." });
      return;
    }
    switch (msg.t) {
      case "hello": {
        if (msg.v > PROTOCOL_VERSION || msg.v < MIN_PROTOCOL_VERSION) {
          this.send(ws, { t: "error", reason: "Please update Buildpair to keep syncing." });
          ws.serializeAttachment({ ...info, refused: true } satisfies SocketInfo);
          return;
        }
        let after = msg.afterSeq;
        // Send everything missed, in batches.
        for (;;) {
          const batch = await this.eventsAfter(after, userId);
          if (!batch) return;
          const { more: _, ...events } = batch;
          this.send(ws, { t: "events", ...events });
          if (batch.upTo >= this.load().seq) break;
          after = batch.upTo;
        }
        return;
      }
      case "cmd": {
        // A resent change that already landed costs nothing; reconnecting resends the whole queue.
        const fresh = !(await this.hasAppliedCommand(msg.cmd, userId));
        if (fresh && !(await withinLimit(this.env.WRITE_LIMIT, `write:${userId}`))) {
          this.send(ws, { t: "busy", id: msg.cmd.id, reason: SLOW_DOWN });
          return;
        }
        const result = await this.runCommand(msg.cmd, userId);
        this.send(
          ws,
          result.ok
            ? { t: "ack", id: msg.cmd.id, seq: result.seq }
            : { t: "reject", id: msg.cmd.id, reason: result.reason },
        );
        return;
      }
      case "typing": {
        const now = Date.now();
        const saved = info.typing;
        const win =
          saved && now >= saved.start && now - saved.start < TYPING_WINDOW_MS
            ? saved
            : { start: now, count: 0 };
        if (win.count >= MAX_TYPING_PER_WINDOW) return;
        // A connection that outlived its person's membership (left, removed, erased) neither says nor hears anything.
        const members = this.load().members;
        if (!members[userId]) return;
        win.count++;
        ws.serializeAttachment({ ...info, typing: win } satisfies SocketInfo);
        for (const other of this.ctx.getWebSockets()) {
          if (other === ws) continue;
          if (members[(other.deserializeAttachment() as SocketInfo).userId])
            this.send(other, { t: "typing", userId });
        }
        return;
      }
    }
  }

  override async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    closeQuietly(ws, code, reason);
    this.broadcastPresence();
  }

  private send(ws: WebSocket, msg: ServerMessage) {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // The socket closed between our check and the send; the client will catch up on reconnect.
    }
  }

  private broadcastPresence() {
    const sockets = this.ctx.getWebSockets();
    // Only people who are in the space now: a connection that outlived its membership is not "online" here and
    // is sent nothing.
    const members = this.load().members;
    const inRoom = sockets.filter((s) => members[(s.deserializeAttachment() as SocketInfo).userId]);
    const online = [...new Set(inRoom.map((s) => (s.deserializeAttachment() as SocketInfo).userId))];
    for (const s of inRoom) this.send(s, { t: "presence", online });
  }

  private pendingIndex(): PendingIndex | undefined {
    const row = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'pending_index'")
      .toArray()[0];
    return row ? (JSON.parse(row.value) as PendingIndex) : undefined;
  }

  private savePendingIndex(pending: PendingIndex) {
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('pending_index', ?)",
      JSON.stringify(pending),
    );
  }

  private indexQueue: Promise<unknown> = Promise.resolve();

  /** Write in order, so an older edit can't overwrite a newer one while D1 is answering. */
  private updateIndex(seq: number, dueBy = Infinity): Promise<void> {
    const run = this.indexQueue.then(() => this.writeIndex(seq, dueBy));
    this.indexQueue = run.catch(() => undefined);
    return run;
  }

  private async writeIndex(seq: number, dueBy: number) {
    const pending = this.pendingIndex();
    if (!pending || pending.seq !== seq || pending.retryAt > dueBy) return;
    // Leave another alarm waiting even if the room stops during the write.
    const tries = pending.tries + 1;
    this.savePendingIndex({ ...pending, tries, retryAt: Date.now() + moveRetryDelay(tries) });
    await this.scheduleAlarm();
    if (this.pendingIndex()?.seq !== seq) return;
    const { name, purpose, color, symbol, archived } = this.load();
    try {
      // Discover first: strangers seeing an archived space matters more than a stale list.
      if (pending.delist && !(await this.syncListing())) throw new Error("listing");
      // Archiving ends invitations for good, so bringing the space back revives none.
      if (pending.delist)
        await drizzle(this.env.DB).delete(invitations).where(eq(invitations.spaceId, this.spaceId()));
      await drizzle(this.env.DB)
        .update(spaces)
        .set({ name, purpose, color, symbol: symbol ? symbolToText(symbol) : null, archived })
        .where(eq(spaces.id, this.spaceId()));
      // A later edit or a deleted space may have changed the pending record during the write.
      if (this.pendingIndex()?.seq === seq)
        this.ctx.storage.sql.exec("DELETE FROM meta WHERE key = 'pending_index'");
    } catch {
      console.error("space index update failed", { spaceId: this.spaceId() });
    }
    await this.scheduleAlarm();
  }

  private listed(): boolean {
    return (
      this.ctx.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'listed'").toArray()[0]
        ?.value === "1"
    );
  }

  /** Owners only: show this space on Discover, or take it off. */
  async setListed(on: boolean, actorId: string): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (this.load().members[actorId]?.role !== "owner")
      return { ok: false, reason: "Only the space's owner can show it on Discover." };
    if (on && this.load().archived)
      return {
        ok: false,
        reason: "This space is archived, so it can't be on Discover. Bring it back first.",
      };
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO meta (key, value) VALUES ('listed', ?)",
      on ? "1" : "0",
    );
    // Behind any write still on its way, so turning it off always has the last word.
    const done = await this.syncListing();
    if (!done) return { ok: false, reason: "Couldn't update Discover just now. Try again in a moment." };
    return { ok: true };
  }

  private countQueue: Promise<unknown> = Promise.resolve();

  /** Count the finished goals still waiting, one batch at a time. Never throws. */
  private countGoals(dueBy = Date.now()): Promise<void> {
    const run = this.countQueue.then(() => this.writeCounts(dueBy));
    this.countQueue = run.catch(() => undefined);
    return run.catch(() => console.error("goal count failed", { spaceId: this.spaceId() }));
  }

  /**
   * Each waiting goal is counted once its try comes up. The next try is saved before the write, so a room that
   * stops mid-write tries again by alarm, later each time. If D1 applies a count and the answer is lost (or the room stops right then), the
   * retry counts that goal once more (one too many, rare; there is no place to keep a "counted" mark without a
   * D1 migration). Goals that went private, were deleted or reopened, and owners who no longer exist, are dropped.
   */
  private async writeCounts(dueBy: number) {
    const store = this.ctx.storage.sql;
    const due = store
      .exec<{ seq: number }>("SELECT seq FROM pending_counts WHERE retry_at <= ? ORDER BY seq", dueBy)
      .toArray();
    for (const { seq } of due) {
      const row = store
        .exec<{ item_id: string; user_id: string; tries: number; retry_at: number }>(
          "SELECT item_id, user_id, tries, retry_at FROM pending_counts WHERE seq = ?",
          seq,
        )
        .toArray()[0];
      if (!row || row.retry_at > dueBy) continue;
      const drop = () => store.exec("DELETE FROM pending_counts WHERE seq = ?", seq);
      const item = this.load().items[row.item_id];
      if (
        !item ||
        item.ownerId !== row.user_id ||
        item.kind !== "goal" ||
        item.status !== "done" ||
        item.visibility !== "space"
      ) {
        drop();
        continue;
      }
      const tries = row.tries + 1;
      store.exec(
        "UPDATE pending_counts SET tries = ?, retry_at = ? WHERE seq = ?",
        tries,
        Date.now() + moveRetryDelay(tries),
        seq,
      );
      await this.scheduleAlarm();
      try {
        const db = drizzle(this.env.DB);
        const owner = await db.select({ id: user.id }).from(user).where(eq(user.id, row.user_id)).get();
        if (owner)
          await db
            .insert(profileStats)
            .values({ userId: row.user_id, goalsFinished: 1 })
            .onConflictDoUpdate({
              target: profileStats.userId,
              set: { goalsFinished: sql`${profileStats.goalsFinished} + 1` },
            });
        drop();
      } catch {
        console.error("goal count failed", { spaceId: this.spaceId() });
      }
    }
    await this.scheduleAlarm();
  }

  private listingQueue: Promise<unknown> = Promise.resolve();
  /** What was last written to Discover ("" for removed), so unchanged listings aren't rewritten. Lost on wake. */
  private lastListing: string | null = null;

  /** Bring the Discover listing in line with the space, one write at a time and in order. */
  private syncListing(): Promise<boolean> {
    const run = this.listingQueue.then(() => this.writeListing());
    this.listingQueue = run.catch(() => undefined);
    return run;
  }

  /**
   * What strangers see on Discover: only the owner's shared, open, top-level goals and habits, never
   * private items. Unlisted (or failing to write) means the row is removed, so nothing stale stays up.
   */
  private async writeListing(): Promise<boolean> {
    const db = drizzle(this.env.DB);
    const spaceId = this.spaceId();
    const remove = async () => {
      if (this.lastListing === "") return true;
      try {
        await db.delete(listings).where(eq(listings.spaceId, spaceId));
        this.lastListing = "";
        return true;
      } catch {
        this.lastListing = null;
        console.error("listing removal failed", { spaceId });
        return false;
      }
    };
    if (!this.listed()) return remove();
    const state = this.load();
    const owner = Object.values(state.members).find((m) => m.role === "owner");
    if (!owner) return remove();
    try {
      // Their account's name, not the one copied into the space, and never a piece of their email.
      const account = await db.select({ name: user.name }).from(user).where(eq(user.id, owner.userId)).get();
      const first = (account?.name ?? "").trim().split(/\s+/)[0] ?? "";
      const goals = Object.values(state.items)
        .filter(
          (i) =>
            i.ownerId === owner.userId &&
            i.visibility === "space" &&
            i.status === "open" &&
            !i.parentId &&
            (i.kind === "goal" || i.kind === "habit"),
        )
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
        .slice(0, 5)
        .map((i) => ({ title: i.title, kind: i.kind }));
      const content = {
        spaceId,
        ownerId: owner.userId,
        name: state.name,
        purpose: state.purpose,
        symbol: state.symbol ? symbolToText(state.symbol) : null,
        ownerName: first || "The owner",
        goals: JSON.stringify(goals),
        people: Object.keys(state.members).length,
      };
      const key = JSON.stringify(content);
      if (key === this.lastListing) return true;
      const row = { ...content, updatedAt: new Date() };
      // Turned off while we looked things up: the queued removal after this one handles it.
      if (!this.listed()) return remove();
      // Unknown until the answer: a lost one may have written the row, and then removing it must not be skipped.
      this.lastListing = null;
      await db.insert(listings).values(row).onConflictDoUpdate({ target: listings.spaceId, set: row });
      this.lastListing = key;
      return true;
    } catch {
      console.error("listing update failed", { spaceId });
      await remove();
      return false;
    }
  }

  /** Send new events to open sockets (filtered per person) and poke each member's inbox. */
  private publish(events: SpaceEvent[]) {
    if (!events.length) return;
    const state = this.load();
    // A listed space's Discover card follows its changes.
    if (this.listed()) this.ctx.waitUntil(this.syncListing());
    // Finished shared goals (saved in `commit`) count toward the owner's profile.
    if (events.some((e) => e.type === "item.completed")) this.ctx.waitUntil(this.countGoals());
    const after = events[0]!.seq - 1;
    for (const ws of this.ctx.getWebSockets()) {
      const { userId, refused } = ws.deserializeAttachment() as SocketInfo;
      if (refused || !state.members[userId]) continue;
      this.send(ws, {
        t: "events",
        after,
        upTo: state.seq,
        events: events.filter((e) => canSee(state, userId, e)),
      });
    }
    const spaceId = this.spaceId();
    // Only the person who added an item can change it, so their hub alone looks at its reminders again.
    // Archiving a space, or bringing it back, holds or frees everyone's.
    const changed = new Set(events.filter((e) => e.type.startsWith("item.")).map((e) => e.actorId));
    const tell = state.archived ? new Map() : newsFor(state, events);
    const pokes = Object.keys(state.members)
      .filter((userId) => events.some((e) => canSee(state, userId, e)))
      .map((userId) =>
        this.env.USER_HUB.get(this.env.USER_HUB.idFromName(userId)).poke(
          spaceId,
          state.seq,
          changed.has(userId) || events.some((e) => e.type === "space.archived"),
          tell.get(userId),
        ),
      );
    // Pokes are best-effort: a missed poke only delays catch-up until the next connect.
    this.ctx.waitUntil(Promise.allSettled(pokes));
  }
}

/**
 * Who a batch of new events may be news to, and from which position: everyone who may see a line that counts as a
 * message for them, never its writer, and the writer of a line that got a reaction. Worked out once per batch, so a
 * busy space costs one small note on the poke it sends anyway. Whether it is told is up to each person's hub.
 */
export function newsFor(
  state: SpaceState,
  events: SpaceEvent[],
): Map<string, Partial<Record<NewsKind, number>>> {
  const out = new Map<string, Partial<Record<NewsKind, number>>>();
  const note = (userId: string, kind: NewsKind, seq: number) => {
    if (!state.members[userId]) return;
    const had = out.get(userId) ?? {};
    if (had[kind] === undefined) out.set(userId, { ...had, [kind]: seq });
  };
  for (const e of events) {
    if (e.type === "message.posted") {
      const m = e.payload.message;
      // A nudge is news to the person nudged alone.
      const who = m.kind === "nudge" ? (m.targetId ? [m.targetId] : []) : Object.keys(state.members);
      for (const userId of who)
        if (countsFor(m, userId) && canSee(state, userId, e)) note(userId, "messages", e.seq);
    } else if (e.type === "reaction.toggled" && e.payload.on) {
      const m = state.messages.find((x) => x.id === e.payload.messageId);
      if (m && m.authorId !== e.payload.userId && canSee(state, m.authorId, e))
        note(m.authorId, "highFives", e.seq);
    }
  }
  return out;
}
