import { applyEvents, emptySpace } from "@buildpair/domain";
import type { Item } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import type { SpaceSummary } from "./api";
import { plusDays, upcoming } from "./upcoming";
import { dayUnder, moveDate } from "./upcoming-move";

const ID = (n: number) => `01JZ8Q2V9W3X4Y5Z6A7B8C9D${String(n).padStart(2, "0")}`;
const item = (n: number, p: Partial<Item>): Item => ({
  id: ID(n),
  kind: "todo",
  title: `t${n}`,
  ownerId: "me",
  parentId: null,
  visibility: "space",
  status: "open",
  dueOn: null,
  dueTime: null,
  timesPerWeek: null,
  doneOn: [],
  skippedOn: [],
  notes: "",
  repeat: null,
  createdAt: "2026-10-01T00:00:00.000Z",
  ...p,
});
const spaces: SpaceSummary[] = [{ id: "a", name: "Life", purpose: "", role: "owner" }];
const viewWith = (items: Item[]) => ({
  ...applyEvents(emptySpace(), []),
  name: "Life",
  items: Object.fromEntries(items.map((i) => [i.id, i])),
});

describe("upcoming", () => {
  it("adds days across month ends", () => {
    expect(plusDays("2026-10-30", 3)).toBe("2026-11-02");
    expect(plusDays("2026-12-31", 1)).toBe("2027-01-01");
  });

  it("puts each of your dated things on its day, late ones first on the first day, habits apart", () => {
    const view = viewWith([
      item(1, { title: "Dentist", dueOn: "2026-10-18", dueTime: "15:00" }),
      item(2, { title: "Rent", dueOn: "2026-10-14" }),
      item(3, { title: "Pick up kids", dueOn: "2026-10-16", dueTime: "17:30" }),
      item(4, { title: "Far off", dueOn: "2026-11-30" }),
      item(5, { title: "Gym", kind: "habit", timesPerWeek: 4 }),
      item(6, { title: "Done one", dueOn: "2026-10-16", status: "done" }),
      item(7, { title: "Not mine", dueOn: "2026-10-16", ownerId: "sam" }),
    ]);
    const { days, habits } = upcoming(spaces, { a: view }, "me", "2026-10-16");
    expect(days).toHaveLength(7);
    expect(days[0]!.entries.map((e) => [e.item.title, e.late])).toEqual([
      ["Rent", true],
      ["Pick up kids", false],
    ]);
    expect(days[2]!.entries.map((e) => e.item.title)).toEqual(["Dentist"]);
    expect(habits.map((h) => h.item.title)).toEqual(["Gym"]);
    expect(days.flatMap((d) => d.entries).some((e) => e.item.title === "Far off")).toBe(false);
  });

  it("shows a goal's steps only while the goal is open", () => {
    const listed = (goal: Partial<Item> | null) => {
      const steps = [
        item(2, { title: "Late step", parentId: ID(1), dueOn: "2026-10-14" }),
        item(3, { title: "This week", parentId: ID(1), dueOn: "2026-10-18" }),
        item(4, { title: "Habit step", parentId: ID(1), kind: "habit", timesPerWeek: 2 }),
      ];
      const view = viewWith(goal ? [item(1, { kind: "goal", ...goal }), ...steps] : steps);
      const { days, habits } = upcoming(spaces, { a: view }, "me", "2026-10-16");
      return [...days.flatMap((d) => d.entries), ...habits].map((e) => e.item.title);
    };
    const all = ["Late step", "This week", "Habit step"];
    expect(listed({ status: "open" })).toEqual(all);
    expect(listed({ status: "done" })).toEqual([]);
    expect(listed({ status: "wont" })).toEqual([]);
    // Not on this device: hidden, as Today hides it.
    expect(listed(null)).toEqual([]);
  });
});

describe("moving in Upcoming", () => {
  const from = "2026-12-28";
  const dates = ["2026-12-29", "2026-12-30", "2026-12-31", "2027-01-01"];
  const list = { left: 0, right: 500, top: 10, bottom: 900 };
  /** Days as drawn, 40 tall and 10 apart, the one a drop would go to 100 taller. */
  const drawn = (target: string | null) => {
    let top = 0;
    return dates.map((date) => {
      const box = { left: 20, right: 480, top, bottom: top + (date === target ? 140 : 40) };
      top = box.bottom + 10;
      return { date, box };
    });
  };

  it("finds the visible day under the pointer, its gap included, and nothing outside", () => {
    const at = (x: number, y: number) => dayUnder(x, y, list, drawn(null), null);
    expect(at(20, 10)).toBe(dates[0]);
    expect(at(200, 45)).toBe(dates[0]);
    expect(at(200, 50)).toBe(dates[1]);
    expect(at(200, 9)).toBeNull();
    expect(at(480, 60)).toBeNull();
    expect(at(200, 190)).toBeNull();
    expect(dayUnder(200, 60, { ...list, bottom: 60 }, drawn(null), null)).toBeNull();
  });

  it("offers every other day on a slow drag down and back up, although the one it's over grows", () => {
    for (const own of [null, dates[1]!]) {
      let over: string | null = null;
      const seen: string[] = [];
      const others = dates.filter((d) => d !== own);
      const go = (y: number) => {
        // A few frames at rest, each drawn after the answer before it.
        const answers = [0, 1, 2, 3].map(() => {
          over = dayUnder(200, y, list, drawn(over === own ? null : over), over);
          return over;
        });
        expect(new Set(answers.slice(1)).size).toBe(1);
        if (over && over !== own && over !== seen.at(-1)) seen.push(over);
      };
      for (let y = 10; y < 400; y += 3) go(y);
      expect(seen).toEqual(others);
      seen.length = 0;
      for (let y = 400; y >= 10; y -= 3) go(y);
      expect(seen).toEqual([...others].reverse());
    }
  });

  it("moves an overdue repeating to-do and back without writing its time or other fields", () => {
    const repeat = { kind: "days", every: 2 } as const;
    const todo = item(1, { dueOn: from, dueTime: "09:30", repeat });
    const to = "2026-12-30";
    expect(moveDate(todo, "me", to)).toEqual({
      change: { type: "item.edit", payload: { itemId: todo.id, dueOn: to, repeat } },
      undo: { type: "item.edit", payload: { itemId: todo.id, dueOn: from, repeat } },
    });
    expect(moveDate(todo, "me", from)).toBeNull();
    expect(moveDate(todo, "me", null)).toBeNull();
  });

  it("moves your open dated goals and steps, never habits or someone else's rows", () => {
    const goal = item(1, { kind: "goal", dueOn: from });
    const move = (props: Partial<Item>) => moveDate({ ...goal, ...props }, "me", "2026-12-30");
    expect(move({})?.change.payload).toEqual({ itemId: goal.id, dueOn: "2026-12-30" });
    expect(move({ kind: "todo", parentId: ID(2) })).not.toBeNull();
    expect(move({ kind: "habit" })).toBeNull();
    expect(move({ status: "done" })).toBeNull();
    expect(move({ ownerId: "other" })).toBeNull();
    expect(move({ dueOn: null })).toBeNull();
  });
});
