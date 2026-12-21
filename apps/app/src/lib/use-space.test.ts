import { applyEvents, emptySpace, sequence } from "@buildpair/domain";
import { PROTOCOL_VERSION } from "@buildpair/protocol";
import type { SpaceStorage } from "@buildpair/sync";
import { useEffect } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const log: string[] = [];
/** What the device holds: who saved what, with what, in order. */
let saveGate: Promise<void> = Promise.resolve();
const storage: SpaceStorage = {
  // Whoever asks is the owner of a space that exists, so their changes are allowed.
  load: async (userId) => ({
    confirmed: applyEvents(
      emptySpace(),
      sequence(
        [
          {
            type: "space.created",
            actorId: userId,
            commandId: null,
            at: "2026-10-10T09:00:00.000Z",
            payload: { name: "Life", purpose: "Family" },
          },
          {
            type: "member.joined",
            actorId: userId,
            commandId: null,
            at: "2026-10-10T09:00:00.000Z",
            payload: { member: { userId, role: "owner" as const, name: userId } },
          },
        ],
        0,
      ),
    ),
    pending: [],
    v: PROTOCOL_VERSION,
  }),
  save: async (userId, spaceId) => {
    await saveGate;
    log.push(`saved ${userId}:${spaceId}`);
  },
};
vi.mock("react", () => ({ useEffect: vi.fn(), useSyncExternalStore: vi.fn(), useMemo: vi.fn() }));
vi.mock("./storage", () => ({
  spaceStorage: storage,
  clearCopies: async (keep?: string) => void log.push(`clear keeping ${keep ?? "nobody"}`),
}));
vi.mock("./transport", () => ({
  connectInbox: () => () => undefined,
  spaceTransport: { connect: () => ({ send: vi.fn(), close: vi.fn() }) },
}));
vi.mock("./unread", () => ({ connectReads: vi.fn(), mergeReads: vi.fn() }));
vi.mock("./request-notices", () => ({ requestsChanged: vi.fn() }));

const { getSync, stopAllSyncs, stopSpaceSyncs, useInbox } = await import("./use-space");
const settle = () => new Promise((r) => setTimeout(r, 0));
const session = (userId: string) => {
  useInbox(userId);
  vi.mocked(useEffect).mock.calls.at(-1)![0]();
};

let open: () => void;
beforeEach(async () => {
  // Nobody signed in at the start of each test.
  session("");
  await settle();
  log.length = 0;
  saveGate = new Promise((r) => {
    open = r;
  });
});
afterEach(() => {
  open();
  vi.useRealTimers();
});

/** The person's space is loaded, then they make a change whose save waits at the gate. */
async function change(userId: string) {
  const sync = getSync("life", userId);
  for (let i = 0; i < 20; i++) await Promise.resolve();
  const r = sync.dispatch({
    type: "message.send",
    payload: { messageId: "01JZ8Q2V9W3X4Y5Z6A7B8C9D01", body: "hi" },
  });
  expect(r.ok).toBe(true);
}

it("clears the earlier person's copies only after their saves under way are on the device", async () => {
  session("maya");
  open();
  await settle();
  saveGate = new Promise((r) => {
    open = r;
  });
  await change("maya");
  // The screen for Maya let go of her syncs first (as the spaces list does), then the inbox noticed.
  void stopSpaceSyncs("maya");
  session("jordan");
  await settle();
  expect(log).toEqual([]);
  open();
  await vi.waitFor(() => expect(log).toEqual(["saved maya:life", "clear keeping jordan"]));
});

it("does not wait forever for a save that hangs, and never touches the new person's copies", async () => {
  vi.useFakeTimers();
  session("maya");
  await vi.advanceTimersByTimeAsync(1);
  await change("maya");
  session("jordan");
  await vi.advanceTimersByTimeAsync(1_000);
  expect(log).toEqual([]);
  await vi.advanceTimersByTimeAsync(10_000);
  expect(log).toEqual(["clear keeping jordan"]);
});

it("keeps whoever is signed in when the clearing runs, not whoever was when it was asked for", async () => {
  vi.useFakeTimers();
  session("maya");
  await vi.advanceTimersByTimeAsync(1);
  await change("maya");
  session("");
  session("jordan");
  await vi.advanceTimersByTimeAsync(10_000);
  expect(log).toEqual(["clear keeping jordan"]);
});

it("doesn't make a sign-out wait for another person's save that never settles", async () => {
  vi.useFakeTimers();
  session("maya");
  await vi.advanceTimersByTimeAsync(1);
  await change("maya");
  void stopSpaceSyncs("maya");
  let done = false;
  void stopAllSyncs().then(() => {
    done = true;
  });
  await vi.advanceTimersByTimeAsync(0);
  expect(done).toBe(true);
});

it("gives up on the signing-out person's own hanging save after the limit", async () => {
  vi.useFakeTimers();
  session("maya");
  await vi.advanceTimersByTimeAsync(1);
  await change("maya");
  let done = false;
  void stopAllSyncs().then(() => {
    done = true;
  });
  await vi.advanceTimersByTimeAsync(4_000);
  expect(done).toBe(false);
  await vi.advanceTimersByTimeAsync(2_000);
  expect(done).toBe(true);
});
