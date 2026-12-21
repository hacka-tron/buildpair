import { type ConnectionHandlers, MemoryStorage } from "@buildpair/sync";
import { useEffect } from "react";
import { expect, it, vi } from "vitest";

let userId = "maya";
const closeInbox = vi.fn();
const connect = vi.fn((_spaceId: string, handlers: ConnectionHandlers) => ({
  close: vi.fn(handlers.onClose),
  send: vi.fn(),
}));

vi.mock("react", () => ({
  useEffect: vi.fn(),
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
}));
vi.mock("./auth", () => ({ authClient: { useSession: () => ({ data: { user: { id: userId } } }) } }));
vi.mock("./storage", () => ({ spaceStorage: new MemoryStorage() }));
vi.mock("./transport", () => ({
  connectInbox: () => closeInbox,
  spaceTransport: { connect },
}));
vi.mock("./unread", () => ({ connectReads: vi.fn(), mergeReads: vi.fn() }));

const { useSpaces: renderSpaces } = await import("./spaces");
const { getSync, stopAllSyncs, useInbox } = await import("./use-space");

it("stops the earlier person's spaces during render, keeping the new inbox and spaces open", async () => {
  renderSpaces();
  const old = getSync("old", userId);
  await Promise.resolve();
  expect(connect).toHaveBeenCalledTimes(1);
  const notified = vi.fn();
  old.subscribe(notified);
  const oldConnection = connect.mock.results[0]!.value;

  userId = "jordan";
  useInbox(userId);
  vi.mocked(useEffect).mock.calls.at(-1)![0]();
  const next = getSync("new", userId);
  await Promise.resolve();
  const newConnection = connect.mock.results[1]!.value;
  try {
    renderSpaces();
    expect(oldConnection.close).toHaveBeenCalledTimes(1);
    expect(newConnection.close).not.toHaveBeenCalled();
    expect(notified).not.toHaveBeenCalled();
    expect(closeInbox).not.toHaveBeenCalled();
    expect(getSync("new", userId)).toBe(next);
  } finally {
    stopAllSyncs();
  }
  expect(newConnection.close).toHaveBeenCalledTimes(1);
  expect(closeInbox).toHaveBeenCalledTimes(1);
});
