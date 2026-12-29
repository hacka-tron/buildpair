import { applyEvents, emptySpace } from "@buildpair/domain";
import type { Message } from "@buildpair/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";

const stored = new Map<string, string>();
vi.mock("./storage", () => ({
  kvStorage: { get: async () => null, set: async (k: string, v: string) => void stored.set(k, v) },
}));
const {
  cameBack,
  captureOpenedAt,
  connectReads,
  isUnread,
  latestFromOthers,
  markRead,
  mayMarkRead,
  mergeReads,
  startReading,
} = await import("./unread");

const view = (authors: string[]) => ({
  ...applyEvents(emptySpace(), []),
  messages: authors.map(
    (authorId, i): Message => ({
      id: `01JZ8Q2V9W3X4Y5Z6A7B8C9D${String(i).padStart(2, "0")}`,
      seq: i + 1,
      authorId,
      kind: "text",
      body: "x",
      itemId: null,
      createdAt: "2026-10-16T09:00:00.000Z",
    }),
  ),
});

describe("unread", () => {
  afterEach(() => vi.useRealTimers());

  it("lights up for someone else's newer message only", () => {
    const v = view(["sam", "me", "sam", "me"]);
    expect(latestFromOthers(v, "me", new Set())).toBe(3);
    expect(isUnread(2, v, "me", new Set())).toBe(true);
    expect(isUnread(3, v, "me", new Set())).toBe(false);
  });

  it("ignores blocked people and spaces this device never read", () => {
    const v = view(["sam", "pest"]);
    expect(isUnread(1, v, "me", new Set(["pest"]))).toBe(false);
    expect(isUnread(undefined, v, "me", new Set())).toBe(false);
  });

  it("shares what was read, keeps it while offline, and never shares a start-from-now position", async () => {
    const sent: unknown[] = [];
    let open = false;
    const send = (msg: unknown) => {
      if (!open) return false;
      sent.push(msg);
      return true;
    };
    mergeReads("me", {});
    // Before the server's positions arrive, a never-read space doesn't start counting.
    startReading("quiet", 7);
    connectReads("me", send);
    markRead("a", 3);
    expect(sent).toEqual([]);
    open = true;
    connectReads("me", send);
    expect(sent).toEqual([{ t: "read", reads: { a: 3 }, all: true }]);
    mergeReads("me", { a: 2, b: 6 }, true);
    startReading("quiet", 7);
    vi.useFakeTimers();
    markRead("a", 4);
    vi.advanceTimersByTime(1000);
    expect(sent.at(-1)).toEqual({ t: "read", reads: { a: 4 } });
    expect(JSON.stringify(sent)).not.toContain("quiet");
    // The furthest position wins, from either side.
    mergeReads("me", { b: 9 });
    markRead("b", 8);
    vi.advanceTimersByTime(1000);
    expect(sent).toHaveLength(2);
  });

  it("sends a big backlog in chunks the server accepts", async () => {
    const sent: { reads: Record<string, number>; all?: boolean }[] = [];
    let open = false;
    const send = (msg: { reads: Record<string, number>; all?: boolean }) => {
      if (!open) return false;
      sent.push(msg);
      return true;
    };
    connectReads("me", send);
    for (let i = 0; i < 450; i++) markRead(`s${i}`, 1);
    // Saved while offline, so a restart still sends them.
    await Promise.resolve();
    expect(Object.keys(JSON.parse(stored.get("read-unsent:me") ?? "{}"))).toHaveLength(450);
    open = true;
    connectReads("me", send);
    expect(sent.map((m) => Object.keys(m.reads).length)).toEqual([200, 200, 50]);
    expect(JSON.parse(stored.get("read-unsent:me") ?? "")).toEqual({});
    expect(sent[0]?.all).toBe(true);
    expect(sent.slice(1).every((m) => !m.all)).toBe(true);
  });

  it("gathers positions for a second and always sends the last one", () => {
    vi.useFakeTimers();
    const sent: { reads: Record<string, number> }[] = [];
    connectReads("me", (msg) => (sent.push(msg as never), true));
    sent.length = 0;
    for (let i = 1; i <= 30; i++) {
      markRead("busy", 1000 + i);
      vi.advanceTimersByTime(30);
    }
    // 900ms of scrolling: nothing yet.
    expect(sent).toEqual([]);
    markRead("busy", 2000);
    vi.advanceTimersByTime(100);
    expect(sent).toEqual([{ t: "read", reads: { busy: 2000 } }]);
    // Quiet again: nothing more goes.
    vi.advanceTimersByTime(5000);
    expect(sent).toHaveLength(1);
  });

  it("keeps a position read while offline or before closing, and sends it at the next connection", async () => {
    vi.useFakeTimers();
    const sent: unknown[] = [];
    connectReads("me", () => false);
    markRead("late", 77);
    vi.advanceTimersByTime(1000);
    // The send failed, so it is still waiting, and saved for a restart.
    await vi.advanceTimersByTimeAsync(0);
    expect(JSON.parse(stored.get("read-unsent:me") ?? "{}")).toMatchObject({ late: 77 });
    connectReads("me", (msg) => (sent.push(msg), true));
    expect(JSON.stringify(sent)).toContain('"late":77');
  });

  it("drops the timer when another person signs in", () => {
    vi.useFakeTimers();
    const sent: unknown[] = [];
    connectReads("me", (msg) => (sent.push(msg), true));
    sent.length = 0;
    markRead("mine", 5);
    mergeReads("someone-else", {});
    vi.advanceTimersByTime(2000);
    expect(JSON.stringify(sent)).not.toContain("mine");
    mergeReads("me", {});
  });
});

describe("captureOpenedAt", () => {
  it("waits until everything has loaded, then keeps the first position", () => {
    const early = captureOpenedAt(undefined, "a", false, 5, 100);
    expect(early).toEqual({ spaceId: "a", settled: false, at: undefined, since: 100 });
    const taken = captureOpenedAt(early, "a", true, 5, 200);
    expect(taken).toEqual({ spaceId: "a", settled: true, at: 5, since: 100 });
    // The space is marked read afterwards: the held position doesn't move.
    expect(captureOpenedAt(taken, "a", true, 9)).toBe(taken);
  });

  it("starts again for another space, and keeps a space never read as unknown", () => {
    const taken = captureOpenedAt(undefined, "a", true, 5, 100);
    expect(captureOpenedAt(taken, "b", true, undefined, 300)).toEqual({
      spaceId: "b",
      settled: true,
      at: undefined,
      since: 300,
    });
  });
});

describe("reading only what is in view", () => {
  const ready = { inView: true, loaded: true, settled: true, blocksKnown: true };
  it("marks a space read only while it is in view, once all is known", () => {
    expect(mayMarkRead(ready)).toBe(true);
    // A space open in a tab or window nobody looks at, or a phone app in the background, reads nothing.
    expect(mayMarkRead({ ...ready, inView: false })).toBe(false);
    expect(mayMarkRead({ ...ready, loaded: false })).toBe(false);
    expect(mayMarkRead({ ...ready, settled: false })).toBe(false);
    expect(mayMarkRead({ ...ready, blocksKnown: false })).toBe(false);
  });

  it("coming back to lines that came while away puts the new-messages line before them", () => {
    const taken = captureOpenedAt(undefined, "a", true, 5, 100);
    // Read up to 5, and 8 came while the tab was hidden: the line starts after 5, and counts all up to now.
    expect(cameBack(taken, 5, 8, 900)).toEqual({ spaceId: "a", settled: true, at: 5, since: 900 });
    // Nothing new while away: the line stays where it was.
    expect(cameBack(taken, 8, 8, 900)).toBe(taken);
    // Not settled yet: nothing to move.
    const early = captureOpenedAt(undefined, "a", false, 5, 100);
    expect(cameBack(early, 5, 8, 900)).toBe(early);
  });
});
