import { MemoryStorage } from "@buildpair/sync";
import { useEffect } from "react";
import { beforeEach, expect, it, vi } from "vitest";

const log: string[] = [];
const signOutRequest = vi.fn(async () => {
  log.push("request");
});
vi.mock("react", () => ({ useEffect: vi.fn(), useSyncExternalStore: vi.fn() }));
vi.mock("./auth", () => ({ authClient: { signOut: signOutRequest, useSession: vi.fn() } }));
vi.mock("./blocks", () => ({ resetBlocks: vi.fn() }));
vi.mock("./storage", () => ({
  spaceStorage: new MemoryStorage(),
  clearCopies: async () => void log.push("clear"),
  forgetPerson: async (id: string) => void log.push(`forget ${id}`),
}));
vi.mock("./transport", () => ({
  connectInbox: () => () => undefined,
  spaceTransport: { connect: () => ({ send: vi.fn(), close: () => log.push("stop") }) },
}));
vi.mock("./unread", () => ({ connectReads: vi.fn(), mergeReads: vi.fn() }));

const { signOut, signOutDeleted } = await import("./sign-out");
const { getSync, useInbox } = await import("./use-space");
const settle = () => new Promise((r) => setTimeout(r, 0));
const session = (userId: string) => {
  useInbox(userId);
  vi.mocked(useEffect).mock.calls.at(-1)![0]();
};

beforeEach(async () => {
  getSync("life", "maya");
  await settle();
  log.length = 0;
});

it("stops syncing, signs out, then clears the device", async () => {
  await signOut();
  expect(log).toEqual(["stop", "request", "clear"]);
});

it("clears the device when the sign-out request can't get through", async () => {
  signOutRequest.mockRejectedValueOnce(new TypeError("Network request failed"));
  await expect(signOut()).rejects.toThrow();
  expect(log).toEqual(["stop", "clear"]);
});

it("drops a deleted person's waiting changes even when signing out fails", async () => {
  signOutRequest.mockRejectedValueOnce(new TypeError("Network request failed"));
  await expect(signOutDeleted("maya")).rejects.toThrow();
  expect(log).toEqual(["stop", "clear", "forget maya"]);
});

it("does the same when the session ends somewhere else, but not at the first check", async () => {
  session("");
  session("maya");
  await settle();
  expect(log).toEqual([]);
  session("");
  await settle();
  expect(log).toEqual(["stop", "clear"]);
});
