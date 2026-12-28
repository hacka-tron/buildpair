import type { Message } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { chatRows, newMessages, raisedCell, runs, sharesCard } from "./chat";

let seq = 0;
const line = (
  authorId: string,
  at: string,
  kind: Message["kind"] = "text",
  over: Partial<Message> = {},
): Message => ({
  id: `01JZ8Q2V9W3X4Y5Z6A7B8C9D${String(seq).padStart(2, "0")}`,
  seq: ++seq,
  authorId,
  kind,
  body: "x",
  itemId: null,
  createdAt: at,
  ...over,
});

describe("raisedCell", () => {
  it("restores A when the pointer brushes B and returns before A closes", () => {
    const raise = raisedCell();
    expect(raise("a", "a", true)).toBe("a");
    expect(raise("b", "b", true)).toBe("b");
    // A stayed open, so only B reports a change on the way back.
    expect(raise("b", "b", false)).toBe("a");
    expect(raise("a", "a", false)).toBeNull();
  });

  it("keeps a shared card raised until both lines let go in either order", () => {
    for (const [first, last] of [
      ["a", "b"],
      ["b", "a"],
    ] as const) {
      const raise = raisedCell();
      raise("card", "a", true);
      raise("card", "b", true);
      expect(raise("card", first, false)).toBe("card");
      expect(raise("card", last, false)).toBeNull();
    }
  });
});

describe("chat runs", () => {
  it("groups one person's lines a few minutes apart", () => {
    expect(runs(line("dana", "2026-10-16T12:00:00Z"), line("dana", "2026-10-16T12:04:00Z"))).toBe(true);
  });

  it("starts a new run for another person, a long gap, or a non-text line", () => {
    expect(runs(line("dana", "2026-10-16T12:00:00Z"), line("sam", "2026-10-16T12:01:00Z"))).toBe(false);
    expect(runs(line("dana", "2026-10-16T12:00:00Z"), line("dana", "2026-10-16T12:06:00Z"))).toBe(false);
    expect(
      runs(line("dana", "2026-10-16T12:00:00Z"), line("dana", "2026-10-16T12:01:00Z", "completion")),
    ).toBe(false);
    expect(runs(undefined, line("dana", "2026-10-16T12:01:00Z"))).toBe(false);
  });
});

const small = (m: Message) => m.itemId !== "goal";
const dayLabel = () => "Day";
const OPENED = Date.parse("2026-12-21T13:00:00Z");

describe("newMessages", () => {
  const msgs = () => [
    line("sam", "2026-12-21T12:00:00Z"),
    line("maya", "2026-12-21T12:01:00Z"),
    line("sam", "2026-12-21T12:02:00Z"),
    line("bad", "2026-12-21T12:03:00Z"),
    line("jordan", "2026-12-21T12:04:00Z"),
  ];

  it("counts what others wrote after the saved position, not yours or a blocked person's", () => {
    const m = msgs();
    expect(newMessages(m, m[0]!.seq, "maya", new Set(["bad"]), OPENED)).toEqual({ seq: m[2]!.seq, count: 2 });
  });

  it("is nothing when there is nothing new, or no saved position", () => {
    const m = msgs();
    expect(newMessages(m, m[4]!.seq, "maya", new Set(), OPENED)).toBeNull();
    expect(newMessages(m, undefined, "maya", new Set(), OPENED)).toBeNull();
    expect(newMessages(m, 0, "maya", new Set(["sam", "bad", "jordan"]), OPENED)).toBeNull();
  });
});

describe("newMessages while you read", () => {
  it("leaves out lines written after the space was opened", () => {
    const m = [
      line("sam", "2026-12-21T12:00:00Z"),
      line("sam", "2026-12-21T12:59:00Z"),
      line("sam", "2026-12-21T13:01:00Z"),
    ];
    expect(newMessages(m, m[0]!.seq, "maya", new Set(), OPENED)).toEqual({ seq: m[1]!.seq, count: 1 });
    expect(newMessages(m, m[1]!.seq, "maya", new Set(), OPENED)).toBeNull();
  });
});

describe("chatRows", () => {
  const sorted = (rows: ReturnType<typeof chatRows>) => [...rows].reverse();

  it("marks the first and last line of each run, newest row first", () => {
    const m = [
      line("sam", "2026-12-21T12:00:00Z"),
      line("sam", "2026-12-21T12:01:00Z"),
      line("maya", "2026-12-21T12:02:00Z"),
    ];
    const rows = sorted(
      chatRows(m, {
        blocked: new Set(),
        userId: "maya",
        readUpTo: undefined,
        sharesCard: small,
        dayLabel,
        openedAt: OPENED,
      }),
    );
    expect(rows.map((r) => r.kind)).toEqual(["day", "message", "message", "message"]);
    expect(rows.slice(1).map((r) => (r.kind === "message" ? [r.first, r.last] : null))).toEqual([
      [true, false],
      [false, true],
      [true, true],
    ]);
  });

  it("puts the new-messages line just before the first new line from someone else", () => {
    const m = [
      line("sam", "2026-12-21T12:00:00Z"),
      line("maya", "2026-12-21T12:01:00Z"),
      line("sam", "2026-12-21T12:02:00Z"),
      line("jordan", "2026-12-21T12:03:00Z"),
    ];
    const rows = sorted(
      chatRows(m, {
        blocked: new Set(),
        userId: "maya",
        readUpTo: m[0]!.seq,
        sharesCard: small,
        dayLabel,
        openedAt: OPENED,
      }),
    );
    expect(rows.map((r) => (r.kind === "new" ? `new ${r.count}` : r.kind))).toEqual([
      "day",
      "message",
      "message",
      "new 2",
      "message",
      "message",
    ]);
  });

  it("drops blocked people and breaks the run they sat in", () => {
    const m = [
      line("sam", "2026-12-21T12:00:00Z"),
      line("bad", "2026-12-21T12:01:00Z"),
      line("sam", "2026-12-21T12:02:00Z"),
    ];
    const rows = sorted(
      chatRows(m, {
        blocked: new Set(["bad"]),
        userId: "maya",
        readUpTo: undefined,
        sharesCard: small,
        dayLabel,
        openedAt: OPENED,
      }),
    );
    expect(rows.filter((r) => r.kind === "message")).toHaveLength(2);
  });

  it("starts each day with its label", () => {
    const m = [line("sam", "2026-12-20T12:00:00Z"), line("sam", "2026-12-21T12:00:00Z")];
    const rows = chatRows(m, {
      blocked: new Set(),
      userId: "maya",
      readUpTo: undefined,
      sharesCard: small,
      dayLabel,
      openedAt: OPENED,
    });
    expect(rows.filter((r) => r.kind === "day")).toHaveLength(2);
  });
});

describe("chatRows around the new line", () => {
  it("ends the run above it so the first new line shows its sender again", () => {
    const m = [line("sam", "2026-12-21T12:00:00Z"), line("sam", "2026-12-21T12:01:00Z")];
    const rows = chatRows(m, {
      blocked: new Set(),
      userId: "maya",
      readUpTo: m[0]!.seq,
      sharesCard: small,
      dayLabel,
      openedAt: OPENED,
    }).reverse();
    const flags = rows
      .filter((r) => r.kind === "message")
      .map((r) => (r.kind === "message" ? [r.first, r.last] : []));
    expect(flags).toEqual([
      [true, true],
      [true, true],
    ]);
  });
});

describe("finished items in chat", () => {
  const at = "2026-12-21T09:12:00";
  const done = (author = "maya", time = at, itemId = "todo") => line(author, time, "completion", { itemId });
  const rows = (messages: Message[], readUpTo?: number) =>
    chatRows(messages, {
      blocked: new Set(["bad"]),
      userId: "sam",
      readUpTo,
      dayLabel,
      sharesCard: small,
      openedAt: Infinity,
    }).reverse();
  const kinds = (messages: Message[]) => rows(messages).map((r) => r.kind);

  it("keeps two finishes in order even hours apart", () => {
    const messages = [done(), done("maya", "2026-12-21T12:40:00", "habit")];
    expect(rows(messages).slice(1)).toEqual([{ kind: "finished", messages, key: messages[0]!.id }]);
  });

  it("lets to-dos and habits share a card, and never a goal or an item that is gone", () => {
    const items = { todo: { kind: "todo" }, habit: { kind: "habit" }, goal: { kind: "goal" } } as const;
    const shares = (itemId: string) => sharesCard(items, done("maya", at, itemId));
    expect(["todo", "habit", "goal", "deleted"].map(shares)).toEqual([true, true, false, false]);
  });

  it("leaves one finish alone", () => {
    const message = done();
    expect(rows([message])[1]).toEqual({ kind: "message", message, first: true, last: true });
  });

  it("keeps a goal between finishes on its own", () => {
    expect(kinds([done(), done("maya", at, "goal"), done()])).toEqual([
      "day",
      "message",
      "message",
      "message",
    ]);
  });

  it.each(["text", "skip", "sticker", "update", "reflection"] as const)(
    "ends a card at a %s line",
    (kind) => {
      expect(kinds([done(), line("maya", at, kind), done()])).toEqual([
        "day",
        "message",
        "message",
        "message",
      ]);
    },
  );

  it("separates people", () => {
    expect(kinds([done(), done("sam")])).toEqual(["day", "message", "message"]);
  });

  it("ends at local midnight", () => {
    expect(kinds([done("maya", "2026-12-21T23:59:00"), done("maya", "2026-12-22T00:00:00")])).toEqual([
      "day",
      "message",
      "day",
      "message",
    ]);
  });

  it("keeps the new messages line and counts each new finish", () => {
    const first = done();
    expect(rows([first, done(), done()], first.seq).slice(1)).toMatchObject([
      { kind: "message" },
      { kind: "new", count: 2 },
      { kind: "finished" },
    ]);
  });

  it("returns to a single message after undo", () => {
    const messages = [done(), done()];
    expect(kinds(messages)).toEqual(["day", "finished"]);
    messages.pop();
    expect(kinds(messages)).toEqual(["day", "message"]);
  });

  it("drops a blocked person's lines before grouping", () => {
    const a = done();
    const b = done();
    expect(rows([a, done("bad"), b]).slice(1)).toEqual([{ kind: "finished", messages: [a, b], key: a.id }]);
  });

  it("keeps the first ID as more finishes arrive", () => {
    const a = done();
    const b = done();
    expect(rows([a, b])[1]).toMatchObject({ key: a.id });
    const c = done();
    expect(rows([a, b, c])[1]).toEqual({ kind: "finished", key: a.id, messages: [a, b, c] });
  });

  it("leaves an empty chat empty", () => {
    expect(rows([])).toEqual([]);
  });
});
