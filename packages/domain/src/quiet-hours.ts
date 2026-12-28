import { zonedTime } from "./reminders";

const DAY_MS = 86_400_000;

/** The day and time a clock in `zone` shows at a moment, as "2027-03-14T02:30:00.000", so two compare as text. */
const wallClock = (zone: string) => {
  const clock = new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    fractionalSecondDigits: 3,
  });
  return (ms: number) => {
    const p = Object.fromEntries(clock.formatToParts(ms).map((x) => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}.${p.fractionalSecond}`;
  };
};

/**
 * If it is quiet at `now`, the moment (ms) that ends, or null when it isn't quiet. `from` and `until` are HH:MM on
 * the clock in `zone`, and an `until` before `from` is on the next day. It is quiet from exactly the start until
 * exactly the end. On a day the clocks change, a time they skip is the moment of the change, and one that comes
 * twice is the first of the two. The same time twice is never quiet.
 */
export function quietUntil(now: number, from: string, until: string, zone: string): number | null {
  if (from === until) return null;
  const shows = wallClock(zone);
  /** The first moment the clock shows this time or a later one. */
  const moment = (day: string, time: string) => {
    let at = zonedTime(day, time, zone);
    const target = `${day}T${time}:00.000`;
    if (shows(at) === target) return at;
    // Skipped: zonedTime is just after the change, by as much as was skipped. Close in on the change itself.
    let before = at - DAY_MS;
    while (at - before > 1) {
      const middle = Math.floor((at + before) / 2);
      if (shows(middle) < target) before = middle;
      else at = middle;
    }
    return at;
  };
  const plus = (day: string, n: number) =>
    new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);
  const today = shows(now).slice(0, 10);
  // Quiet hours that began yesterday can still be on.
  for (const day of [plus(today, -1), today]) {
    const end = moment(until < from ? plus(day, 1) : day, until);
    if (now >= moment(day, from) && now < end) return end;
  }
  return null;
}
