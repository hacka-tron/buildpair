import { describe, expect, it } from "vitest";
import {
  isNewInvitation,
  knownFrom,
  matchesName,
  newestInvitation,
  openInvitations,
  readBuildpairId,
  startsAsId,
  suggestions,
} from "./add-people";

describe("reading a typed ID", () => {
  it("takes any case, with or without BP, dashes and spaces", () => {
    for (const typed of [
      "BP-ABCD-EFGH-JKMN",
      "bp abcd efgh jkmn",
      "abcdefghjkmn",
      " BP–ABCD—EFGH-JKMN ",
      "bpabcdefghjkmn",
    ])
      expect(readBuildpairId(typed)).toBe("BP-ABCD-EFGH-JKMN");
  });
  it("refuses a name, a short ID and letters no ID has", () => {
    for (const typed of [
      "",
      "Priya",
      "BP-4821-KQ7M",
      "BP-ABCD-EFGH-JKM0",
      "BP-ABCD-EFGH-JKMI",
      "BP-ABCD-EFGH-JKMNP",
    ])
      expect(readBuildpairId(typed)).toBeNull();
  });
  it("knows when an ID is being typed", () => {
    expect(startsAsId("BP-48")).toBe(true);
    expect(startsAsId("bp ab")).toBe(true);
    expect(startsAsId("Bpriya")).toBe(false);
  });
});

const view = (name: string, ...people: [string, string][]) => ({
  name,
  members: Object.fromEntries(people.map(([userId, name]) => [userId, { userId, name }])),
});
const me: [string, string] = ["me", "Maya"];
const spaces = [
  { id: "life", name: "Life" },
  { id: "ship", name: "Ship" },
  { id: "run", name: "Run" },
];
const views = {
  life: view("Life", me, ["ana", "Ana"]),
  ship: view("Ship v1", me, ["priya", "Priya"], ["jordan", "Jordan"], ["ana", "Ana"]),
  run: view("Running", me, ["priya", "Priya"]),
};
const base = { spaceId: "life", userId: "me", spaces, views, blocked: new Set<string>() };
const names = (input: Parameters<typeof suggestions>[0]) => suggestions(input).map((p) => p.name);

describe("who is suggested", () => {
  it("is each person from your other spaces who isn't in this one, once, by name", () => {
    expect(suggestions(base)).toEqual([
      { userId: "jordan", name: "Jordan", spaces: ["Ship v1"] },
      { userId: "priya", name: "Priya", spaces: ["Ship v1", "Running"] },
    ]);
  });
  it("leaves out people you blocked and people already waiting", () => {
    expect(names({ ...base, blocked: new Set(["jordan"]) })).toEqual(["Priya"]);
    expect(names({ ...base, waiting: new Set(["priya"]) })).toEqual(["Jordan"]);
  });
  it("suggests nobody until this space's members are known", () => {
    expect(names({ ...base, views: { ...views, life: view("Life") } })).toEqual([]);
  });
  it("ignores a space you aren't in, or one that isn't in your list", () => {
    const gone = { ...views, ship: view("Ship v1", ["sam", "Sam"]), old: view("Old", me, ["lee", "Lee"]) };
    expect(names({ ...base, views: gone })).toEqual(["Priya"]);
  });
  it("matches a typed name anywhere in it", () => {
    expect(matchesName("Priya", " riy ")).toBe(true);
    expect(matchesName("Priya", "jo")).toBe(false);
  });
  it("says where you know them from", () => {
    expect(knownFrom(["Ship"])).toBe("In Ship");
    expect(knownFrom(["Ship", "Run"])).toBe("In Ship and Run");
    expect(knownFrom(["Ship", "Run", "Read"])).toBe("In Ship and 2 more");
  });
});

describe("what counts on the bell", () => {
  it("is an invitation newer than what was last looked at", () => {
    expect(isNewInvitation(20, 10)).toBe(true);
    expect(isNewInvitation(10, 10)).toBe(false);
    expect(isNewInvitation(0, 0)).toBe(false);
    expect(isNewInvitation(20, undefined)).toBe(false);
    expect(newestInvitation([{ sentAt: 5 }, { sentAt: 9 }])).toBe(9);
    expect(newestInvitation([])).toBe(0);
  });
  it("doesn't count one from someone you just blocked", () => {
    const list = [{ fromUserId: "a" }, { fromUserId: "b" }, {}];
    expect(openInvitations(list, new Set(["a"]))).toEqual([{ fromUserId: "b" }, {}]);
  });
});
