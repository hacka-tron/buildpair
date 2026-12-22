import type { SpaceState } from "@buildpair/domain";

/** A run this long lights the spark. */
export const SPARK_MIN_DAYS = 3;

export interface Spark {
  /** Counted days in the run, today included once both have shown up. */
  days: number;
  /** One finished day was missed; the number waits until both show up again. */
  dimmed: boolean;
}

const formats = new Map<string, Intl.DateTimeFormat>();

/** The calendar day (YYYY-MM-DD) an instant falls on in a time zone. A bad zone name uses the device's. */
export function dayIn(ms: number, timeZone: string): string {
  let f = formats.get(timeZone);
  if (!f) {
    try {
      f = new Intl.DateTimeFormat("en-US", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      });
    } catch {
      f = new Intl.DateTimeFormat("en-US", { year: "numeric", month: "2-digit", day: "2-digit" });
    }
    formats.set(timeZone, f);
  }
  const parts = f.formatToParts(ms);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${part("year")}-${part("month")}-${part("day")}`;
}

/** Whole calendar days from one YYYY-MM-DD to another (not affected by clock changes). */
const between = (from: string, to: string) => {
  const t = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / 86_400_000;
  return t(to) - t(from);
};

/**
 * The space's spark, worked out from what the device holds, or null when it shouldn't show.
 *
 * A day counts when the owner made progress everyone in the space can see (a done line, a goal step done
 * or a progress update on a shared item) and a current supporter posted a message or nudged the owner that
 * same day, in `timeZone`. Skips and "won't do", the owner's plain chat and reflections are not progress.
 * Items only their owner sees never count, on any device, so everyone reads the same number.
 *
 * Reactions carry no time in the state, so they can't be placed on a day and are not counted.
 *
 * Three counted days in a row light it. Today is still open: it adds one once both have shown up, and
 * never dims anything. One finished day missed dims a lit spark and keeps its number; the next day both
 * show up it burns again and goes on from that number (5, missed, both back: 6). Two finished days missed
 * end it, and a run that hasn't lit yet starts over after any missed day.
 */
export function sparkFor(view: SpaceState, now: number, timeZone: string): Spark | null {
  const members = Object.values(view.members);
  const owner = members.find((m) => m.role === "owner");
  // Someone who left counts for nothing, so a space with no supporters now never shows it.
  const supporters = new Set(members.filter((m) => m.role === "supporter").map((m) => m.userId));
  if (!owner || supporters.size === 0) return null;

  const shared = (itemId: string | null | undefined) => {
    const item = itemId ? view.items[itemId] : undefined;
    return item?.visibility === "space" ? item : undefined;
  };
  const progress = new Set<string>();
  const answered = new Set<string>();
  for (const m of view.messages) {
    // Only for lines that count: finding the day is slow, and a chat can be long.
    const day = () => dayIn(Date.parse(m.createdAt), timeZone);
    if (m.authorId === owner.userId) {
      if ((m.kind === "completion" || m.kind === "update") && shared(m.itemId)?.ownerId === owner.userId)
        progress.add(day());
    } else if (supporters.has(m.authorId)) {
      const nudge = m.kind === "nudge" && m.targetId === owner.userId;
      if (((m.kind === "text" || m.kind === "sticker") && (!m.itemId || shared(m.itemId))) || nudge)
        answered.add(day());
    }
  }

  const today = dayIn(now, timeZone);
  const counted = [...progress].filter((d) => answered.has(d) && d <= today).sort();
  let days = 0;
  let last = "";
  for (const day of counted) {
    const missed = last ? between(last, day) - 1 : 0;
    // A lit spark forgives one missed day; anything else starts again.
    days = last && missed === 0 ? days + 1 : last && missed === 1 && days >= SPARK_MIN_DAYS ? days + 1 : 1;
    last = day;
  }
  if (!last || days < SPARK_MIN_DAYS) return null;
  const missed = between(last, today) - 1;
  // Today is open, so only finished days since the last counted one can dim or end it.
  return missed >= 2 ? null : { days, dimmed: missed === 1 };
}

export const sparkLabel = (s: Spark) =>
  `Spark, ${s.days} days running${s.dimmed ? ", dimmed after a missed day" : ""}`;
