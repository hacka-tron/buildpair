import type { Item } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { goalDate, goalProgress, pickGoal, toDoCount } from "./goal";

let n = 0;
const item = (over: Partial<Item>): Item => ({
  id: `01JZ8Q2V9W3X4Y5Z6A7B8C9D${String(n++).padStart(2, "0")}`,
  kind: "todo",
  title: "x",
  ownerId: "maya",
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
  createdAt: "2026-12-01T09:00:00.000Z",
  ...over,
});

describe("pickGoal", () => {
  it("is nothing without an open goal", () => {
    expect(pickGoal([item({}), item({ kind: "goal", status: "done" })])).toBeUndefined();
    expect(pickGoal([])).toBeUndefined();
  });

  it("ignores a goal's steps even if they are goals", () => {
    const goal = item({ kind: "goal", dueOn: "2027-01-15" });
    expect(pickGoal([item({ kind: "goal", parentId: goal.id }), goal])).toBe(goal);
  });

  it("takes the goal due soonest, an undated one last, then the oldest", () => {
    const late = item({ kind: "goal", dueOn: "2027-03-01" });
    const soon = item({ kind: "goal", dueOn: "2027-01-15" });
    const none = item({ kind: "goal", createdAt: "2026-01-01T00:00:00.000Z" });
    expect(pickGoal([none, late, soon])).toBe(soon);
    expect(pickGoal([late, none])).toBe(late);
    const older = item({ kind: "goal", createdAt: "2026-02-01T00:00:00.000Z" });
    expect(pickGoal([item({ kind: "goal" }), older])).toBe(older);
  });
});

describe("goalProgress", () => {
  it("counts finished steps and leaves out the ones that won't be done", () => {
    const goal = item({ kind: "goal" });
    const steps = [
      item({ parentId: goal.id, status: "done" }),
      item({ parentId: goal.id }),
      item({ parentId: goal.id }),
      item({ parentId: goal.id, status: "wont" }),
      item({}),
    ];
    const all = Object.fromEntries([goal, ...steps].map((i) => [i.id, i]));
    expect(goalProgress(goal, all)).toEqual({
      done: 1,
      total: 3,
      fraction: 1 / 3,
      label: "1 of 3 steps done",
    });
  });

  it("says so when there are no steps yet, and uses the singular for one", () => {
    const goal = item({ kind: "goal" });
    expect(goalProgress(goal, { [goal.id]: goal })).toMatchObject({
      total: 0,
      fraction: 0,
      label: "No steps yet",
    });
    const step = item({ parentId: goal.id });
    expect(goalProgress(goal, { [goal.id]: goal, [step.id]: step }).label).toBe("0 of 1 step done");
  });
});

describe("toDoCount and goalDate", () => {
  it("counts open top-level items except the featured goal", () => {
    const goal = item({ kind: "goal" });
    const items = [goal, item({}), item({}), item({ status: "done" }), item({ parentId: goal.id })];
    expect(toDoCount(items, goal)).toBe(2);
    expect(toDoCount(items, undefined)).toBe(3);
  });

  it("writes the deadline in words, with the year only when it isn't this year", () => {
    expect(goalDate("2026-12-28", "2026-12-21")).toBe("Goal, by December 28");
    expect(goalDate("2027-01-15", "2026-12-21")).toBe("Goal, by January 15, 2027");
    expect(goalDate(null, "2026-12-21")).toBe("Goal");
  });
});
