import { isTimeZone, reminderAt } from "@buildpair/domain";
import type { InboxClientMessage, InboxMessage, ReminderChoice, Reminders } from "@buildpair/protocol";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { memberships } from "./db/schema";
import type { Env } from "./env";

/** Reminders kept per person. Past this a new one is refused, and the device says so. */
export const MAX_REMINDERS = 500;
/** A reminder that couldn't be shown in time is dropped once it is this late. */
export const REMINDER_LATE_MS = 3_600_000;
/** Every reminder is checked with its room at least this often, in case news of a change got lost. */
export const REMINDER_CHECK_MS = 86_400_000;
/** How long a reminder waits for its item, which may still be on the way from a device. */
export const REMINDER_WAIT_MS = 86_400_000;
/** News from a space is gathered this long, so several changes ask the room once. */
const SOON_MS = 1000;
/** A device's clock may be this far ahead before it counts as wrong. */
const CLOCK_SLACK_MS = 300_000;
/** How long the time of the newest choice for an item is kept. */
const MADE_KEPT_MS = 30 * 86_400_000;
/** Records of choices kept per person, the oldest out. A person can't grow their hub by sending many. */
export const MAX_MADE = 2000;
/** After this many failed tries, about a day of them, a reminder is only checked once a day. */
const MAX_TRIES = 150;
/** The wait after failed try number `tries`: 15 seconds, doubling, at most ten minutes, and later a day. */
export const reminderRetryDelay = (tries: number) =>
  tries > MAX_TRIES ? REMINDER_CHECK_MS : Math.min(15_000 * 2 ** (tries - 1), 600_000);

/** What a room says about one item, to the person who has a reminder on it (see `reminderFacts` in the room). */
export type ReminderFact =
  /**
   * Theirs and still here. `open` is false when it is finished, skipped for that day or won't be done, and while
   * its space is archived (`held`: the reminder is kept, however long that lasts).
   */
  | { at: "here"; open: boolean; held?: boolean; dueOn: string | null; dueTime: string | null }
  | { at: "moved"; to: string }
  /** On its way to another space, which hasn't answered yet. */
  | { at: "moving" }
  /** Never seen here. It may still be on the way from a device. */
  | { at: "unknown" }
  /** Deleted, not theirs, a habit, or they are no longer in the space. */
  | { at: "ended" };

type RemindMessage = Extract<InboxClientMessage, { t: "remind" }>;

type Row = {
  item_id: string;
  space_id: string;
  choice: ReminderChoice;
  since: number;
  set_at: number;
  seen: number;
  plan: string | null;
  done: string | null;
  next_at: number | null;
  check_at: number;
  news_at: number | null;
  tries: number;
  rev: number;
};

/**
 * One person's reminders, kept in their UserHub. It holds the space, the item, the choice and the next time, never
 * a title. The item's date lives in the space's room, so the room is asked whenever something may have changed and
 * again right before a reminder fires. `check_at` is the only thing that wakes the hub: the next reminder, a retry
 * or the daily check, whichever is first.
 */
export class ReminderAgenda {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: Env,
    private readonly tell: (msg: InboxMessage) => void,
    /** Sets the hub's alarm, which also serves the messages waiting to be pushed. */
    private readonly reschedule: () => Promise<void>,
    /** A reminder is due: pushed to the person's browsers, if they have any. */
    private readonly pushDue: (due: {
      userId: string;
      zone: string;
      spaceId: string;
      itemId: string;
    }) => Promise<void>,
  ) {}

  /** Made with the hub's other tables, also on a hub that already holds data. */
  tables() {
    const sql = this.ctx.storage.sql;
    // Whose hub this is, and the time zone their devices last named ("" until one has).
    sql.exec(
      "CREATE TABLE IF NOT EXISTS person (id INTEGER PRIMARY KEY CHECK (id = 1), user_id TEXT NOT NULL, zone TEXT NOT NULL)",
    );
    sql.exec(`CREATE TABLE IF NOT EXISTS reminders (
      item_id TEXT PRIMARY KEY,
      space_id TEXT NOT NULL,
      choice TEXT NOT NULL,
      -- A moment before this is not reminded of: it had already passed when the reminder or the date was set.
      since INTEGER NOT NULL,
      -- When the choice arrived here (or the item moved), for how long to wait for the item.
      set_at INTEGER NOT NULL,
      -- 1 once the room has shown the item, so its absence means it is gone.
      seen INTEGER NOT NULL DEFAULT 0,
      -- The day, time and choice planned for ('' while the item is closed or has no date), and the last one shown.
      plan TEXT,
      done TEXT,
      next_at INTEGER,
      check_at INTEGER NOT NULL,
      -- When news came that hasn't been looked at yet.
      news_at INTEGER,
      tries INTEGER NOT NULL DEFAULT 0,
      -- Goes up with every change here, so an answer from a room that was asked before it is not used.
      rev INTEGER NOT NULL DEFAULT 0
    )`);
    // The device time of the newest choice received for an item, kept after a removal too, so an older choice
    // that arrives later (a device that was offline) can't undo it. Only device times are ever compared here.
    sql.exec(
      "CREATE TABLE IF NOT EXISTS reminder_made (item_id TEXT PRIMARY KEY, made INTEGER NOT NULL, got INTEGER NOT NULL)",
    );
    // For the cleanup by age and by count, which then reads only the oldest rows.
    sql.exec("CREATE INDEX IF NOT EXISTS reminder_made_got ON reminder_made (got)");
  }

  /** False on a hub nobody has connected to since reminders exist, and on one that counts password tries. */
  ready(): boolean {
    return (
      this.ctx.storage.sql
        .exec("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'reminders'")
        .toArray().length > 0
    );
  }

  /** A device connected as this person. */
  owner(userId: string) {
    this.ctx.storage.sql.exec("INSERT OR IGNORE INTO person (id, user_id, zone) VALUES (1, ?, '')", userId);
  }

  /** Whose hub this is, and their time zone ("" while no device has named one). */
  person(): { user_id: string; zone: string } | undefined {
    if (!this.ready()) return undefined;
    return this.ctx.storage.sql
      .exec<{ user_id: string; zone: string }>("SELECT user_id, zone FROM person")
      .toArray()[0];
  }

  /** A browser of this person's named its time zone. The latest device counts, as when one connects. */
  device(userId: string, zone: string | undefined) {
    this.owner(userId);
    if (zone === undefined || !isTimeZone(zone) || zone === this.person()?.zone) return;
    this.ctx.storage.sql.exec("UPDATE person SET zone = ?", zone);
    // A new zone moves every reminder.
    const now = Date.now();
    this.look(now, now);
  }

  /** Choices from a device, with its time zone. Returns what to answer that device when it asked for everything. */
  async receive(msg: RemindMessage): Promise<InboxMessage | null> {
    const sql = this.ctx.storage.sql;
    const now = Date.now();
    const person = this.person();
    if (!person) return null;
    // One we can't work with leaves the last known one, or none, and then reminders count in UTC.
    const zone = isTimeZone(msg.zone) ? msg.zone : person.zone;
    if (zone !== person.zone) sql.exec("UPDATE person SET zone = ?", zone);
    // Connecting is also when missed news is caught up on, and a new zone moves every reminder.
    if (msg.all || zone !== person.zone) this.look(now, now);

    let count = sql.exec<{ n: number }>("SELECT count(*) AS n FROM reminders").one().n;
    const saved: Reminders = {};
    const full: string[] = [];
    const overruled: Record<string, string> = {};
    // Old stamps go, so the table only holds what could still be overtaken. Uses the index on `got`.
    sql.exec("DELETE FROM reminder_made WHERE got < ?", now - MADE_KEPT_MS);
    let stamped = false;
    for (const [itemId, s] of Object.entries(msg.set)) {
      const made = Date.parse(s.at);
      const newest = sql
        .exec<{ made: number }>("SELECT made FROM reminder_made WHERE item_id = ?", itemId)
        .toArray()[0]?.made;
      if (newest !== undefined && made < newest) {
        // An older choice than the one held: it loses, and the device is told what stands.
        const stands = sql
          .exec<{ choice: ReminderChoice }>("SELECT choice FROM reminders WHERE item_id = ?", itemId)
          .toArray()[0]?.choice;
        saved[itemId] = stands ?? null;
        overruled[itemId] = s.at;
        continue;
      }
      // A clock that is far ahead can't hold the stamp for long: it is kept as at most a few minutes ahead.
      const stamp = () => {
        stamped = true;
        sql.exec(
          "INSERT OR REPLACE INTO reminder_made (item_id, made, got) VALUES (?, ?, ?)",
          itemId,
          Math.min(made, now + CLOCK_SLACK_MS),
          now,
        );
      };
      const had = sql
        .exec<{ space_id: string; seen: number }>(
          "SELECT space_id, seen FROM reminders WHERE item_id = ?",
          itemId,
        )
        .toArray()[0];
      if (!s.remind) {
        stamp();
        if (had) count--;
        sql.exec("DELETE FROM reminders WHERE item_id = ?", itemId);
        saved[itemId] = null;
        continue;
      }
      if (!had && count >= MAX_REMINDERS) {
        full.push(itemId);
        continue;
      }
      stamp();
      if (!had) count++;
      // `done` is kept, so sending the same choice again can't show the same reminder twice.
      sql.exec(
        `INSERT INTO reminders (item_id, space_id, choice, since, set_at, check_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (item_id) DO UPDATE SET space_id = excluded.space_id, choice = excluded.choice,
           since = excluded.since, set_at = excluded.set_at, check_at = excluded.check_at, seen = ?,
           plan = NULL, next_at = NULL, news_at = NULL, tries = 0, rev = rev + 1`,
        itemId,
        s.spaceId,
        s.remind,
        // The device's own time, so one set offline still counts. A clock that is ahead doesn't.
        Math.min(Date.parse(s.at), now),
        now,
        now,
        had?.space_id === s.spaceId ? had.seen : 0,
      );
      saved[itemId] = s.remind;
    }
    // Only after new records, and only the oldest few rows are read, through the index.
    if (stamped) {
      const over = sql.exec<{ n: number }>("SELECT count(*) AS n FROM reminder_made").one().n - MAX_MADE;
      if (over > 0)
        sql.exec(
          "DELETE FROM reminder_made WHERE item_id IN (SELECT item_id FROM reminder_made ORDER BY got, rowid LIMIT ?)",
          over,
        );
    }
    await this.reschedule();
    if (Object.keys(saved).length || full.length)
      this.tell({
        t: "reminders",
        reminders: saved,
        ...(full.length ? { full } : {}),
        ...(Object.keys(overruled).length ? { overruled } : {}),
      });
    return msg.all ? { t: "reminders", reminders: this.all(), all: true } : null;
  }

  private all(): Reminders {
    const rows = this.ctx.storage.sql
      .exec<{ item_id: string; choice: ReminderChoice }>("SELECT item_id, choice FROM reminders")
      .toArray();
    return Object.fromEntries(rows.map((r) => [r.item_id, r.choice]));
  }

  /** Ask the rooms again at `at`: about every reminder, or those in one space. Returns whether there are any. */
  private look(at: number, now: number, spaceId?: string): boolean {
    const set = `UPDATE reminders SET news_at = COALESCE(news_at, ?), check_at = MIN(check_at, ?), rev = rev + 1`;
    const sql = this.ctx.storage.sql;
    const done =
      spaceId === undefined
        ? sql.exec(set, now, at)
        : sql.exec(`${set} WHERE space_id = ?`, now, at, spaceId);
    return done.rowsWritten > 0;
  }

  /** This person's items in a space changed (a poke). */
  async news(spaceId: string): Promise<void> {
    if (!this.ready()) return;
    const now = Date.now();
    if (this.look(now + SOON_MS, now, spaceId)) await this.reschedule();
  }

  /**
   * They left the space or were removed. The room is asked, because an item may have moved away just before, and
   * then its reminder goes along. The others end. If this gets lost, the next check finds out.
   */
  async left(spaceId: string): Promise<void> {
    if (!this.ready()) return;
    const now = Date.now();
    if (this.look(now, now, spaceId)) await this.reschedule();
  }

  /** The account is being deleted. */
  async erase(): Promise<void> {
    this.ctx.storage.sql.exec("DELETE FROM reminders");
    this.ctx.storage.sql.exec("DELETE FROM reminder_made");
    this.ctx.storage.sql.exec("DELETE FROM person");
  }

  /** When the hub next has to look at a reminder, or null when there are none. */
  nextAt(): number | null {
    if (!this.ready()) return null;
    return this.ctx.storage.sql.exec<{ at: number | null }>("SELECT MIN(check_at) AS at FROM reminders").one()
      .at;
  }

  /** The hub's alarm: ask about everything that is due for a look, each space's room once. Never throws. */
  async run(): Promise<void> {
    if (!this.ready()) return;
    const person = this.person();
    if (!person) return;
    const rows = this.ctx.storage.sql
      .exec<Row>("SELECT * FROM reminders WHERE check_at <= ?", Date.now())
      .toArray();
    const spaces = new Map<string, Row[]>();
    for (const row of rows) spaces.set(row.space_id, [...(spaces.get(row.space_id) ?? []), row]);
    const mine = rows.some((r) => !r.seen) ? this.spacesOf(person.user_id) : null;
    // Each space that needs the list handles its failure below; this only keeps an unread one quiet.
    mine?.catch(() => undefined);
    const due: { spaceId: string; itemId: string }[] = [];
    await Promise.all(
      [...spaces].map(async ([spaceId, asked]) => {
        let facts: Record<string, ReminderFact> | null;
        try {
          // A device names the space, so a new one is checked against the person's list before any room is woken.
          const known = asked.some((r) => r.seen) || (await mine)?.has(spaceId);
          facts = known
            ? await this.env.SPACE_ROOM.get(this.env.SPACE_ROOM.idFromName(spaceId)).reminderFacts(
                person.user_id,
                asked.map((r) => r.item_id),
              )
            : {};
        } catch {
          // Said without the space or the person. The tries tell how long it has been going on.
          console.error("reminder check failed", { tries: Math.max(...asked.map((r) => r.tries)) + 1 });
          facts = null;
        }
        due.push(...this.settle(asked, facts));
      }),
    );
    // After they are settled and told to the open devices, so a slow push service holds nothing up.
    const zone = this.person()?.zone || "UTC";
    await Promise.all(
      due.map((d) => this.pushDue({ userId: person.user_id, zone, ...d }).catch(() => undefined)),
    );
    await this.reschedule();
  }

  private async spacesOf(userId: string): Promise<Set<string>> {
    const rows = await drizzle(this.env.DB)
      .select({ id: memberships.spaceId })
      .from(memberships)
      .where(eq(memberships.userId, userId))
      .all();
    return new Set(rows.map((r) => r.id));
  }

  /** Use a room's answer (null: it couldn't be reached) for the reminders it was asked about. Returns those that are due. */
  private settle(
    asked: Row[],
    facts: Record<string, ReminderFact> | null,
  ): { spaceId: string; itemId: string }[] {
    const sql = this.ctx.storage.sql;
    // Read now, not before the wait: another device may have named a new zone, or the account may be gone.
    const zone = this.person()?.zone || "UTC";
    const now = Date.now();
    const ended: Reminders = {};
    const due: { row: Row; dueOn: string | null; dueTime: string | null }[] = [];
    for (const row of asked) {
      const { item_id: id } = row;
      // Changed while the room was asked: it is still due for a look, and the next run asks again.
      if (!sql.exec("SELECT 1 FROM reminders WHERE item_id = ? AND rev = ?", id, row.rev).toArray().length)
        continue;
      const end = () => {
        sql.exec("DELETE FROM reminders WHERE item_id = ?", id);
        ended[id] = null;
      };
      const fact = facts ? (facts[id] ?? { at: "ended" as const }) : null;
      if (fact?.at === "unknown" && (row.seen || now - row.set_at >= REMINDER_WAIT_MS)) end();
      else if (!fact || fact.at === "moving" || fact.at === "unknown") {
        // Not before its next time, if that comes first: a room that is back by then is asked right on time.
        const again = now + reminderRetryDelay(row.tries + 1);
        const next = row.next_at && row.next_at > now ? row.next_at : again;
        sql.exec(
          "UPDATE reminders SET tries = tries + 1, check_at = ? WHERE item_id = ?",
          Math.min(again, next),
          id,
        );
      } else if (fact.at === "ended") end();
      else if (fact.at === "moved")
        sql.exec(
          "UPDATE reminders SET space_id = ?, seen = 0, set_at = ?, tries = 0, check_at = ?, rev = rev + 1 WHERE item_id = ?",
          fact.to,
          now,
          now,
          id,
        );
      else if (this.plan(row, fact, zone, now)) due.push({ row, dueOn: fact.dueOn, dueTime: fact.dueTime });
      else if (this.over(row, fact, zone, now)) end();
    }
    if (Object.keys(ended).length) this.tell({ t: "reminders", reminders: ended });
    for (const { row, dueOn, dueTime } of due)
      this.tell({ t: "due", spaceId: row.space_id, itemId: row.item_id, dueOn, dueTime });
    return due.map(({ row }) => ({ spaceId: row.space_id, itemId: row.item_id }));
  }

  /** Work out the next time from what the room said. True when the reminder is to be shown now. */
  private plan(row: Row, fact: Extract<ReminderFact, { at: "here" }>, zone: string, now: number): boolean {
    const { dueOn, dueTime } = fact;
    const plan = fact.open && dueOn ? `${dueOn} ${dueTime ?? "-"} ${row.choice}` : "";
    const at = plan && dueOn ? reminderAt(dueOn, dueTime, row.choice, zone) : 0;
    // A new date, or open again: only a time still ahead of that change counts.
    const since = row.plan === null || row.plan === plan ? row.since : (row.news_at ?? now);
    const wanted = plan !== "" && plan !== row.done && at >= since;
    const show = wanted && at <= now && now - at <= REMINDER_LATE_MS;
    const next = wanted && at > now ? at : null;
    // Saved before anything is sent, so a hub that stops here doesn't show it twice.
    this.ctx.storage.sql.exec(
      `UPDATE reminders SET seen = 1, plan = ?, since = ?, done = ?, next_at = ?, check_at = ?, news_at = NULL, tries = 0
       WHERE item_id = ?`,
      plan,
      since,
      show ? plan : row.done,
      next,
      Math.min(next ?? Infinity, now + REMINDER_CHECK_MS),
      row.item_id,
    );
    return show;
  }

  /** Finished, with its time more than a day ago: reopening can't bring this reminder back, so it goes. */
  private over(row: Row, fact: Extract<ReminderFact, { at: "here" }>, zone: string, now: number): boolean {
    if (fact.open || fact.held) return false;
    return !fact.dueOn || reminderAt(fact.dueOn, fact.dueTime, row.choice, zone) < now - REMINDER_CHECK_MS;
  }
}
