import type { Item, Message, Repeat } from "@buildpair/protocol";

/** Monday of the week containing `day` (YYYY-MM-DD), as YYYY-MM-DD. */
export function weekStart(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  const offset = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - offset);
  return d.toISOString().slice(0, 10);
}

/** Check-offs in the week containing `today`, against the habit's weekly target. */
export function weekProgress(item: Item, today: string): { done: number; target: number } {
  const start = weekStart(today);
  const end = new Date(`${start}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 7);
  const endDay = end.toISOString().slice(0, 10);
  const done = item.doneOn.filter((d) => d >= start && d < endDay).length;
  return { done, target: item.timesPerWeek ?? 0 };
}

const addDays = (day: string, n: number) => {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** An unfinished week still has time to count, so start with last week in that case. */
export function weeksInRow(item: Item, today: string): number {
  const target = item.timesPerWeek;
  if (!target) return 0;
  const counts = new Map<string, number>();
  for (const day of item.doneOn) {
    if (day > today) continue;
    const monday = weekStart(day);
    counts.set(monday, (counts.get(monday) ?? 0) + 1);
  }
  let week = weekStart(today);
  if ((counts.get(week) ?? 0) < target) week = addDays(week, -7);
  let weeks = 0;
  while ((counts.get(week) ?? 0) >= target) {
    weeks++;
    week = addDays(week, -7);
  }
  return weeks;
}

/** Whole Monday-first rows, with empty places outside the month. */
export function habitMonth(item: Item, month: string, today: string, added: string) {
  const first = `${month}-01`;
  const next = addDays(first, 31).slice(0, 7);
  const done = new Set(item.doneOn);
  const rows = [];
  let count = 0;
  for (let monday = weekStart(first); monday < `${next}-01`; monday = addDays(monday, 7)) {
    rows.push(
      Array.from({ length: 7 }, (_, i) => {
        const day = addDays(monday, i);
        if (!day.startsWith(month)) return null;
        const filled = done.has(day);
        if (filled) count++;
        return { day, done: filled };
      }),
    );
  }
  return {
    rows,
    count,
    previous: month > added.slice(0, 7) ? addDays(first, -1).slice(0, 7) : null,
    next: next <= today.slice(0, 7) ? next : null,
  };
}

/** Habit skips have no line ID on the item. Match the chat time to the person's local day. */
export function habitSkips(item: Item, messages: Message[], month: string, localDay: (at: string) => string) {
  const lines = new Map<string, Message>();
  for (const m of messages) {
    if (m.kind === "skip" && m.itemId === item.id && m.authorId === item.ownerId) {
      const day = localDay(m.createdAt);
      if (!lines.has(day)) lines.set(day, m);
    }
  }
  return item.skippedOn
    .filter((day) => day.startsWith(month))
    .sort()
    .reverse()
    .map((day) => ({ day, line: lines.get(day) }));
}

/**
 * The first date a repeating to-do falls on strictly after `after`. A monthly one keeps its day of the
 * month (`anchor`), landing on the month's last day when it's shorter (Jan 31, Feb 28, Mar 31).
 */
export function nextRepeat(repeat: Repeat, after: string, anchor: string): string {
  if (repeat.kind === "days") {
    // Counted from the anchor, so the rhythm holds even when it's ticked late.
    const step = repeat.every;
    const gap = Math.round(
      (Date.parse(`${after}T00:00:00Z`) - Date.parse(`${anchor}T00:00:00Z`)) / 86_400_000,
    );
    return addDays(anchor, gap < 0 ? 0 : (Math.floor(gap / step) + 1) * step);
  }
  if (repeat.kind === "week") {
    for (let i = 1; i <= 7; i++) {
      const d = addDays(after, i);
      if (repeat.days.includes(new Date(`${d}T00:00:00Z`).getUTCDay())) return d;
    }
    return addDays(after, 7);
  }
  const day = repeat.day ?? Number(anchor.slice(8, 10));
  let y = Number(after.slice(0, 4));
  let m = Number(after.slice(5, 7)) - 1;
  for (;;) {
    const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    const d = `${y}-${String(m + 1).padStart(2, "0")}-${String(Math.min(day, last)).padStart(2, "0")}`;
    if (d > after) return d;
    m++;
    if (m === 12) {
      m = 0;
      y++;
    }
  }
}

/** The first date it falls on counting `from` itself (for a new repeating to-do). */
export function firstRepeat(repeat: Repeat, from: string): string {
  return repeat.kind === "week" ? nextRepeat(repeat, addDays(from, -1), from) : from;
}
