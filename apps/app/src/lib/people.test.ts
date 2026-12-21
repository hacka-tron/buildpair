import { applyEvents, emptySpace, type SpaceState } from "@buildpair/domain";
import type { Item, Message, SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import type { SpaceSummary } from "./api";
import {
  characters,
  NOTE_DAYS,
  NOTE_MAX,
  othersIn,
  peopleWidthFor,
  quietPeople,
  recentWords,
  snippet,
} from "./people";

const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const ago = (days: number, hours = 0) => new Date(NOW - days * 86_400_000 - hours * 3_600_000).toISOString();
const ID = (n: number) => `01JZ8Q2V9W3X4Y5Z6A7B8C9D${String(n).padStart(2, "0")}`;

/** A space with Maya (me, the owner unless `mine` is false), Jordan and Priya. */
function space(
  opts: { mine?: boolean; messages?: Partial<Message>[]; items?: Partial<Item>[]; left?: string[] } = {},
) {
  const owner = opts.mine === false ? "jordan" : "me";
  const join = (userId: string, role: "owner" | "supporter", name: string, seq: number): SpaceEvent => ({
    seq,
    type: "member.joined",
    actorId: userId,
    commandId: null,
    at: ago(30),
    payload: { member: { userId, role, name } },
  });
  const people = [
    ["me", "Maya"],
    ["jordan", "Jordan"],
    ["priya", "Priya"],
  ] as const;
  const events: SpaceEvent[] = [
    {
      seq: 1,
      type: "space.created",
      actorId: owner,
      commandId: null,
      at: ago(30),
      payload: { name: "Ship v1 of Tidepool", purpose: "Ship it" },
    },
    ...people
      .filter(([id]) => !opts.left?.includes(id))
      .map(([id, name], i) => join(id, id === owner ? "owner" : "supporter", name, 2 + i)),
  ];
  const state = applyEvents(emptySpace(), events);
  const messages = (opts.messages ?? []).map((p, i) => ({
    id: ID(50 + i),
    seq: 10 + i,
    authorId: "jordan",
    kind: "text" as const,
    body: "Ten testers by Wednesday feels doable.",
    itemId: null,
    createdAt: ago(1),
    ...p,
  })) as Message[];
  const items = Object.fromEntries(
    (opts.items ?? []).map((p, i) => {
      const item = {
        id: ID(i),
        kind: "todo",
        title: "Thing",
        ownerId: owner,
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
        createdAt: ago(20),
        ...p,
      } as Item;
      return [item.id, item];
    }),
  );
  return { ...state, messages, items } satisfies SpaceState;
}

const mine: SpaceSummary[] = [{ id: "s", name: "Ship v1 of Tidepool", purpose: "", role: "owner" }];
const theirs: SpaceSummary[] = [{ id: "s", name: "Ship v1 of Tidepool", purpose: "", role: "supporter" }];
const nobody = new Set<string>();

describe("recent words from your people", () => {
  it("shows what others said lately, newest first, with who and where", () => {
    const view = space({
      messages: [
        { authorId: "jordan", body: "Ten testers by Wednesday feels doable.", createdAt: ago(2) },
        { authorId: "priya", body: "Landing page looks great.", createdAt: ago(1) },
      ],
    });
    const notes = recentWords(mine, { s: view }, "me", nobody, NOW);
    expect(notes.map((n) => [n.authorName, n.spaceName, n.body])).toEqual([
      ["Priya", "Ship v1 of Tidepool", "Landing page looks great."],
      ["Jordan", "Ship v1 of Tidepool", "Ten testers by Wednesday feels doable."],
    ]);
    expect(notes[0]).toMatchObject({ spaceId: "s", authorId: "priya" });
  });

  it("leaves out your own words, and anything older than the window", () => {
    const view = space({
      messages: [
        { authorId: "me", body: "mine", createdAt: ago(0, 1) },
        { authorId: "jordan", body: "old", createdAt: ago(NOTE_DAYS, 1) },
        { authorId: "jordan", body: "fresh", createdAt: ago(NOTE_DAYS - 1) },
      ],
    });
    expect(recentWords(mine, { s: view }, "me", nobody, NOW).map((n) => n.body)).toEqual(["fresh"]);
  });

  it("takes only what a person wrote: not finished lines, nudges, skips or reflections", () => {
    const view = space({
      messages: [
        { kind: "completion", body: "Publish the changelog" },
        { kind: "nudge", body: "", targetId: "me" },
        { kind: "skip", body: "Not today" },
        { kind: "reflection", body: '{"wins":"a","blockers":"b","next":"c"}' },
        { kind: "update", body: "Shipped the beta" },
        { kind: "text", body: "Nice" },
      ],
    });
    expect(recentWords(mine, { s: view }, "me", nobody, NOW).map((n) => n.body)).toEqual(["Nice"]);
  });

  it("shows one note per person per space, and at most three in all", () => {
    const view = space({
      messages: [
        { authorId: "jordan", body: "first", createdAt: ago(3), seq: 10 },
        { authorId: "jordan", body: "second", createdAt: ago(2), seq: 11 },
        { authorId: "priya", body: "third", createdAt: ago(1), seq: 12 },
      ],
    });
    expect(recentWords(mine, { s: view }, "me", nobody, NOW).map((n) => n.body)).toEqual(["third", "second"]);
    const many = Array.from({ length: 4 }, (_, i) => ({
      id: `sp${i}`,
      name: `Space ${i}`,
      purpose: "",
      role: "owner" as const,
    }));
    const views = Object.fromEntries(
      many.map((s, i) => [s.id, space({ messages: [{ body: `word ${i}`, createdAt: ago(i + 1) }] })]),
    );
    const notes = recentWords(many, views, "me", nobody, NOW);
    expect(notes).toHaveLength(NOTE_MAX);
    expect(notes.map((n) => n.body)).toEqual(["word 0", "word 1", "word 2"]);
  });

  it("clips a long message at a word and keeps it to one line of text", () => {
    const body = `${"word ".repeat(60)}\n\nend`;
    const [note] = recentWords(mine, { s: space({ messages: [{ body }] }) }, "me", nobody, NOW);
    expect(note?.body.length).toBeLessThanOrEqual(141);
    expect(note?.body.endsWith("…")).toBe(true);
    expect(note?.body).not.toMatch(/\s{2}|\n/);
    expect(note?.body).not.toMatch(/\bwor…$/);
  });

  it("never shows a blocked person's words or name", () => {
    const view = space({
      messages: [
        { authorId: "jordan", body: "from the blocked one" },
        { authorId: "priya", body: "from a friend", createdAt: ago(2) },
      ],
    });
    const notes = recentWords(mine, { s: view }, "me", new Set(["jordan"]), NOW);
    expect(JSON.stringify(notes)).not.toMatch(/blocked one|Jordan|jordan/);
    expect(notes.map((n) => n.authorName)).toEqual(["Priya"]);
  });

  it("never shows words from someone who has left or was erased, or from a space you are not in", () => {
    const view = space({ messages: [{ authorId: "jordan", body: "bye" }], left: ["jordan"] });
    expect(recentWords(mine, { s: view }, "me", nobody, NOW)).toEqual([]);
    // You left that space: the list may still name it for a moment, the view no longer has you.
    const left = space({ messages: [{ authorId: "jordan", body: "still here" }], left: ["me"] });
    expect(recentWords(mine, { s: left }, "me", nobody, NOW)).toEqual([]);
    expect(recentWords(mine, {}, "me", nobody, NOW)).toEqual([]);
    expect(recentWords([], { s: space({ messages: [{ body: "gone" }] }) }, "me", nobody, NOW)).toEqual([]);
  });

  it("never shows words tied to someone else's private item", () => {
    const view = space({
      messages: [
        { kind: "update", body: "about the secret", itemId: ID(0) },
        { kind: "update", body: "about one I cannot see", itemId: ID(9) },
        { kind: "text", body: "plain" },
      ],
      items: [{ visibility: "owner", ownerId: "jordan" }],
    });
    expect(recentWords(mine, { s: view }, "me", nobody, NOW).map((n) => n.body)).toEqual(["plain"]);
  });
});

describe("who has gone quiet", () => {
  const quietView = (extra: Partial<Message>[] = []) =>
    space({
      mine: false,
      items: [{}],
      messages: [{ authorId: "jordan", body: "last word", createdAt: ago(9) }, ...extra],
    });

  it("lists spaces you support whose owner has been quiet for a week, longest first", () => {
    expect(quietPeople(theirs, { s: quietView() }, "me", nobody, NOW)).toMatchObject([
      { spaceId: "s", spaceName: "Ship v1 of Tidepool", ownerName: "Jordan", quietDays: 9 },
    ]);
  });

  it("is for supporters only: the owner never hears it", () => {
    const owned: SpaceSummary[] = [{ ...theirs[0]!, role: "owner" }];
    expect(quietPeople(owned, { s: quietView() }, "me", nobody, NOW)).toEqual([]);
    // Even if the list says supporter, a view where you are the owner says nothing.
    const asOwner = space({ items: [{}], messages: [{ authorId: "me", createdAt: ago(20) }] });
    expect(quietPeople(theirs, { s: asOwner }, "me", nobody, NOW)).toEqual([]);
  });

  it("leaves out a blocked owner, a space you left, and a space that is gone", () => {
    expect(quietPeople(theirs, { s: quietView() }, "me", new Set(["jordan"]), NOW)).toEqual([]);
    const left = space({ mine: false, items: [{}], messages: [{ createdAt: ago(9) }], left: ["me"] });
    expect(quietPeople(theirs, { s: left }, "me", nobody, NOW)).toEqual([]);
    expect(quietPeople([], { s: quietView() }, "me", nobody, NOW)).toEqual([]);
  });
});

describe("whether anyone else is here", () => {
  it("counts the people besides you who are not blocked, across your spaces", () => {
    const view = space();
    expect(othersIn(mine, { s: view }, "me", nobody)).toBe(2);
    expect(othersIn(mine, { s: view }, "me", new Set(["jordan", "priya"]))).toBe(0);
    expect(othersIn(mine, { s: space({ left: ["jordan", "priya"] }) }, "me", nobody)).toBe(0);
    expect(othersIn(mine, {}, "me", nobody)).toBe(0);
  });
});

describe("wording", () => {
  it("uses a first name and a plain count of days", async () => {
    const { firstName, quietFor } = await import("./people");
    expect(firstName("Ana Lopez")).toBe("Ana");
    expect(firstName("  Ana ")).toBe("Ana");
    expect(firstName("")).toBe("");
    expect(quietFor(9)).toBe("9 days");
    expect(quietFor(1)).toBe("1 day");
  });
});

describe("the column's width", () => {
  it("is 340 on a wide window, 300 on a middle one, and none where it would squeeze the list", () => {
    expect(peopleWidthFor(1440)).toBe(340);
    expect(peopleWidthFor(1280)).toBe(340);
    expect(peopleWidthFor(1279)).toBe(300);
    expect(peopleWidthFor(1080)).toBe(300);
    expect(peopleWidthFor(1079)).toBe(0);
    expect(peopleWidthFor(900)).toBe(0);
  });
});

describe("cutting a note", () => {
  const family = "👨‍👩‍👧‍👦";
  it("never cuts inside an emoji", () => {
    const text = `${"x".repeat(139)}${family}${family}`;
    const out = snippet(text, 140);
    expect(out).toBe(`${"x".repeat(139)}${family}…`);
    // A flag is two code points, one character.
    const flags = `${"y".repeat(139)}🇳🇴🇳🇴`;
    expect(snippet(flags, 140)).toBe(`${"y".repeat(139)}🇳🇴…`);
  });
  it("falls back to code points where the phone has no Segmenter", () => {
    expect(characters("a🇳🇴", null)).toEqual(["a", "🇳", "🇴"]);
    expect(characters("a🇳🇴")).toEqual(["a", "🇳🇴"]);
    expect(snippet("abcdefghij", 5, null)).toBe("abcde…");
  });
  it("finds a recent line even when an older-looking one comes after it in the log", () => {
    const view = space({
      messages: [
        { authorId: "jordan", body: "recent", createdAt: ago(1), seq: 10 },
        { authorId: "priya", body: "a phone with its clock set back", createdAt: ago(40), seq: 11 },
      ],
    });
    expect(recentWords(mine, { s: view }, "me", nobody, NOW).map((n) => n.body)).toEqual(["recent"]);
  });
});
