import { describe, expect, it } from "vitest";
import {
  ago,
  clockTime,
  dueLabel,
  localToday,
  namesLine,
  peopleLine,
  repeatsLine,
  timeLabel,
} from "./format";

describe("format", () => {
  it("writes local dates as YYYY-MM-DD", () => {
    expect(localToday(new Date(2026, 0, 5, 23, 30))).toBe("2026-01-05");
  });

  it("labels due dates relative to today and flags late ones", () => {
    expect(dueLabel("2026-10-15", "2026-10-15")).toEqual({ text: "Today", late: false });
    expect(dueLabel("2026-10-16", "2026-10-15")).toEqual({ text: "Tomorrow", late: false });
    expect(dueLabel("2026-10-14", "2026-10-15")).toEqual({ text: "Yesterday", late: true });
    expect(dueLabel("2026-10-01", "2026-10-15").late).toBe(true);
    expect(dueLabel("2026-12-24", "2026-10-15").late).toBe(false);
  });

  it("names a late day by its weekday only when asked, otherwise by date", () => {
    // Friday, December 18, 2026
    const asked = { pastWeekday: true };
    expect(dueLabel("2026-12-16", "2026-12-18", null, asked)).toEqual({ text: "Wed", late: true });
    expect(dueLabel("2026-12-12", "2026-12-18", null, asked)).toEqual({ text: "Sat", late: true });
    expect(dueLabel("2026-12-11", "2026-12-18", null, asked)).toEqual({ text: "Dec 11", late: true });
    expect(dueLabel("2026-12-17", "2026-12-18", null, asked).text).toBe("Yesterday");
    expect(dueLabel("2026-12-16", "2026-12-18")).toEqual({ text: "Dec 16", late: true });
    expect(dueLabel("2026-12-21", "2026-12-18")).toEqual({ text: "Mon", late: false });
  });

  it("says in a sentence how a to-do repeats", () => {
    expect(repeatsLine({ kind: "week", days: [5] })).toBe("Repeats every Friday");
    expect(repeatsLine({ kind: "week", days: [4, 1] })).toBe("Repeats every Monday and Thursday");
    expect(repeatsLine({ kind: "week", days: [0, 1, 3] })).toBe("Repeats every Monday, Wednesday and Sunday");
    expect(repeatsLine({ kind: "week", days: [1, 2, 3, 4, 5] })).toBe("Repeats on weekdays");
    expect(repeatsLine({ kind: "week", days: [6, 0] })).toBe("Repeats on weekends");
    expect(repeatsLine({ kind: "days", every: 1 })).toBe("Repeats every day");
    expect(repeatsLine({ kind: "days", every: 3 })).toBe("Repeats every 3 days");
    expect(repeatsLine({ kind: "month" })).toBe("Repeats every month");
  });

  it("adds the time when there is one", () => {
    expect(dueLabel("2026-10-16", "2026-10-15", "15:30")).toEqual({ text: "Tomorrow 3:30 PM", late: false });
    expect(timeLabel("00:05")).toBe("12:05 AM");
    expect(timeLabel("12:00")).toBe("12:00 PM");
    expect(timeLabel("09:00")).toBe("9:00 AM");
  });

  it("writes the exact time a message was sent", () => {
    expect(clockTime(new Date(2026, 11, 21, 13, 50).toISOString())).toBe("1:50 PM");
    expect(clockTime(new Date(2026, 11, 21, 0, 5).toISOString())).toBe("12:05 AM");
  });

  it("names the other people for a space's header", () => {
    expect(namesLine([])).toBe("Only you");
    expect(namesLine(["Jordan"])).toBe("Jordan");
    expect(namesLine(["Jordan", "Priya"])).toBe("Jordan and Priya");
    expect(namesLine(["Jordan", "Priya", "Sam"])).toBe("Jordan, Priya and Sam");
    expect(namesLine(["Jordan", "Priya", "Sam", "Kim", "Lee"])).toBe("Jordan, Priya and 3 others");
  });

  it("says how long ago something happened", () => {
    const now = Date.parse("2026-10-15T12:00:00Z");
    expect(ago("2026-10-15T11:59:30Z", now)).toBe("now");
    expect(ago("2026-10-15T11:55:00Z", now)).toBe("5 min ago");
    expect(ago("2026-10-15T09:00:00Z", now)).toBe("3 hr ago");
  });

  it("names the people in a space in plain words", () => {
    expect(peopleLine(["You"])).toBe("You");
    expect(peopleLine(["You", "Jordan"])).toBe("You and Jordan");
    expect(peopleLine(["You", "Jordan", "Kim"])).toBe("You, Jordan and 1 other");
    expect(peopleLine(["You", "Jordan", "Kim", "Theo", "Ana"])).toBe("You, Jordan and 3 others");
  });
});
