import { expect, it, vi } from "vitest";

const loads: Array<(v: { spaces: unknown[] }) => void> = [];
const listSpaces = vi.fn(() => new Promise<{ spaces: unknown[] }>((resolve) => loads.push(resolve)));
let notice: (spaceId?: string) => void = () => undefined;

vi.mock("react", () => ({ useEffect: vi.fn(), useMemo: vi.fn(), useSyncExternalStore: vi.fn() }));
vi.mock("./api", () => ({ createSpace: vi.fn(), listSpaces }));
vi.mock("./auth", () => ({ authClient: { useSession: () => ({ data: null }) } }));
vi.mock("./use-space", () => ({
  getSync: vi.fn(),
  stopSpaceSyncs: vi.fn(),
  onRequestsChanged: (fn: (spaceId?: string) => void) => {
    notice = fn;
  },
}));

const { refreshSpaces } = await import("./spaces");
const settle = () => new Promise((r) => setTimeout(r, 0));

it("loads once more after a notice that arrived during a load, and never loops", async () => {
  const first = refreshSpaces();
  loads.shift()!({ spaces: [] });
  await first;
  expect(listSpaces).toHaveBeenCalledTimes(1);

  // A load is running when notices arrive: however many, exactly one more load follows.
  const running = refreshSpaces();
  notice("a");
  notice("b");
  notice();
  expect(listSpaces).toHaveBeenCalledTimes(2);
  loads.shift()!({ spaces: [] });
  await running;
  await settle();
  expect(listSpaces).toHaveBeenCalledTimes(3);
  loads.shift()!({ spaces: [] });
  await settle();
  // Nothing more is waiting.
  expect(listSpaces).toHaveBeenCalledTimes(3);

  // With no load running, a notice just loads.
  notice("a");
  expect(listSpaces).toHaveBeenCalledTimes(4);
  loads.shift()!({ spaces: [] });
  await settle();
  expect(listSpaces).toHaveBeenCalledTimes(4);
});
