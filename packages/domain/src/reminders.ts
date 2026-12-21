import type { Item, ReminderChoice } from "@buildpair/protocol";

/** The time used for an item that has a day and no time. */
export const REMINDER_MORNING = "09:00";

const MINUTES_BEFORE: Record<ReminderChoice, number> = { at: 0, "5m": 5, "30m": 30, "1h": 60, "1d": 0 };
const DAY_MS = 86_400_000;

/** Whether this is a time zone we can work with ("Europe/Berlin"). */
export function isTimeZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * The moment (ms) a clock in `zone` shows this day and time. A time skipped when clocks go forward lands just
 * after the change (2:30 is 3:30). A time that comes twice when they go back is the first of the two.
 */
export function zonedTime(day: string, time: string, zone: string): number {
  const wall = Date.parse(`${day}T${time}:00Z`);
  const clock = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  /** How far the zone's clock is ahead of UTC at a moment. */
  const offset = (ms: number) => {
    const p = Object.fromEntries(clock.formatToParts(ms).map((x) => [x.type, Number(x.value)]));
    return Date.UTC(p.year!, p.month! - 1, p.day, p.hour, p.minute, p.second) - ms;
  };
  // The offsets a day either side: the same, except around a clock change.
  const before = wall - offset(wall - DAY_MS);
  const after = wall - offset(wall + DAY_MS);
  const right = [before, after].filter((ms) => ms + offset(ms) === wall);
  return right.length ? Math.min(...right) : before;
}

/**
 * Whether there is still something to remind of. A one-off to-do skipped on its day is done with for that day, and
 * steps are closed with their goal. The room and the device ask the same question here.
 */
export function stillToDo(item: Item, items: Record<string, Item>): boolean {
  const goal = item.parentId ? items[item.parentId] : undefined;
  const skipped = item.dueOn !== null && item.skippedOn.includes(item.dueOn);
  return item.status === "open" && !skipped && (!goal || goal.status === "open");
}

/** When a reminder is due (ms), for an item's day and time in the person's time zone. */
export function reminderAt(
  dueOn: string,
  dueTime: string | null,
  choice: ReminderChoice,
  zone: string,
): number {
  // A day before is the same time on the calendar day before, also over a clock change.
  const day =
    choice === "1d" ? new Date(Date.parse(`${dueOn}T00:00:00Z`) - DAY_MS).toISOString().slice(0, 10) : dueOn;
  const at = zonedTime(day, dueTime ?? REMINDER_MORNING, zone);
  return dueTime ? at - MINUTES_BEFORE[choice] * 60_000 : at;
}
