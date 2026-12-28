import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ AppState: { addEventListener: () => ({ remove: () => undefined }) } }));
vi.mock("react", () => ({ useEffect: () => undefined, useSyncExternalStore: () => undefined }));
const api = vi.hoisted(() => ({
  listBlocks: vi.fn(),
  blockPerson: vi.fn(),
  unblockPerson: vi.fn(),
  drawnPerson: vi.fn(),
}));
vi.mock("./api", () => api);
/** The device's small saved values, by key. */
const saved = vi.hoisted(() => new Map<string, string>());
const slowRead = vi.hoisted(() => ({
  wait: null as Promise<void> | null,
  failWrites: "" as "" | "throws" | "silent",
}));
vi.mock("./storage", () => ({
  kvStorage: {
    get: async (k: string) => {
      const value = saved.get(k) ?? null;
      await slowRead.wait;
      return value;
    },
    set: async (k: string, v: string) => {
      if (slowRead.failWrites === "throws") throw new Error("disk full");
      if (slowRead.failWrites === "silent") return; // The web's storage doesn't say when it is full.
      saved.set(k, v);
    },
    remove: async (k: string) => void saved.delete(k),
  },
}));

import {
  block,
  blockedPeople,
  blockedSection,
  blocksSnapshot,
  refreshBlocks,
  resetBlocks,
  retryBlocksNow,
  unblock,
} from "./blocks";

/** A promise settled by hand. */
function later<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}
const list = (...ids: string[]) => ({ blocks: ids.map((userId) => ({ userId })) });
type List = ReturnType<typeof list>;

describe("the blocked list", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const f of Object.values(api)) f.mockReset();
    api.drawnPerson.mockReturnValue("maya");
    saved.clear();
    slowRead.wait = null;
    resetBlocks();
  });
  afterEach(() => {
    resetBlocks();
    vi.useRealTimers();
  });

  it("is not loaded until the list arrives", async () => {
    expect(blocksSnapshot().loaded).toBe(false);
    api.listBlocks.mockResolvedValueOnce(list("jordan"));
    await refreshBlocks();
    expect(blocksSnapshot().loaded).toBe(true);
    expect([...blocksSnapshot().blocked]).toEqual(["jordan"]);
  });

  it("drops an answer that lands after sign-out", async () => {
    const slow = later<List>();
    api.listBlocks.mockReturnValueOnce(slow.promise);
    const asked = refreshBlocks();
    resetBlocks();
    slow.resolve(list("jordan"));
    await asked;
    expect(blocksSnapshot().loaded).toBe(false);
    expect(blocksSnapshot().blocked.size).toBe(0);
  });

  it("asks again when someone is blocked while the list is on its way", async () => {
    const slow = later<List>();
    api.listBlocks.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(list("jordan"));
    api.blockPerson.mockResolvedValue({ ok: true });
    const asked = refreshBlocks();
    await block("jordan");
    slow.resolve(list());
    await asked;
    expect(api.listBlocks).toHaveBeenCalledTimes(2);
    expect([...blocksSnapshot().blocked]).toEqual(["jordan"]);
    expect(blocksSnapshot().loaded).toBe(true);
  });

  it("keeps an unblock made while the list was on its way", async () => {
    api.listBlocks.mockResolvedValueOnce(list("jordan"));
    await refreshBlocks();
    const slow = later<List>();
    api.listBlocks.mockReturnValueOnce(slow.promise).mockResolvedValueOnce(list());
    api.unblockPerson.mockResolvedValue({ ok: true });
    const asked = refreshBlocks();
    await unblock("jordan");
    slow.resolve(list("jordan"));
    await asked;
    expect(blocksSnapshot().blocked.has("jordan")).toBe(false);
  });

  it("is not loaded after a failure, and tries again with a growing wait", async () => {
    api.listBlocks.mockRejectedValueOnce(new Error("offline")).mockRejectedValueOnce(new Error("offline"));
    api.listBlocks.mockResolvedValue(list("jordan"));
    await refreshBlocks();
    expect(blocksSnapshot().loaded).toBe(false);
    await vi.advanceTimersByTimeAsync(1999);
    expect(api.listBlocks).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(api.listBlocks).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(3999);
    expect(api.listBlocks).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(api.listBlocks).toHaveBeenCalledTimes(3);
    expect(blocksSnapshot().loaded).toBe(true);
    expect([...blocksSnapshot().blocked]).toEqual(["jordan"]);
  });

  it("tries at once when the app comes back, and stops once loaded", async () => {
    api.listBlocks.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(list());
    await refreshBlocks();
    retryBlocksNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(blocksSnapshot().loaded).toBe(true);
    retryBlocksNow();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(api.listBlocks).toHaveBeenCalledTimes(2);
  });

  it("keeps the list a block or unblock made after signing out from changing the next person's", async () => {
    const slow = later<{ ok: true }>();
    api.blockPerson.mockReturnValueOnce(slow.promise);
    const blocking = block("jordan");
    resetBlocks();
    slow.resolve({ ok: true });
    await blocking;
    expect(blocksSnapshot().blocked.size).toBe(0);
    expect(saved.size).toBe(0);
    // Asked for again later, nothing was bumped: an answer already on its way for the next person still counts.
    api.listBlocks.mockResolvedValueOnce(list());
    await refreshBlocks();
    expect(api.listBlocks).toHaveBeenCalledTimes(1);
    expect(blocksSnapshot().loaded).toBe(true);

    const slowUnblock = later<{ ok: true }>();
    api.listBlocks.mockResolvedValueOnce(list("kim"));
    resetBlocks();
    await refreshBlocks();
    api.unblockPerson.mockReturnValueOnce(slowUnblock.promise);
    const unblocking = unblock("kim");
    resetBlocks();
    slowUnblock.resolve({ ok: true });
    await unblocking;
    expect(blocksSnapshot().blocked.size).toBe(0);
    expect(blocksSnapshot().loaded).toBe(false);
  });

  it("drops a block that finishes after another person has signed in on the screens", async () => {
    const slow = later<{ ok: true }>();
    api.blockPerson.mockReturnValueOnce(slow.promise);
    const blocking = block("jordan");
    api.drawnPerson.mockReturnValue("sam");
    slow.resolve({ ok: true });
    await blocking;
    expect(blocksSnapshot().blocked.size).toBe(0);
  });
});

describe("the blocked list kept on the device", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    for (const f of Object.values(api)) f.mockReset();
    api.drawnPerson.mockReturnValue("maya");
    saved.clear();
    slowRead.wait = null;
    slowRead.failWrites = "";
    resetBlocks();
  });
  afterEach(() => {
    resetBlocks();
    vi.useRealTimers();
  });

  it("counts as loaded at once, before the server answers, and holds only user IDs", async () => {
    saved.set("blocks:maya", JSON.stringify(["jordan"]));
    api.listBlocks.mockReturnValue(new Promise(() => undefined));
    void refreshBlocks();
    await vi.advanceTimersByTimeAsync(0);
    expect(blocksSnapshot().loaded).toBe(true);
    expect([...blocksSnapshot().blocked]).toEqual(["jordan"]);
  });

  it("is replaced by the server's answer, and the answer is kept", async () => {
    saved.set("blocks:maya", JSON.stringify(["jordan"]));
    api.listBlocks.mockResolvedValueOnce(list("kim"));
    await refreshBlocks();
    await vi.advanceTimersByTimeAsync(0);
    expect([...blocksSnapshot().blocked]).toEqual(["kim"]);
    expect(JSON.parse(saved.get("blocks:maya")!)).toEqual(["kim"]);
  });

  it("is not read after the server has answered", async () => {
    saved.set("blocks:maya", JSON.stringify(["jordan"]));
    const wait = later<void>();
    slowRead.wait = wait.promise;
    api.listBlocks.mockResolvedValueOnce(list("kim"));
    await refreshBlocks();
    wait.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect([...blocksSnapshot().blocked]).toEqual(["kim"]);
  });

  it("is kept after a block and an unblock", async () => {
    api.listBlocks.mockResolvedValueOnce(list("kim"));
    await refreshBlocks();
    api.blockPerson.mockResolvedValue({ ok: true });
    api.unblockPerson.mockResolvedValue({ ok: true });
    await block("jordan");
    expect(JSON.parse(saved.get("blocks:maya")!).sort()).toEqual(["jordan", "kim"]);
    await unblock("kim");
    expect(JSON.parse(saved.get("blocks:maya")!)).toEqual(["jordan"]);
  });

  it("is removed, not left old, by a block made before the list is known", async () => {
    saved.set("blocks:maya", JSON.stringify(["jordan", "kim"]));
    api.blockPerson.mockResolvedValue({ ok: true });
    await block("sam");
    expect(saved.has("blocks:maya")).toBe(false);
  });

  it.each(["throws", "silent"] as const)("leaves no old list behind when saving fails (%s)", async (how) => {
    saved.set("blocks:maya", JSON.stringify(["jordan"]));
    api.listBlocks.mockResolvedValueOnce(list("kim"));
    slowRead.failWrites = how;
    await refreshBlocks();
    await vi.advanceTimersByTimeAsync(0);
    expect(saved.has("blocks:maya")).toBe(false);
  });

  it("never applies to another person", async () => {
    saved.set("blocks:maya", JSON.stringify(["jordan"]));
    api.drawnPerson.mockReturnValue("sam");
    api.listBlocks.mockReturnValue(new Promise(() => undefined));
    void refreshBlocks();
    await vi.advanceTimersByTimeAsync(0);
    expect(blocksSnapshot().loaded).toBe(false);
    expect(blocksSnapshot().blocked.size).toBe(0);
  });

  it("is dropped when it is read after sign-out", async () => {
    saved.set("blocks:maya", JSON.stringify(["jordan"]));
    const wait = later<void>();
    slowRead.wait = wait.promise;
    api.listBlocks.mockReturnValue(new Promise(() => undefined));
    void refreshBlocks();
    resetBlocks();
    wait.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(blocksSnapshot().loaded).toBe(false);
    expect(blocksSnapshot().blocked.size).toBe(0);
  });

  it("is ignored when damaged, and the screens keep holding back", async () => {
    for (const bad of ["{not json", JSON.stringify({ a: 1 }), JSON.stringify([1, 2])]) {
      saved.set("blocks:maya", bad);
      resetBlocks();
      api.listBlocks.mockReturnValue(new Promise(() => undefined));
      void refreshBlocks();
      await vi.advanceTimersByTimeAsync(0);
      expect(blocksSnapshot().loaded).toBe(false);
    }
  });

  it("still lets the app ask the server when it comes back", async () => {
    saved.set("blocks:maya", JSON.stringify(["jordan"]));
    api.listBlocks.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(list("kim"));
    await refreshBlocks();
    await vi.advanceTimersByTimeAsync(0);
    expect(blocksSnapshot().loaded).toBe(true);
    retryBlocksNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(api.listBlocks).toHaveBeenCalledTimes(2);
    expect([...blocksSnapshot().blocked]).toEqual(["kim"]);
  });
});

describe("the names of the people you blocked", () => {
  const named = (...people: [string, string][]) => ({
    blocks: people.map(([userId, name]) => ({ userId, name })),
  });
  const shown = () => blockedPeople(blocksSnapshot()).map((p) => p.name);
  beforeEach(() => {
    vi.useFakeTimers();
    for (const f of Object.values(api)) f.mockReset();
    api.drawnPerson.mockReturnValue("maya");
    saved.clear();
    slowRead.wait = null;
    slowRead.failWrites = "";
    resetBlocks();
  });
  afterEach(() => {
    resetBlocks();
    vi.useRealTimers();
  });

  it("come with the list, in order, and never reach the device", async () => {
    api.listBlocks.mockResolvedValueOnce(named(["s", "Sam"], ["j", "Jordan"]));
    api.unblockPerson.mockResolvedValue({ ok: true });
    await refreshBlocks();
    expect(shown()).toEqual(["Jordan", "Sam"]);
    await unblock("j");
    expect(shown()).toEqual(["Sam"]);
    expect([...saved]).toEqual([["blocks:maya", '["s"]']]);
  });

  it("go on sign-out", async () => {
    api.listBlocks.mockResolvedValueOnce(named(["j", "Jordan"]));
    await refreshBlocks();
    resetBlocks();
    expect(blocksSnapshot().names.size).toBe(0);
    expect(shown()).toEqual([]);
  });

  it("follow a change made on another device when asked again", async () => {
    api.listBlocks.mockResolvedValueOnce(named(["j", "Jordan"]));
    await refreshBlocks();
    api.listBlocks.mockResolvedValueOnce(named(["s", "Sam"]));
    await refreshBlocks();
    expect(shown()).toEqual(["Sam"]);
    expect([...blocksSnapshot().names.keys()]).toEqual(["s"]);
  });

  it("stay when unblocking fails", async () => {
    api.listBlocks.mockResolvedValueOnce(named(["j", "Jordan"]));
    await refreshBlocks();
    api.unblockPerson.mockRejectedValueOnce(new Error("offline"));
    await expect(unblock("j")).rejects.toThrow("offline");
    expect(shown()).toEqual(["Jordan"]);
  });

  it("are missing, and said to have failed, while only the kept IDs are known, then arrive by themselves", async () => {
    saved.set("blocks:maya", JSON.stringify(["j"]));
    api.listBlocks.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(named(["j", "Jordan"]));
    await refreshBlocks();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown()).toEqual([]);
    expect(blocksSnapshot()).toMatchObject({ loaded: true, failed: true });
    await vi.advanceTimersByTimeAsync(2000);
    expect(shown()).toEqual(["Jordan"]);
    expect(blocksSnapshot().failed).toBe(false);
  });

  it("fall back to a plain word when an older server leaves one out", async () => {
    api.listBlocks.mockResolvedValueOnce(list("j"));
    await refreshBlocks();
    expect(shown()).toEqual(["Someone"]);
  });

  it("count an answer without a list as failed, not as nobody blocked", async () => {
    api.listBlocks.mockResolvedValueOnce({});
    await refreshBlocks();
    expect(blocksSnapshot()).toMatchObject({ loaded: false, failed: true });
  });

  it("ask at once when the connection is back after a later refresh failed", async () => {
    api.listBlocks.mockResolvedValueOnce(named(["j", "Jordan"]));
    await refreshBlocks();
    retryBlocksNow();
    expect(api.listBlocks).toHaveBeenCalledTimes(1);
    api.listBlocks.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(named(["s", "Sam"]));
    await refreshBlocks();
    retryBlocksNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(shown()).toEqual(["Sam"]);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(api.listBlocks).toHaveBeenCalledTimes(3);
  });
});

describe("the Blocked people section", () => {
  const jordan: [string, string] = ["j", "Jordan"];
  // [list known, last try failed, IDs, names] and [section there, "couldn't load" line, rows]
  it.each<[boolean, boolean, string[], [string, string][], [boolean, boolean, number]]>([
    [false, false, [], [], [false, false, 0]],
    [false, true, [], [], [true, true, 0]],
    [true, false, [], [], [false, false, 0]],
    [true, true, [], [], [false, false, 0]],
    // The last one just unblocked: the name is still in memory.
    [true, false, [], [jordan], [false, false, 0]],
    [true, true, [], [jordan], [false, false, 0]],
    [true, false, ["j"], [], [false, false, 0]],
    [true, true, ["j"], [], [true, true, 0]],
    [true, false, ["j"], [jordan], [true, false, 1]],
    [true, true, ["j"], [jordan], [true, false, 1]],
    [true, false, ["j", "s"], [jordan], [true, false, 1]],
    [true, true, ["j", "s"], [jordan], [true, true, 1]],
    // Blocked before the list was ever known.
    [false, false, ["j"], [], [false, false, 0]],
    [false, true, ["j"], [], [true, true, 0]],
    [false, false, ["j"], [jordan], [true, false, 1]],
    [false, true, ["j"], [jordan], [true, true, 1]],
  ])("known %s, failed %s, IDs %j, names %j", (loaded, failed, ids, names, [there, line, rows]) => {
    const s = blockedSection({ blocked: new Set(ids), loaded, names: new Map(names), failed });
    expect([s.there, s.couldNotLoad, s.people.length]).toEqual([there, line, rows]);
  });
});
