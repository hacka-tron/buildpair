import { emptySpace, type SpaceState } from "@buildpair/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceSummary } from "./api";
import type { ActivityEntry } from "./supporting";

const stored = new Map<string, string>();
vi.mock("react", () => ({ useEffect: vi.fn(), useSyncExternalStore: vi.fn() }));
vi.mock("./storage", () => ({
  kvStorage: {
    get: async (k: string) => stored.get(k) ?? null,
    set: async (k: string, v: string) => void stored.set(k, v),
  },
}));

type Seen = typeof import("./seen");
type Sent = { t: "seen"; spaces: Record<string, number>; requests?: number; all?: boolean };
/** A fresh copy of the module, as after closing and opening the app. */
async function start(): Promise<Seen> {
  vi.resetModules();
  return import("./seen");
}
const settle = () => vi.advanceTimersByTimeAsync(0);

describe("what has been seen in Activity, on this device", () => {
  beforeEach(() => {
    stored.clear();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  const connect = async (seen: Seen, who = "me") => {
    const sent: Sent[] = [];
    let open = true;
    seen.connectSeen(who, (m) => (open ? (sent.push(m), true) : false));
    await settle();
    return { sent, close: () => (open = false), open: () => (open = true) };
  };

  it("sends what was seen, and only moves forward", async () => {
    const seen = await start();
    const { sent } = await connect(seen);
    seen.mergeSeen("me", { t: "seen", spaces: {}, all: true });
    sent.length = 0;
    seen.markSeen({ a: 5 }, 1000);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toEqual([{ t: "seen", spaces: { a: 5 }, requests: 1000 }]);
    seen.markSeen({ a: 4 }, 900);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toHaveLength(1);
    // The other device got further.
    seen.mergeSeen("me", { t: "seen", spaces: { a: 9 }, requests: 2000 });
    seen.markSeen({ a: 8 }, 1500);
    await vi.advanceTimersByTimeAsync(1000);
    expect(sent).toHaveLength(1);
  });

  it("keeps what was seen offline, through a restart, and sends it at the next connection", async () => {
    let seen = await start();
    const first = await connect(seen);
    first.close();
    seen.mergeSeen("me", { t: "seen", spaces: {}, all: true });
    seen.markSeen({ late: 7 }, 55);
    await vi.advanceTimersByTimeAsync(1000);
    expect(JSON.parse(stored.get("seen-unsent:me") ?? "{}")).toEqual({ spaces: { late: 7 }, requests: 55 });
    expect(JSON.parse(stored.get("seen:me") ?? "{}")).toEqual({ spaces: { late: 7 }, requests: 55 });

    seen = await start();
    const again = await connect(seen);
    // The hello goes the moment the socket opens, and what was waiting follows as soon as the saved copy has loaded.
    expect(again.sent).toEqual([
      { t: "seen", spaces: {}, all: true },
      { t: "seen", spaces: { late: 7 }, requests: 55 },
    ]);
    expect(JSON.parse(stored.get("seen-unsent:me") ?? "")).toEqual({ spaces: {} });
  });

  it("sends a big backlog in chunks the hub accepts", async () => {
    const seen = await start();
    const c = await connect(seen);
    c.close();
    seen.mergeSeen("me", { t: "seen", spaces: {}, all: true });
    seen.markSeen(Object.fromEntries(Array.from({ length: 450 }, (_, i) => [`s${i}`, 1])), 5);
    c.sent.length = 0;
    const again = await connect(seen);
    expect(again.sent.map((m) => Object.keys(m.spaces).length)).toEqual([200, 200, 50]);
    expect(again.sent[0]).toMatchObject({ all: true, requests: 5 });
    expect(again.sent.slice(1).every((m) => !m.all && m.requests === undefined)).toBe(true);
  });

  it("starts from now for what was never seen, only once the server has answered, and never sends it", async () => {
    const seen = await start();
    const react = await import("react");
    vi.mocked(react.useEffect).mockImplementation((fn) => void fn());
    vi.mocked(react.useSyncExternalStore).mockImplementation(((_s: unknown, get: () => unknown) =>
      get()) as never);
    const owned: SpaceSummary[] = [
      { id: "a", name: "A", purpose: "", role: "owner", requests: 2, newestRequestAt: 700 },
    ];
    const views = { a: { ...emptySpace(), seq: 12 } as SpaceState };
    const { sent } = await connect(seen);
    sent.length = 0;
    // Before the answer nothing counts and nothing starts.
    expect(seen.useNewActivity(owned, views, { a: 12 }, "me", new Set())).toBe(false);
    seen.mergeSeen("me", { t: "seen", spaces: {}, all: true });
    // Now the space and the waiting request start as seen: an old account isn't greeted by a wall of "New".
    expect(seen.useNewActivity(owned, views, { a: 12 }, "me", new Set())).toBe(false);
    expect(seen.useSeen("me")).toMatchObject({ spaces: { a: 12 }, requests: 700 });
    // A space that hasn't caught up (not in `confirmed`) starts nothing, whatever its saved copy says.
    const other = { b: { ...emptySpace(), seq: 40 } as SpaceState };
    seen.useNewActivity(owned, { ...views, ...other }, { a: 12 }, "me", new Set());
    expect(seen.useSeen("me").spaces.b).toBeUndefined();
    // A request that comes after that does count.
    expect(
      seen.useNewActivity(
        [{ ...owned[0]!, requests: 3, newestRequestAt: 701 }],
        views,
        { a: 12 },
        "me",
        new Set(),
      ),
    ).toBe(true);
    // And it clears once it has been seen.
    seen.markSeen({}, 701);
    expect(
      seen.useNewActivity(
        [{ ...owned[0]!, requests: 3, newestRequestAt: 701 }],
        views,
        { a: 12 },
        "me",
        new Set(),
      ),
    ).toBe(false);
    // Starting from now is not something they saw, so it isn't sent.
    await vi.advanceTimersByTimeAsync(2000);
    expect(JSON.stringify(sent)).not.toContain('"a"');
    expect(sent).toEqual([{ t: "seen", spaces: {}, requests: 701 }]);
  });

  it("does not count anything while the blocked list is unknown", async () => {
    const seen = await start();
    const react = await import("react");
    vi.mocked(react.useEffect).mockImplementation((fn) => void fn());
    vi.mocked(react.useSyncExternalStore).mockImplementation(((_s: unknown, get: () => unknown) =>
      get()) as never);
    await connect(seen);
    seen.mergeSeen("me", { t: "seen", spaces: { a: 1 }, requests: 1, all: true });
    const owned: SpaceSummary[] = [
      { id: "a", name: "A", purpose: "", role: "owner", requests: 1, newestRequestAt: 9 },
    ];
    expect(seen.useNewActivity(owned, {}, {}, "me", new Set(), false)).toBe(false);
    expect(seen.useNewActivity(owned, {}, {}, "me", new Set(), true)).toBe(true);
    expect(seen.useNewActivity(null, {}, {}, "me", new Set(), true)).toBe(false);
  });

  it("forgets everything when someone signs out, and keeps each person's apart", async () => {
    const seen = await start();
    await connect(seen);
    seen.mergeSeen("me", { t: "seen", spaces: { a: 4 }, requests: 9, all: true });
    seen.markSeen({ a: 6 }, 10);
    await vi.advanceTimersByTimeAsync(1000);
    seen.resetSeen();
    const sent: Sent[] = [];
    seen.markSeen({ a: 99 }, 99);
    await vi.advanceTimersByTimeAsync(2000);
    expect(sent).toEqual([]);
    // Another person here later starts with nothing of the first person's.
    const other = await connect(seen, "you");
    expect(other.sent).toEqual([{ t: "seen", spaces: {}, all: true }]);
    expect(stored.get("seen:you") ?? "").not.toContain("99");
  });
});

describe("what puts a dot on the bell", () => {
  const mine = "01JZ8Q2V9W3X4Y5Z6A7B8C9D50";
  const view = (reactions: SpaceState["reactions"], reactedSeq: SpaceState["reactedSeq"]) =>
    ({
      ...emptySpace(),
      seq: 20,
      name: "Run",
      members: {
        me: { userId: "me", role: "owner", name: "Me" },
        sam: { userId: "sam", role: "supporter", name: "Sam" },
        pest: { userId: "pest", role: "supporter", name: "Pest" },
      },
      messages: [
        {
          id: mine,
          seq: 5,
          authorId: "me",
          kind: "text",
          body: "hi",
          itemId: null,
          createdAt: new Date().toISOString(),
        },
      ],
      reactions,
      reactedSeq,
    }) as SpaceState;
  const run: SpaceSummary[] = [{ id: "run", name: "Run", purpose: "", role: "owner", requests: 0 }];

  it("is lit by someone else's later reaction, not by your own, a blocked person's, or one taken back", async () => {
    vi.useFakeTimers();
    stored.clear();
    const seen = await start();
    const react = await import("react");
    vi.mocked(react.useEffect).mockImplementation(() => undefined);
    vi.mocked(react.useSyncExternalStore).mockImplementation(((_s: unknown, get: () => unknown) =>
      get()) as never);
    seen.connectSeen("me", () => true);
    await vi.advanceTimersByTimeAsync(0);
    seen.mergeSeen("me", { t: "seen", spaces: { run: 10 }, requests: 0, all: true });
    const dot = (v: SpaceState, blocked: string[] = []) =>
      seen.useNewActivity(run, { run: v }, { run: 20 }, "me", new Set(blocked));
    expect(dot(view({ [mine]: { "🔥": ["sam"] } }, { [mine]: { sam: 11 } }))).toBe(true);
    // Seen already.
    expect(dot(view({ [mine]: { "🔥": ["sam"] } }, { [mine]: { sam: 10 } }))).toBe(false);
    expect(dot(view({ [mine]: { "🔥": ["me"] } }, { [mine]: { me: 15 } }))).toBe(false);
    expect(dot(view({ [mine]: { "🔥": ["pest"] } }, { [mine]: { pest: 15 } }), ["pest"])).toBe(false);
    // Taken back: no reaction left, no entry.
    expect(dot(view({ [mine]: {} }, {}))).toBe(false);
    // An old copy that has the reaction but no position counts as seen.
    expect(dot(view({ [mine]: { "🔥": ["sam"] } }, {}))).toBe(false);
  });
});

describe("positionsNow", () => {
  it("takes the room's confirmed position, never a longer view, and nothing for a space not caught up", async () => {
    const { positionsNow } = await start();
    const list: SpaceSummary[] = [
      { id: "a", name: "A", purpose: "", role: "supporter" },
      { id: "b", name: "B", purpose: "", role: "owner", requests: 1, newestRequestAt: 9 },
    ];
    expect(positionsNow(list, { a: 4 })).toEqual({ positions: { a: 4 }, requestsAt: 9 });
    expect(positionsNow(list, {})).toEqual({ positions: {}, requestsAt: 9 });
  });

  it("does not swallow a reaction numbered in the gap a waiting change leaves", async () => {
    vi.useFakeTimers();
    stored.clear();
    const seen = await start();
    const react = await import("react");
    vi.mocked(react.useEffect).mockImplementation(() => undefined);
    vi.mocked(react.useSyncExternalStore).mockImplementation(((_s: unknown, get: () => unknown) =>
      get()) as never);
    seen.connectSeen("me", () => true);
    await vi.advanceTimersByTimeAsync(0);
    seen.mergeSeen("me", { t: "seen", spaces: {}, all: true });
    const note = "01JZ8Q2V9W3X4Y5Z6A7B8C9D50";
    const list: SpaceSummary[] = [{ id: "run", name: "Run", purpose: "", role: "owner", requests: 0 }];
    const base = {
      ...emptySpace(),
      name: "Run",
      members: {
        me: { userId: "me", role: "owner", name: "Me" },
        sam: { userId: "sam", role: "supporter", name: "Sam" },
      },
      messages: [
        {
          id: note,
          seq: 3,
          authorId: "me",
          kind: "text",
          body: "hi",
          itemId: null,
          createdAt: new Date().toISOString(),
        },
      ],
    } as unknown as SpaceState;
    // Confirmed up to 4, but the view on screen runs to 6 with two changes of mine waiting.
    seen.markSeen(seen.positionsNow(list, { run: 4 }).positions, 0);
    const view = {
      ...base,
      seq: 6,
      reactions: { [note]: { "🔥": ["sam"] } },
      reactedSeq: { [note]: { sam: 5 } },
    } as SpaceState;
    expect(seen.useNewActivity(list, { run: view }, { run: 4 }, "me", new Set())).toBe(true);
  });
});

describe("isNewEntry", () => {
  const reaction = (spaceId: string, newestSeq: number) =>
    ({ kind: "reactions", spaceId, newestSeq }) as ActivityEntry;
  const request = (newestAt: number) => ({ kind: "requests", spaceId: "a", newestAt }) as ActivityEntry;

  it("is new when it came after the seen position, and not when it is the same or earlier", async () => {
    const { isNewEntry } = await start();
    expect(isNewEntry(reaction("a", 8), { spaces: { a: 7 }, requests: undefined })).toBe(true);
    expect(isNewEntry(reaction("a", 7), { spaces: { a: 7 }, requests: undefined })).toBe(false);
    expect(isNewEntry(request(2), { spaces: {}, requests: 1 })).toBe(true);
    expect(isNewEntry(request(1), { spaces: {}, requests: 1 })).toBe(false);
  });

  it("is not new when nothing is known to compare with (first time, and copies from before positions)", async () => {
    const { isNewEntry } = await start();
    expect(isNewEntry(reaction("a", 8), { spaces: {}, requests: undefined })).toBe(false);
    expect(isNewEntry(request(5), { spaces: {}, requests: undefined })).toBe(false);
    // A reaction with no position of its own counts as seen.
    expect(isNewEntry(reaction("a", 0), { spaces: { a: 0 }, requests: undefined })).toBe(false);
  });
});
