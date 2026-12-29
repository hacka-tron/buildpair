import { type Message, STICKER_WORDS, type StickerId } from "@buildpair/protocol";
import type { Env } from "./env";
import type { NoticeKind } from "./notices";
import type { PushBox, PushMessage } from "./push";
import { reminderRetryDelay } from "./reminders";
import { safeError } from "./safe-error";

/** What happens in a space that a person can be told about: messages, and high fives and reactions. */
export type NewsKind = Extract<NoticeKind, "messages" | "highFives">;
export const NEWS_KINDS: readonly NewsKind[] = ["messages", "highFives"];

/** How long after a message it is looked at, so one read at once is never told. */
export const NEWS_WAIT_MS = 15_000;
/** One space's notification of one kind changes at most this often. */
export const NEWS_AGAIN_MS = 60_000;
/** A look under way holds its row this long, so a hub that stops halfway looks again once. */
const LEASE_MS = 60_000;
/** A room that can't be asked is asked this many times, then the news waits for the next message. */
const MAX_TRIES = 5;
/** A message notification an hour late says nothing useful any more. */
export const NEWS_TTL_S = 3600;
/** The most people blocked that are passed to a room. */
const MAX_BLOCKED = 1000;
/** The longest a single line is shown, in characters. */
const LINE_MAX = 140;

/**
 * What a room answers about one person's news, in their own view of the space: how many, the newest people (two at
 * most), how many other people, the space's name, the words of a single line, and the emoji of reactions.
 */
export type NewsWords = {
  space: string;
  count: number;
  names: string[];
  others: number;
  text?: string;
  emoji?: string[];
  /** The position of the newest line or reaction counted, so what was told already is not told again. */
  last?: number;
};

export type NewsRow = {
  space_id: string;
  kind: NewsKind;
  since: number;
  newest: number;
  next_at: number | null;
  told_at: number | null;
  /** Told up to this position. */
  told_to: number;
  held: number;
  tries: number;
};

/** A row that was asked about, with what the room said. */
export type Gathered = { row: NewsRow; to: number; words: NewsWords };

/**
 * What a waiting notification of news is about, kept in place of its text: the space, the kind, the position it was
 * told up to and the position told before that. Its words are asked from the room again at every try (`recheck`).
 */
export type NewsRef = { s: string; k: NewsKind; to: number; after: number };

export const refOf = (g: Gathered): NewsRef => ({
  s: g.row.space_id,
  k: g.row.kind,
  to: g.to,
  after: g.row.told_to,
});

/** What the room said has something this person was not told yet. */
export const isNew = (g: Pick<Gathered, "to" | "words">, after: number) =>
  g.words.count > 0 && (g.words.last ?? g.to) > after;

/** A line that counts as a message for `userId`: what a person wrote or sent, and a nudge only for the person nudged. */
export function countsFor(m: Pick<Message, "kind" | "authorId" | "targetId">, userId: string): boolean {
  if (m.authorId === userId) return false;
  if (m.kind === "nudge") return m.targetId === userId;
  return m.kind === "text" || m.kind === "update" || m.kind === "reflection" || m.kind === "sticker";
}

const cut = (text: string, max: number) => {
  const chars = [...text.replace(/\s+/g, " ").trim()];
  return chars.length > max
    ? `${chars
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : chars.join("");
};

/** The words for one line, as a notification shows it. A sticker, a reflection or a nudge says what it is. */
export function lineWords(m: Pick<Message, "kind" | "body">): string {
  if (m.kind === "sticker") {
    const words = STICKER_WORDS[m.body as StickerId];
    return words ? `Sent the sticker ${words}` : "Sent a sticker";
  }
  if (m.kind === "reflection") return "Shared a weekly reflection";
  if (m.kind === "nudge") return "Nudged you 👋";
  return cut(m.body, LINE_MAX);
}

const name = (n: string) => cut(n, 60);

/** "Jordan", "Jordan and Sam", "Jordan and 2 others". */
export function whoWords(names: string[], others: number): string {
  const [first = "Someone", second] = names.map(name);
  if (!second) return others ? `${first} and ${others} other${others === 1 ? "" : "s"}` : first;
  if (!others) return `${first} and ${second}`;
  return `${first} and ${others + 1} others`;
}

/** One space's news as its notification. Null when there is nothing to tell. */
export function newsMessage(kind: NewsKind, spaceId: string, w: NewsWords): PushMessage | null {
  if (w.count <= 0 || (!w.names.length && !w.others)) return null;
  const who = whoWords(w.names, w.others);
  const space = name(w.space);
  if (kind === "highFives")
    return {
      k: "reaction",
      title: space,
      body: `${who} reacted ${(w.emoji ?? []).slice(0, 3).join(" ")}`.trimEnd(),
      tag: `reactions:${spaceId}`,
      spaceId,
    };
  return {
    k: "message",
    title: `${who} in ${space}`,
    body: w.count === 1 && w.text ? w.text : `${w.count} new message${w.count === 1 ? "" : "s"}`,
    tag: `messages:${spaceId}`,
    spaceId,
  };
}

/**
 * What a person may be told about their spaces, kept in their UserHub: per space and kind, from which log position it
 * counts, the newest position, when to look next and when it was last told. Never a text, a title or a name: the room
 * is asked for the words right before they are encrypted (`newsFor`). The hub's own read and seen positions say what
 * was read on any device. Quiet hours hold a row (`held`), and `Notices` tells it with the rest when they end.
 */
export class News {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly push: PushBox,
    /** The one question before anything is told (`Notices.may`). */
    private readonly may: (kind: NewsKind, spaceId: string, now: number) => "now" | "held" | "never",
    private readonly person: () => { user_id: string } | undefined,
    /** The next look may have changed, so the hub sets its alarm. */
    private readonly changed: () => Promise<void>,
  ) {}

  tables() {
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS notice_news (
      space_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      -- Counted after this log position.
      since INTEGER NOT NULL,
      newest INTEGER NOT NULL,
      -- When to look next. Null while nothing waits.
      next_at INTEGER,
      told_at INTEGER,
      -- Found in quiet hours, so it is told with the rest when they end.
      held INTEGER NOT NULL DEFAULT 0,
      tries INTEGER NOT NULL DEFAULT 0,
      -- Told up to this position, so what raises newest without being news to this person tells nothing again.
      told_to INTEGER NOT NULL DEFAULT -1,
      PRIMARY KEY (space_id, kind)
    )`);
    // A table made before it was kept gets it.
    const cols = this.ctx.storage.sql
      .exec<{ name: string }>("SELECT name FROM pragma_table_info('notice_news')")
      .toArray();
    if (!cols.some((c) => c.name === "told_to"))
      this.ctx.storage.sql.exec("ALTER TABLE notice_news ADD COLUMN told_to INTEGER NOT NULL DEFAULT -1");
  }

  ready(): boolean {
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'notice_news'")
        .toArray().length > 0
    );
  }

  /**
   * A room says there may be news of this kind from position `first` on, up to `newest`. Only when this person can be
   * told at all, so what came before notifications or the kind were switched on is never counted.
   */
  async heard(spaceId: string, kind: NewsKind, first: number, newest: number, now = Date.now()) {
    if (!this.ready() || !this.person()) return;
    if (this.may(kind, spaceId, now) === "never" || !(await this.push.active())) {
      this.forget(spaceId, kind);
      return;
    }
    const sql = this.ctx.storage.sql;
    const row = this.row(spaceId, kind);
    if (!row) {
      sql.exec(
        "INSERT INTO notice_news (space_id, kind, since, newest, next_at) VALUES (?, ?, ?, ?, ?)",
        spaceId,
        kind,
        first - 1,
        newest,
        now + NEWS_WAIT_MS,
      );
    } else {
      // A row that waits keeps its moment, so a busy chat can't put it off. A told one waits its minute. What was
      // read on any device is left out when it is looked at, so reading starts the count again.
      const next =
        row.held || row.next_at !== null
          ? row.next_at
          : Math.max(now + NEWS_WAIT_MS, (row.told_at ?? 0) + NEWS_AGAIN_MS);
      sql.exec(
        "UPDATE notice_news SET newest = max(newest, ?), next_at = ? WHERE space_id = ? AND kind = ?",
        newest,
        next,
        spaceId,
        kind,
      );
    }
    await this.changed();
  }

  /** Forget a space (left, muted), a kind (switched off), or everything (no browser, account deleted). */
  forget(spaceId?: string, kind?: NewsKind) {
    if (!this.ready()) return;
    this.ctx.storage.sql.exec(
      "DELETE FROM notice_news WHERE (?1 IS NULL OR space_id = ?1) AND (?2 IS NULL OR kind = ?2)",
      spaceId ?? null,
      kind ?? null,
    );
  }

  private row(spaceId: string, kind: NewsKind): NewsRow | undefined {
    return this.ctx.storage.sql
      .exec<NewsRow>("SELECT * FROM notice_news WHERE space_id = ? AND kind = ?", spaceId, kind)
      .toArray()[0];
  }

  /**
   * How far this person has read the space on any device. A reaction is read once Activity was seen past it, or the
   * chat was read past it.
   */
  private readTo(spaceId: string, kind: NewsKind): number {
    const sql = this.ctx.storage.sql;
    const read =
      sql.exec<{ seq: number }>("SELECT seq FROM reads WHERE space_id = ?", spaceId).toArray()[0]?.seq ?? -1;
    if (kind === "messages") return read;
    const seen =
      sql.exec<{ n: number }>("SELECT n FROM seen WHERE k = ?", `s:${spaceId}`).toArray()[0]?.n ?? -1;
    return Math.max(read, seen);
  }

  /** When the next row is to be looked at, or null. Held rows are `Notices`' to tell. */
  nextAt(): number | null {
    if (!this.ready()) return null;
    return this.ctx.storage.sql
      .exec<{ at: number | null }>("SELECT min(next_at) AS at FROM notice_news WHERE held = 0")
      .one().at;
  }

  /** When the first held row may be told (quiet hours aside), or null. */
  heldAt(): number | null {
    if (!this.ready()) return null;
    return this.ctx.storage.sql
      .exec<{ at: number | null }>("SELECT min(next_at) AS at FROM notice_news WHERE held = 1")
      .one().at;
  }

  /** The hub's alarm: look at each row that is due, and tell it if it may be told now. Never throws. */
  async run(now = Date.now()): Promise<void> {
    if (!this.ready()) return;
    const due = this.ctx.storage.sql
      .exec<NewsRow>("SELECT * FROM notice_news WHERE held = 0 AND next_at <= ? ORDER BY next_at", now)
      .toArray();
    if (!due.length) return;
    // No browser left: nothing waits.
    if (!(await this.push.active())) return this.forget();
    const looked = due.filter((row) => this.sortOut(row, now));
    if (looked.length) {
      // Held while the rooms are asked, so a hub that stops halfway looks again when the lease is over.
      for (const row of looked) this.setNext(row, now + LEASE_MS);
      await this.changed();
      for (const g of await this.gather(looked, now)) {
        const msg = isNew(g, g.row.told_to) ? newsMessage(g.row.kind, g.row.space_id, g.words) : null;
        // Nothing this person was not told yet: looked at again only when there is more.
        if (!msg) {
          if (this.sortOut(g.row, Date.now())) this.settle([g], Date.now(), false);
          continue;
        }
        // What is queued names the space and positions, and is worded again at every try. The claim is judged at
        // its own moment, so quiet hours or a read that began while the room was asked count.
        const sent = await this.push.send(msg, NEWS_TTL_S, now, () => this.claim([g], Date.now()), {
          rows: [refOf(g)],
        });
        // Not queued though it may still be told (the queue was full): asked again later.
        if (!sent && this.sortOut(g.row, Date.now())) this.later(g.row, Date.now());
      }
    }
    await this.changed();
  }

  /**
   * Whether a row may be told now. One that is not allowed is forgotten, one that is read waits for more, and one in
   * quiet hours is held for their end.
   */
  private sortOut(row: Pick<NewsRow, "space_id" | "kind" | "since" | "newest">, now: number): boolean {
    const may = this.may(row.kind, row.space_id, now);
    const cur = this.row(row.space_id, row.kind);
    if (may === "never" || !cur) {
      this.forget(row.space_id, row.kind);
      return false;
    }
    if (Math.max(cur.since, cur.told_to, this.readTo(row.space_id, row.kind)) >= cur.newest) {
      this.setNext(row, null);
      return false;
    }
    if (may === "held") {
      this.ctx.storage.sql.exec(
        "UPDATE notice_news SET held = 1, next_at = 0 WHERE space_id = ? AND kind = ?",
        row.space_id,
        row.kind,
      );
      return false;
    }
    return true;
  }

  private setNext(row: Pick<NewsRow, "space_id" | "kind">, at: number | null) {
    this.ctx.storage.sql.exec(
      "UPDATE notice_news SET next_at = ? WHERE space_id = ? AND kind = ?",
      at,
      row.space_id,
      row.kind,
    );
  }

  /**
   * Ask each row's room what this person sees now between the row's positions, without anyone they blocked. A row
   * whose room says they are no longer there goes. One whose room can't be asked is tried again later. The answer for
   * the others has `words`.
   */
  async gather(rows: NewsRow[], now: number): Promise<Gathered[]> {
    const userId = this.person()?.user_id;
    if (!userId) return [];
    let blocked: string[];
    try {
      blocked = await this.blocked(userId);
    } catch (e) {
      console.error("message notice could not be asked", safeError(e));
      for (const row of rows) this.later(row, now);
      return [];
    }
    const out: Gathered[] = [];
    await Promise.all(
      rows.map(async (row) => {
        const from = Math.max(row.since, this.readTo(row.space_id, row.kind));
        const to = row.newest;
        try {
          const words = await this.ask(userId, row, from, to, blocked);
          // Left, removed or archived: there is nothing to tell from there.
          if (!words) return void this.forget(row.space_id, row.kind);
          out.push({ row, to, words });
        } catch (e) {
          console.error("message notice could not be asked", safeError(e));
          this.later(row, now);
        }
      }),
    );
    return out;
  }

  private async blocked(userId: string): Promise<string[]> {
    const { results } = await this.env.DB.prepare(
      `SELECT blocked_id AS id FROM blocks WHERE blocker_id = ? LIMIT ${MAX_BLOCKED}`,
    )
      .bind(userId)
      .all<{ id: string }>();
    return results.map((r) => r.id);
  }

  private ask(
    userId: string,
    row: Pick<NewsRow, "space_id" | "kind">,
    from: number,
    to: number,
    blocked: string[],
  ) {
    return this.env.SPACE_ROOM.get(this.env.SPACE_ROOM.idFromName(row.space_id)).newsFor(
      userId,
      row.kind,
      from,
      to,
      blocked,
    );
  }

  /**
   * A notification of news is about to be sent (again): what of it is still true now, worded anew by each room. Only
   * rows that may be told now, are still unread, were not told further since, and still have a line or reaction this
   * person may see that they were not told before. That is looked at again once every room has answered, since any of
   * it can change meanwhile. Throws when D1 or a room can't be asked, so the try is made again later.
   */
  async recheck(refs: NewsRef[], now: number): Promise<Gathered[]> {
    const userId = this.person()?.user_id;
    if (!userId || !this.ready()) return [];
    const open = refs.flatMap((ref) => this.standing(ref, now) ?? []);
    if (!open.length) return [];
    const blocked = await this.blocked(userId);
    const out: Gathered[] = [];
    await Promise.all(
      open.map(async ({ ref, row, from }) => {
        const words = await this.ask(userId, row, from, ref.to, blocked);
        if (!words) return void this.forget(ref.s, ref.k);
        const g = { row, to: ref.to, words };
        if (isNew(g, ref.after) && newsMessage(ref.k, ref.s, words)) out.push(g);
      }),
    );
    // In the order they were queued, so the summary reads the same.
    return refs.flatMap((ref) => {
      const still = this.standing(ref, Date.now());
      return out.filter(
        (g) =>
          g.row.space_id === ref.s && g.row.kind === ref.k && still && (g.words.last ?? g.to) > still.from,
      );
    });
  }

  /**
   * Whether what a waiting notification is about may still be told, and from which position it counts. Not when a
   * newer one told further, which this one would cover, or tell a second time.
   */
  private standing(ref: NewsRef, now: number) {
    const row = this.row(ref.s, ref.k);
    if (!row || row.told_to > ref.to || this.may(ref.k, ref.s, now) !== "now") return null;
    const from = Math.max(row.since, this.readTo(ref.s, ref.k));
    return from >= ref.to ? null : { ref, row, from };
  }

  /** Asked again after a wait that grows. */
  later(row: NewsRow, now: number) {
    const tries = row.tries + 1;
    this.ctx.storage.sql.exec(
      // After the last try it waits for the next message, held or not.
      `UPDATE notice_news SET tries = ?, next_at = ?${tries > MAX_TRIES ? ", held = 0" : ""} WHERE space_id = ? AND kind = ?`,
      tries > MAX_TRIES ? 0 : tries,
      tries > MAX_TRIES ? null : now + reminderRetryDelay(tries),
      row.space_id,
      row.kind,
    );
  }

  /**
   * Runs in the same step as the message is queued. False, and nothing is queued, when meanwhile the space was read
   * past it, the kind or space was switched off or quiet hours began. `held` rows are told after quiet hours.
   */
  claim(gathered: Gathered[], now: number, held = false): boolean {
    for (const { row, to } of gathered) {
      const cur = this.row(row.space_id, row.kind);
      if (!cur) return false;
      if (this.may(row.kind, row.space_id, now) !== "now") return false;
      if (Math.max(cur.since, this.readTo(row.space_id, row.kind)) >= to) return false;
      if (Boolean(cur.held) !== held) return false;
    }
    this.settle(gathered, now, true);
    return true;
  }

  /** Told (or found to be nothing): what came in meanwhile waits for its minute. */
  settle(gathered: Pick<Gathered, "row" | "to">[], now: number, told: boolean) {
    for (const { row, to } of gathered) {
      const cur = this.row(row.space_id, row.kind);
      if (!cur) continue;
      const more = cur.newest > to;
      const at = told ? now : cur.told_at;
      this.ctx.storage.sql.exec(
        "UPDATE notice_news SET held = 0, tries = 0, told_at = ?, told_to = ?, next_at = ? WHERE space_id = ? AND kind = ?",
        at,
        told ? Math.max(cur.told_to, to) : cur.told_to,
        more ? Math.max(now + NEWS_WAIT_MS, (at ?? 0) + NEWS_AGAIN_MS) : null,
        row.space_id,
        row.kind,
      );
    }
  }

  /** The held rows that may be told at `now` (quiet hours are over), after leaving out what is read or not allowed. */
  dueHeld(now: number): NewsRow[] {
    if (!this.ready()) return [];
    const rows = this.ctx.storage.sql
      .exec<NewsRow>("SELECT * FROM notice_news WHERE held = 1 AND next_at <= ? ORDER BY rowid", now)
      .toArray();
    return rows.filter((row) => {
      const may = this.may(row.kind, row.space_id, now);
      if (may === "never") this.forget(row.space_id, row.kind);
      else if (Math.max(row.since, row.told_to, this.readTo(row.space_id, row.kind)) >= row.newest)
        this.ctx.storage.sql.exec(
          "UPDATE notice_news SET held = 0, next_at = NULL WHERE space_id = ? AND kind = ?",
          row.space_id,
          row.kind,
        );
      else return may === "now";
      return false;
    });
  }
}
