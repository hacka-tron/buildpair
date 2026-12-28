import { useEffect } from "react";
import { beforeEach, expect, it, vi } from "vitest";

const log: string[] = [];
let kept: unknown;
vi.mock("react", () => ({
  useEffect: vi.fn(),
  useState: (first: unknown) => {
    kept ??= first;
    return [
      kept,
      (next: unknown) => {
        kept = next;
      },
    ];
  },
}));
vi.mock("./config", () => ({ API_URL: "http://api.test" }));
vi.mock("./auth", () => ({ authHeaders: async () => ({}) }));
vi.mock("./blocks", () => ({ resetBlocks: () => log.push("blocks reset") }));
vi.mock("./invitations", () => ({ resetInvitations: () => log.push("invitations reset") }));
vi.mock("./notices", () => ({ resetNotices: () => log.push("notices reset") }));
vi.mock("./reminders", () => ({ resetReminders: () => log.push("reminders reset") }));
vi.mock("./spaces", () => ({ resetSpaces: () => log.push("spaces reset") }));
vi.mock("./ticks", () => ({
  flushDeletes: () => log.push("deletes sent"),
  notify: (text: string) => log.push(`notice: ${text}`),
}));

const { asQuery } = await import("./api");
const { usePerson: drawLayout } = await import("./person");

/** One draw of the root layout, with its effects run after it. Whether it drew the screens. */
function draw(userId: string, answered = true) {
  const screens = drawLayout(userId, answered);
  if (!screens) expect(log).toEqual([]);
  for (const call of vi.mocked(useEffect).mock.calls.splice(0)) call[0]();
  return screens;
}

beforeEach(() => {
  draw("", true);
  log.length = 0;
});

it("tells requests whom the screen was drawn for", () => {
  draw("maya");
  expect(asQuery()).toEqual({ query: { as: "maya" } });
  draw("jordan");
  expect(asQuery()).toEqual({ query: { as: "jordan" } });
});

it("keeps the screens when someone signs in or out, or the same person is checked again", () => {
  expect(draw("maya")).toBe(true);
  expect(draw("maya")).toBe(true);
  expect(draw("")).toBe(true);
  expect(draw("jordan")).toBe(true);
  // Only the sign-out cleared the earlier person's lists. Nobody was told anything.
  expect(log).toEqual([
    "deletes sent",
    "blocks reset",
    "reminders reset",
    "spaces reset",
    "invitations reset",
    "notices reset",
  ]);
});

it("draws nobody's screens until the earlier person's things are put away, then says so in one line", () => {
  draw("maya");
  expect(draw("jordan")).toBe(false);
  expect(draw("jordan")).toBe(true);
  expect(draw("jordan")).toBe(true);
  expect(log).toEqual([
    "deletes sent",
    "blocks reset",
    "reminders reset",
    "spaces reset",
    "invitations reset",
    "notices reset",
    "notice: Someone else is signed in now. What was typed before is gone.",
  ]);
});

it("forgets the earlier person's lists when the session ends some other way, without a notice", () => {
  draw("maya");
  log.length = 0;
  draw("");
  expect(log).toEqual([
    "deletes sent",
    "blocks reset",
    "reminders reset",
    "spaces reset",
    "invitations reset",
    "notices reset",
  ]);
});

it("changes nothing while the session check has no answer yet", () => {
  draw("maya");
  expect(draw("", false)).toBe(true);
  expect(draw("maya")).toBe(true);
  expect(log).toEqual([]);
});
