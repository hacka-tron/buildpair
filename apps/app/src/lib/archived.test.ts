import type { Item } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { archivedSpaces, canChange, isArchived, noSpaces, visibilityOffer, waitingToJoin } from "./archived";

const item = (over: Partial<Item> = {}) =>
  ({ ownerId: "me", status: "open", visibility: "space", parentId: null, ...over }) as Item;

describe("isArchived", () => {
  it("follows the loaded space, so archiving and bringing back show before the list does", () => {
    expect(isArchived({ seq: 3, archived: true }, { archived: false })).toBe(true);
    expect(isArchived({ seq: 3, archived: false }, { archived: true })).toBe(false);
  });
  it("uses the list until the space has loaded, also one from a server that doesn't say", () => {
    expect(isArchived({ seq: 0, archived: false }, { archived: true })).toBe(true);
    expect(isArchived({ seq: 0, archived: false }, {})).toBe(false);
    expect(isArchived({ seq: 0, archived: false }, undefined)).toBe(false);
  });
});

it("lists only the archived spaces, by name", () => {
  const all = [
    { name: "work", archived: true },
    { name: "Life" },
    { name: "Art", archived: true },
    { name: "Gym", archived: false },
  ];
  expect(archivedSpaces(all).map((s) => s.name)).toEqual(["Art", "work"]);
  expect(archivedSpaces([])).toEqual([]);
});

it("tells a new account apart from one whose spaces are all archived", () => {
  expect(noSpaces(null)).toBe(null);
  expect(noSpaces([])).toBe("none");
  expect(noSpaces([{ archived: true }])).toBe("archived");
  expect(noSpaces([{ archived: true }, {}])).toBe(null);
});

it("counts who is waiting only for the owner of an open space", () => {
  expect(waitingToJoin(true, false, 2)).toBe(2);
  expect(waitingToJoin(true, true, 2)).toBe(0);
  expect(waitingToJoin(false, false, 2)).toBe(0);
  expect(waitingToJoin(true, false, undefined)).toBe(0);
});

it("offers changes only on your own open item in an open space", () => {
  expect(canChange(item(), "me", false)).toBe(true);
  expect(canChange(item(), "me", true)).toBe(false);
  expect(canChange(item({ ownerId: "sam" }), "me", false)).toBe(false);
  expect(canChange(item({ status: "done" }), "me", false)).toBe(false);
});

it("still offers to make your own item private in an archived space, and nothing else", () => {
  expect(visibilityOffer(item(), "me", true)).toBe("owner");
  expect(visibilityOffer(item({ status: "done" }), "me", true)).toBe("owner");
  expect(visibilityOffer(item({ visibility: "owner" }), "me", true)).toBe(null);
  expect(visibilityOffer(item({ visibility: "owner" }), "me", false)).toBe("space");
  expect(visibilityOffer(item({ ownerId: "sam" }), "me", true)).toBe(null);
  expect(visibilityOffer(item({ parentId: "goal" }), "me", false)).toBe(null);
});
