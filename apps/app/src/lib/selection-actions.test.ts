import { applyEvents, decide, emptySpace, newId, type SpaceState, sequence } from "@buildpair/domain";
import { Command, type Item } from "@buildpair/protocol";
import type { Change } from "@buildpair/sync";
import { describe, expect, it } from "vitest";
import { notesOnTheWay, trackNotesSave } from "./notes";
import { allowed, copyTitle, duplicate, moveAll, type Picked, updateBlock } from "./selection-actions";

const item = (over: Partial<Item> = {}): Item => ({
  id: newId(),
  kind: "todo",
  title: "Call the bank",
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
  createdAt: "2026-12-21T09:00:00.000Z",
  ...over,
});

/** A space run by the real rules, so a copy the room would refuse fails here too. */
function space(...items: Item[]) {
  let state: SpaceState = {
    ...emptySpace(),
    members: { me: { userId: "me", role: "owner", name: "Me" } },
    items: Object.fromEntries(items.map((i) => [i.id, i])),
  };
  const apply = (_: string, change: Change) => {
    const command = Command.parse({ ...change, id: newId(), at: "2026-12-21T10:00:00.000Z" });
    const d = decide(state, command, "me");
    if (!d.ok) return d.reason;
    state = applyEvents(state, sequence(d.events, state.seq));
    return null;
  };
  const env = { userId: "me", itemsOf: () => state.items, hidden: new Set<string>(), apply, newId };
  const added = () => Object.values(state.items).filter((i) => !items.some((o) => o.id === i.id));
  return { env, apply, added, state: () => state };
}
const pick = (...items: Item[]): Picked[] => items.map((i) => ({ item: i, spaceId: "s1" }));

describe("copy titles", () => {
  it("adds (copy) only when it fits", () => {
    expect(copyTitle("Bins")).toBe("Bins (copy)");
    expect(copyTitle("a".repeat(493))).toHaveLength(500);
    expect(copyTitle("a".repeat(494))).toBe("a".repeat(494));
    expect(copyTitle("a".repeat(500))).toBe("a".repeat(500));
  });
});

describe("duplicate", () => {
  it("copies a to-do with its date, time, repeat, notes and privacy, open and without history", () => {
    const bins = item({
      dueOn: "2026-12-22",
      dueTime: "08:00",
      repeat: { kind: "days", every: 7 },
      notes: "Green one",
      visibility: "owner",
      doneOn: ["2026-12-15"],
      skippedOn: ["2026-12-08"],
    });
    const s = space(bins);
    const result = duplicate(pick(bins), s.env);
    expect(result).toMatchObject({ done: [bins.id], failed: 0, problem: null });
    expect(s.added()).toEqual([
      {
        ...bins,
        id: result.copies[0]?.itemId,
        title: "Call the bank (copy)",
        doneOn: [],
        skippedOn: [],
        createdAt: "2026-12-21T10:00:00.000Z",
      },
    ]);
  });

  it("copies a habit, and an item finished since it was picked starts open", () => {
    const run = item({ kind: "habit", timesPerWeek: 3 });
    const call = item();
    const s = space(run, { ...call, status: "done" });
    duplicate(pick(run, call), s.env);
    expect(s.added().map((i) => [i.kind, i.status, i.timesPerWeek])).toEqual([
      ["habit", "open", 3],
      ["todo", "open", null],
    ]);
  });

  it("copies a goal's own open steps once, also when a step is picked too", () => {
    const goal = item({ kind: "goal", title: "Launch" });
    const open = item({ parentId: goal.id, title: "Write" });
    const finished = item({ parentId: goal.id, status: "done" });
    const theirs = item({ parentId: goal.id, ownerId: "you" });
    const going = item({ parentId: goal.id, title: "Being deleted" });
    const s = space(goal, open, finished, theirs, going);
    const result = duplicate(pick(open, goal), { ...s.env, hidden: new Set([going.id]) });
    expect(result.done.sort()).toEqual([goal.id, open.id].sort());
    expect(result.copies).toHaveLength(1);
    const [newGoal, ...steps] = s.added();
    expect(newGoal?.title).toBe("Launch (copy)");
    expect(steps.map((i) => [i.title, i.parentId])).toEqual([["Write", newGoal?.id]]);
  });

  it("puts a copy of a step picked alone under the same goal", () => {
    const goal = item({ kind: "goal" });
    const step = item({ parentId: goal.id });
    const s = space(goal, step);
    duplicate(pick(step), s.env);
    expect(s.added()[0]?.parentId).toBe(goal.id);
  });

  it("says what didn't go through, and copies only the rest", () => {
    const here = item();
    const gone = item();
    const s = space(here);
    const result = duplicate(pick(gone, here), s.env);
    expect(result).toMatchObject({ done: [here.id], failed: 1, problem: "That item no longer exists." });
    expect(s.added()).toHaveLength(1);
  });

  it("reports a step that couldn't be copied, and Undo still covers the goal", () => {
    const goal = item({ kind: "goal" });
    const step = item({ parentId: goal.id });
    const s = space(goal, step);
    let calls = 0;
    const result = duplicate(pick(goal), {
      ...s.env,
      apply: (id, c) => (++calls > 1 ? "Still loading that space." : s.apply(id, c)),
    });
    expect(result.done).toEqual([goal.id]);
    expect(result.copies).toHaveLength(1);
    expect(result.problem).toBe("A step couldn't be copied. Still loading that space.");
  });

  it("is taken back by deleting the listed copies, leaving the originals", () => {
    const goal = item({ kind: "goal" });
    const step = item({ parentId: goal.id });
    const call = item();
    const s = space(goal, step, call);
    const { copies } = duplicate(pick(goal, call), s.env);
    for (const c of copies) s.apply(c.spaceId, { type: "item.delete", payload: { itemId: c.itemId } });
    expect(Object.keys(s.state().items).sort()).toEqual([goal.id, step.id, call.id].sort());
  });
});

describe("move", () => {
  const picked = (i: Item, spaceId: string): Picked => ({ item: i, spaceId });
  const goal = item({ kind: "goal" });
  const step = item({ parentId: goal.id });
  const call = item();
  const there = item();
  const all = [picked(step, "a"), picked(goal, "a"), picked(call, "b"), picked(there, "c")];

  it("skips what is already there and a step whose goal is picked", async () => {
    const sent: string[] = [];
    const result = await moveAll(all, "c", {
      moveIds: {},
      newId,
      move: async (from, id) => sent.push(`${from}:${id}`),
    });
    expect(sent).toEqual([`a:${goal.id}`, `b:${call.id}`]);
    expect(result).toEqual({ done: [step.id, goal.id, call.id], failed: 0, problem: null });
  });

  it("goes on after a failure, and keeps the move ID unless the move was refused", async () => {
    const moveIds: Record<string, string> = {};
    const used: string[] = [];
    let status = 0;
    const env = {
      moveIds,
      newId,
      move: async (_f: string, id: string, _t: string, moveId: string) => {
        used.push(moveId);
        if (id === goal.id) throw Object.assign(new Error("Couldn't reach Buildpair."), { status });
      },
    };
    const result = await moveAll(all, "c", env);
    expect(result).toEqual({ done: [call.id], failed: 2, problem: "Couldn't reach Buildpair." });
    await moveAll([picked(goal, "a")], "c", env);
    expect(used[2]).toBe(used[0]);
    status = 409;
    await moveAll([picked(goal, "a")], "c", env);
    await moveAll([picked(goal, "a")], "c", env);
    expect(used[4]).not.toBe(used[0]);
  });
});

describe("update", () => {
  it("takes exactly one shared item", () => {
    expect(updateBlock(pick(item()))).toBeNull();
    expect(updateBlock([])).toBe("Pick one item to post an update");
    expect(updateBlock(pick(item(), item()))).toBe("Pick one item to post an update");
    expect(updateBlock(pick(item({ visibility: "owner" })))).toBe("Updates on private items aren't shared");
  });
});

describe("notes on their way", () => {
  it("counts a notes save only while it waits for the room", () => {
    trackNotesSave("item-1", "change-1");
    expect(notesOnTheWay("item-1", new Set(["change-1"]))).toBe(true);
    expect(notesOnTheWay("item-1", new Set())).toBe(false);
    expect(notesOnTheWay("item-2", new Set(["change-1"]))).toBe(false);
  });
});

describe("what a selection allows", () => {
  it("offers nothing but Update's refusal when nothing is picked", () => {
    expect(Object.values(allowed([]))).not.toContain(true);
  });
  it("allows Update (U) only for exactly one shared item, and Move (M) for any selection", () => {
    expect(allowed(pick(item()))).toMatchObject({ update: true, move: true });
    expect(allowed(pick(item({ visibility: "owner" })))).toMatchObject({ update: false, move: true });
    expect(allowed(pick(item(), item()))).toMatchObject({ update: false, move: true });
  });
  it("skips no goals and reschedules no habits, unless something else is picked with them", () => {
    const goal = item({ kind: "goal" });
    const habit = item({ kind: "habit", timesPerWeek: 3 });
    expect(allowed(pick(goal))).toMatchObject({ skip: false, reschedule: true });
    expect(allowed(pick(habit))).toMatchObject({ skip: true, reschedule: false });
    expect(allowed(pick(goal, habit))).toMatchObject({ skip: true, reschedule: true });
  });
});
