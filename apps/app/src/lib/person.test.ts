import { useEffect } from "react";
import { beforeEach, expect, it, vi } from "vitest";

const log: string[] = [];
vi.mock("react", () => ({ useEffect: vi.fn() }));
vi.mock("./config", () => ({ API_URL: "http://api.test" }));
vi.mock("./auth", () => ({ authHeaders: async () => ({}) }));
vi.mock("./blocks", () => ({ resetBlocks: () => log.push("blocks reset") }));
vi.mock("./spaces", () => ({ resetSpaces: () => log.push("spaces reset") }));
vi.mock("./ticks", () => ({
  flushDeletes: () => log.push("deletes sent"),
  notify: (text: string) => log.push(`notice: ${text}`),
}));

const { asQuery } = await import("./api");
const { usePerson: drawLayout } = await import("./person");

/** One draw of the root layout, with its effects run. */
function draw(userId: string, answered = true) {
  const key = drawLayout(userId, answered);
  for (const call of vi.mocked(useEffect).mock.calls.splice(0)) call[0]();
  return key;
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
  const first = draw("maya");
  expect(draw("maya")).toBe(first);
  expect(draw("")).toBe(first);
  expect(draw("jordan")).toBe(first);
  // Only the sign-out cleared the earlier person's lists. Nobody was told anything.
  expect(log).toEqual(["deletes sent", "blocks reset", "spaces reset"]);
});

it("starts the screens again, with one plain line, when the session goes straight to someone else", () => {
  const first = draw("maya");
  const second = draw("jordan");
  expect(second).not.toBe(first);
  expect(draw("jordan")).toBe(second);
  expect(log).toEqual([
    "deletes sent",
    "blocks reset",
    "spaces reset",
    "notice: Someone else is signed in now. What was typed before is gone.",
  ]);
});

it("forgets the earlier person's lists when the session ends some other way, without a notice", () => {
  draw("maya");
  log.length = 0;
  draw("");
  expect(log).toEqual(["deletes sent", "blocks reset", "spaces reset"]);
});

it("changes nothing while the session check has no answer yet", () => {
  draw("maya");
  const key = draw("", false);
  expect(draw("maya")).toBe(key);
  expect(log).toEqual([]);
});
