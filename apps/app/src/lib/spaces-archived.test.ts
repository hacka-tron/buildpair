import { beforeEach, expect, it, vi } from "vitest";

type Fake = {
  snapshot: { caughtUp: boolean; view: { seq: number; name: string; archived: boolean }; error: unknown };
  listeners: Set<() => void>;
  catchUp: ReturnType<typeof vi.fn>;
  say(next: Partial<Fake["snapshot"]>, archived?: boolean): void;
};
const syncs = new Map<string, Fake>();
function fake(id: string): Fake {
  let sync = syncs.get(id);
  if (!sync) {
    const made: Fake & { subscribe(l: () => void): () => void; getSnapshot(): Fake["snapshot"] } = {
      snapshot: { caughtUp: false, view: { seq: 0, name: "", archived: false }, error: null },
      listeners: new Set(),
      catchUp: vi.fn(),
      subscribe: (l) => {
        made.listeners.add(l);
        return () => made.listeners.delete(l);
      },
      getSnapshot: () => made.snapshot,
      say(next, archived = false) {
        made.snapshot = { ...made.snapshot, view: { seq: 5, name: "Life", archived }, ...next };
        for (const l of made.listeners) l();
      },
    };
    sync = made;
    syncs.set(id, sync);
  }
  return sync;
}

const listSpaces = vi.fn();
const notify = vi.fn();
vi.mock("react", () => ({
  useEffect: vi.fn(),
  useMemo: vi.fn(),
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
}));
vi.mock("./api", () => ({ createSpace: vi.fn(), listSpaces }));
vi.mock("./auth", () => ({ authClient: { useSession: () => ({ data: { user: { id: "maya" } } }) } }));
vi.mock("./use-space", () => ({ getSync: (id: string) => fake(id), stopSpaceSyncs: vi.fn() }));
vi.mock("./ticks", () => ({ notify }));

const { refreshSpaces, resetSpaces, useSpaces, useSpaceSummary } = await import("./spaces");
const { ARCHIVED } = await import("@buildpair/domain");

const space = (id: string, over: object = {}) => ({ id, name: id, purpose: "", role: "owner", ...over });
const load = async (...spaces: object[]) => {
  listSpaces.mockResolvedValueOnce({ spaces });
  await refreshSpaces();
};
const ids = () => useSpaces().spaces?.map((s) => s.id);

beforeEach(() => {
  resetSpaces();
  syncs.clear();
  notify.mockClear();
  useSpaces();
});

it("leaves archived spaces out of the lists, and still finds them by ID", async () => {
  await load(space("open"), space("closed", { archived: true }), space("old-server"));
  expect(ids()).toEqual(["open", "old-server"]);
  expect(useSpaces().all?.map((s) => s.id)).toEqual(["open", "closed", "old-server"]);
  expect(useSpaceSummary("closed")?.name).toBe("closed");
  // An archived space is kept in step too, so bringing it back arrives.
  expect(fake("closed").listeners.size).toBe(1);
});

it("follows the room as soon as it says so, both ways, but not a copy that is behind", async () => {
  await load(space("life", { listed: true }));
  const sync = fake("life");
  sync.say({ caughtUp: false }, true);
  expect(ids()).toEqual(["life"]);
  sync.say({ caughtUp: true }, true);
  expect(ids()).toEqual([]);
  expect(useSpaces().all?.[0]).toMatchObject({ archived: true, listed: false });
  sync.say({ caughtUp: true }, false);
  expect(ids()).toEqual(["life"]);
});

it("asks the room again when a fresh list and this device disagree", async () => {
  await load(space("life"));
  const sync = fake("life");
  sync.say({ caughtUp: true }, true);
  expect(sync.catchUp).not.toHaveBeenCalled();
  await load(space("life", { archived: false }));
  expect(sync.catchUp).toHaveBeenCalledTimes(1);
});

it("says once when a change was refused because the space is archived", async () => {
  await load(space("life", { archived: true }));
  const sync = fake("life");
  const error = { commandId: "c1", reason: ARCHIVED };
  sync.say({ caughtUp: true, error }, true);
  sync.say({ error }, true);
  expect(notify).toHaveBeenCalledTimes(1);
  expect(notify).toHaveBeenCalledWith(`A change in Life wasn't saved. ${ARCHIVED}`);
});

it("says each refused change once, also when two archived spaces each turned one down", async () => {
  await load(space("life", { archived: true }), space("work", { archived: true }));
  for (let round = 0; round < 3; round++) {
    fake("life").say({ caughtUp: true, error: { commandId: "c1", reason: ARCHIVED } }, true);
    fake("work").say({ caughtUp: true, error: { commandId: "c2", reason: ARCHIVED } }, true);
  }
  expect(notify).toHaveBeenCalledTimes(2);
});

it("stops listening at sign-out", async () => {
  await load(space("life"));
  resetSpaces();
  expect(fake("life").listeners.size).toBe(0);
});
