import type { Message } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { chatRows, newMessages, runs } from "./chat";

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
      chatRows(m, { blocked: new Set(), userId: "maya", readUpTo: undefined, dayLabel, openedAt: OPENED }),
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
      chatRows(m, { blocked: new Set(), userId: "maya", readUpTo: m[0]!.seq, dayLabel, openedAt: OPENED }),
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
