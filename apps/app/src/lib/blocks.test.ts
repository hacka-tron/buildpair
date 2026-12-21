import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ AppState: { addEventListener: () => ({ remove: () => undefined }) } }));
vi.mock("react", () => ({ useEffect: () => undefined, useSyncExternalStore: () => undefined }));
const api = vi.hoisted(() => ({ listBlocks: vi.fn(), blockPerson: vi.fn(), unblockPerson: vi.fn() }));
vi.mock("./api", () => api);

import { block, blocksSnapshot, refreshBlocks, resetBlocks, retryBlocksNow, unblock } from "./blocks";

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
});
