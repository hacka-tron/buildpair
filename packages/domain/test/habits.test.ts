import type { Item, Message } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { habitMonth, habitSkips, weeksInRow } from "../src";

const habit = (doneOn: string[], timesPerWeek: number | null = 2) =>
  ({ id: "h", ownerId: "me", doneOn, timesPerWeek }) as Item;

describe("weeks in a row", () => {
  const days = ["2026-12-21", "2026-12-27", "2026-12-31", "2027-01-01", "2027-01-04", "2027-01-10"];
  it("keeps the row across New Year until the new week meets its target on Sunday", () => {
    expect(weeksInRow(habit(days), "2027-01-04")).toBe(2);
    expect(weeksInRow(habit(days), "2027-01-10")).toBe(3);
    expect(weeksInRow(habit(days), "2027-01-11")).toBe(3);
    expect(weeksInRow(habit(days), "2027-01-18")).toBe(0);
  });
  it("uses the current target and counts nothing without one", () => {
    expect(weeksInRow(habit(days, 3), "2027-01-10")).toBe(0);
    expect(weeksInRow(habit(days, null), "2027-01-10")).toBe(0);
  });
});

it("pads a leap month to Monday and Sunday and counts only days in that month", () => {
  const grid = habitMonth(
    habit(["2024-01-31", "2024-02-29", "2024-03-01"]),
    "2024-02",
    "2024-03-02",
    "2024-02-01",
  );
  expect(grid.rows[0]?.slice(0, 4)).toEqual([null, null, null, { day: "2024-02-01", done: false }]);
  expect(grid.rows.at(-1)?.slice(3)).toEqual([{ day: "2024-02-29", done: true }, null, null, null]);
  expect(grid.count).toBe(1);
  expect(grid.previous).toBeNull();
  expect(grid.next).toBe("2024-03");
});

it("fits six weeks and navigates across January without going past today", () => {
  const grid = habitMonth(habit([]), "2023-01", "2023-01-02", "2022-12-15");
  expect(grid.rows).toHaveLength(6);
  expect(grid.rows[0]?.[6]?.day).toBe("2023-01-01");
  expect(grid.previous).toBe("2022-12");
  expect(grid.next).toBeNull();
});

it("keeps skips without chat, newest first, matching only this habit's local days", () => {
  const item = { ...habit([]), skippedOn: ["2026-11-30", "2026-12-01", "2026-12-17"] };
  const line = {
    kind: "skip",
    itemId: "h",
    authorId: "me",
    body: "Away",
    createdAt: "2026-12-02T01:00:00Z",
  } as Message;
  expect(habitSkips(item, [{ ...line, itemId: "other" }, line], "2026-12", () => "2026-12-01")).toEqual([
    { day: "2026-12-17", line: undefined },
    { day: "2026-12-01", line },
  ]);
});
