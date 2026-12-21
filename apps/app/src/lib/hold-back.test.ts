import { applyEvent, emptySpace, type SpaceState } from "@buildpair/domain";
import type { Item, Message } from "@buildpair/protocol";
import { expect, it } from "vitest";
import { holdBack, openSummary, peopleLabel } from "./hold-back";

const ME = "maya";
const THEM = "jordan";
const item = (id: string, ownerId: string): Item => ({
  id,
  kind: "todo",
  title: `title of ${id}`,
  ownerId,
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
  createdAt: "2026-12-20T09:00:00.000Z",
});
const line = (id: string, authorId: string, kind: Message["kind"] = "text"): Message => ({
  id,
  seq: 1,
  authorId,
  kind,
  body: `words of ${id}`,
  itemId: null,
  createdAt: "2026-12-20T09:00:00.000Z",
  ...(kind === "nudge" ? { targetId: THEM } : {}),
});
void applyEvent;

const full: SpaceState = {
  ...emptySpace(),
  seq: 9,
  name: "Life",
  purpose: "Get things done",
  members: {
    [ME]: { userId: ME, role: "owner", name: "Maya" },
    [THEM]: { userId: THEM, role: "supporter", name: "Jordan" },
  },
  former: { gone: "Sam" },
  items: { mine: item("mine", ME), theirs: item("theirs", THEM) },
  messages: [line("a", ME), line("b", THEM), line("c", ME, "nudge")],
  reactions: { a: { "👍": [THEM], "🎉": [ME, THEM] }, b: { "👍": [ME] } },
  endings: { [ME]: "and a coffee", [THEM]: "and a hug" },
  undone: { [THEM]: ["2026-12-20T09:00:00.000Z"] },
};

it("shows none of another person's words, names, items or reactions", () => {
  const held = holdBack(full, ME);
  expect(Object.keys(held.members)).toEqual([ME]);
  expect(held.former).toEqual({});
  expect(Object.keys(held.items)).toEqual(["mine"]);
  // The nudge shows the other person's own ending, so it waits as well.
  expect(held.messages.map((m) => m.id)).toEqual(["a"]);
  expect(held.reactions).toEqual({ a: { "🎉": [ME] } });
  expect(held.endings).toEqual({ [ME]: "and a coffee" });
  expect(JSON.stringify(held)).not.toMatch(/jordan|Jordan|Sam|hug/);
});

it("keeps the person's own things and the space's name, and leaves the original alone", () => {
  const held = holdBack(full, ME);
  expect(held.name).toBe("Life");
  expect(held.seq).toBe(9);
  expect(held.members[ME]?.name).toBe("Maya");
  expect(full.messages).toHaveLength(3);
  expect(Object.keys(full.members)).toHaveLength(2);
});

it("says nothing about how many things are open or who is there until the blocked list is known", () => {
  expect(openSummary(0, "Get fit", false)).toBe("Get fit");
  expect(openSummary(0, "Get fit", true)).toBe("Nothing open · Get fit");
  expect(openSummary(2, "Get fit", true)).toBe("2 things open · Get fit");
  expect(peopleLabel("Life", "Jordan", false)).not.toMatch(/Jordan|people:|alone|only/i);
  expect(peopleLabel("Life", "Jordan", true)).toContain("Jordan");
});
