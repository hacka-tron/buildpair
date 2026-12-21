import { applyEvents, emptySpace } from "@buildpair/domain";
import { expect, it, vi } from "vitest";

vi.mock("react", () => ({ useEffect: vi.fn(), useSyncExternalStore: () => ({ life: 0 }) }));
vi.mock("./storage", () => ({ kvStorage: { get: async () => null, set: async () => undefined } }));
const { useUnread } = await import("./unread");

const view = {
  ...applyEvents(emptySpace(), []),
  messages: [
    {
      id: "01JZ8Q2V9W3X4Y5Z6A7B8C9D00",
      seq: 1,
      authorId: "jordan",
      kind: "text" as const,
      body: "x",
      itemId: null,
      createdAt: "2026-10-16T09:00:00.000Z",
    },
  ],
};

it("counts nothing as new while we don't know who is blocked", () => {
  expect([...useUnread(["life"], { life: view }, "maya", new Set(), true)]).toEqual(["life"]);
  expect([...useUnread(["life"], { life: view }, "maya", new Set(), false)]).toEqual([]);
});
