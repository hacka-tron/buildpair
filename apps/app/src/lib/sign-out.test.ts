import { MemoryStorage } from "@buildpair/sync";
import { useEffect } from "react";
import { beforeEach, expect, it, vi } from "vitest";

const log: string[] = [];
const kept: string[] = [];
const signOutRequest = vi.fn(async () => {
  log.push("request");
});
vi.mock("react", () => ({ useEffect: vi.fn(), useSyncExternalStore: vi.fn() }));
vi.mock("./auth", () => ({ authClient: { signOut: signOutRequest, useSession: vi.fn() } }));
vi.mock("./blocks", () => ({ resetBlocks: vi.fn() }));
const resetInvitations = vi.fn();
vi.mock("./invitations", () => ({ resetInvitations }));
const resetNotices = vi.fn();
vi.mock("./notices", () => ({ resetNotices }));
vi.mock("./storage", () => ({
  spaceStorage: new MemoryStorage(),
  clearCopies: async (keep?: string) => {
    log.push("clear");
    kept.push(keep ?? "");
  },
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
  kept.length = 0;
  getSync("life", "maya");
  await settle();
  log.length = 0;
});

it("stops syncing, signs out, then clears the device", async () => {
  await signOut();
  expect(log).toEqual(["stop", "request", "clear"]);
  expect(resetInvitations).toHaveBeenCalled();
  expect(resetNotices).toHaveBeenCalled();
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

it("leaves alone the copies of someone who signed in while the sign-out was under way", async () => {
  session("maya");
  signOutRequest.mockImplementationOnce(async () => {
    session("");
    session("jordan");
  });
  await signOut();
  await settle();
  expect(kept.length).toBeGreaterThan(0);
  expect(kept.every((k) => k === "jordan")).toBe(true);
  session("");
});

it("clears everything when the sign-out request fails and the person here is still the one leaving", async () => {
  session("maya");
  signOutRequest.mockRejectedValueOnce(new TypeError("Network request failed"));
  await expect(signOut()).rejects.toThrow();
  expect(kept).toEqual([""]);
  session("");
});
