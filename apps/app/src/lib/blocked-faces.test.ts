import { emptySpace, type SpaceState } from "@buildpair/domain";
import type { Item, Message } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import type { SpaceSummary } from "./api";
import { toDoLabel } from "./goal";
import {
  addedByLine,
  aloneInSpace,
  lastLine,
  memberTag,
  noMatches,
  notBlocked,
  peopleLabel,
  peopleSummary,
  phoneSeparators,
  shownMembers,
  shownOthers,
  spacePeople,
} from "./hold-back";
import { quietPeople } from "./people";
import { checkIns, nudgeFor, supportedRows } from "./supporting";

const NOW = Date.parse("2026-12-21T12:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW - n * 86_400_000).toISOString();
const none: ReadonlySet<string> = new Set();
const blocking = (...ids: string[]): ReadonlySet<string> => new Set(ids);

const goal: Item = {
  id: "g1",
  kind: "goal",
  title: "Half marathon",
  ownerId: "alex",
  parentId: null,
  visibility: "space",
  status: "open",
  dueOn: null,
  dueTime: null,
  timesPerWeek: null,
  doneOn: [],
  skippedOn: [],
  notes: "",
  repeat: null,
  createdAt: daysAgo(20),
};
const say = (id: string, authorId: string, createdAt: string): Message => ({
  id,
  seq: 1,
  authorId,
  kind: "text",
  body: `words ${id}`,
  itemId: null,
  createdAt,
});

/** Alex owns it, "me" and Sam support it. Alex has been quiet for nine days with a goal open. */
function room(extra: Partial<SpaceState> = {}): SpaceState {
  return {
    ...emptySpace(),
    seq: 5,
    name: "Running",
    members: {
      alex: { userId: "alex", role: "owner", name: "Alex" },
      me: { userId: "me", role: "supporter", name: "Me" },
      sam: { userId: "sam", role: "supporter", name: "Sam" },
    },
    items: { g1: goal },
    messages: [say("m1", "alex", daysAgo(9)), say("m2", "sam", daysAgo(2))],
    ...extra,
  };
}
const summaries: SpaceSummary[] = [{ id: "run", name: "Running", purpose: "Marathon", role: "supporter" }];
const views = (v: SpaceState) => ({ run: v });

describe("faces", () => {
  const members = Object.values(room().members);
  it("leaves a blocked person out and keeps you", () => {
    expect(shownMembers(members, "me", blocking("sam")).map((m) => m.userId)).toEqual(["alex", "me"]);
    expect(shownOthers(members, "me", blocking("sam")).map((m) => m.userId)).toEqual(["alex"]);
  });
  it("never drops you, even if your own id is in the list", () => {
    expect(shownMembers(members, "me", blocking("me")).map((m) => m.userId)).toContain("me");
  });
  it("shows a person again once unblocked", () => {
    expect(shownOthers(members, "me", none)).toHaveLength(2);
  });
  it("has no face for a blocked person who left", () => {
    const left = room({ members: { me: room().members.me! }, former: { sam: "Sam" } });
    expect(shownOthers(Object.values(left.members), "me", blocking("sam"))).toEqual([]);
  });
});

describe("who is in a space, in words", () => {
  it("says Only you only when nobody else at all is a member", () => {
    expect(peopleSummary([], 0)).toBe("Only you");
    expect(aloneInSpace({ members: { me: room().members.me! } }, "me")).toBe(true);
  });
  it("never says Only you when a blocked person is a member", () => {
    const withBlocked = { members: { me: room().members.me!, sam: room().members.sam! } };
    expect(aloneInSpace(withBlocked, "me")).toBe(false);
    expect(peopleSummary([], 1)).toBe("1 blocked person");
    expect(peopleSummary([], 2)).toBe("2 blocked people");
    expect(peopleSummary([], 1)).not.toMatch(/only you/i);
  });
  it("names only the others when there are others too", () => {
    expect(peopleSummary(["Alex"], 1)).toBe("Alex");
    expect(peopleSummary(["Alex", "Jo"], 3)).toBe("Alex and Jo");
  });
  it("says it in the spoken label as well", () => {
    expect(peopleLabel("Running", peopleSummary([], 1), true)).toBe(
      "Running, 1 blocked person. Open the people in this space.",
    );
  });
  it("is alone again once the only blocked member has left", () => {
    expect(aloneInSpace(room({ members: { me: room().members.me! }, former: { sam: "Sam" } }), "me")).toBe(
      true,
    );
  });
});

describe("here now, typing and the People list", () => {
  it("leaves a blocked person out of who is here and who is typing", () => {
    expect(notBlocked(["sam", "alex"], blocking("sam"))).toEqual(["alex"]);
    expect(notBlocked(["sam"], blocking("sam"))).toEqual([]);
    expect(notBlocked(["sam"], none)).toEqual(["sam"]);
  });
  it("marks a blocked person in words, whether or not they are here", () => {
    expect(memberTag({ role: "supporter" }, true, true)).toBe("Blocked");
    expect(memberTag({ role: "owner" }, false, true)).toBe("Blocked");
    expect(memberTag({ role: "supporter" }, true, false)).toBe("Here now");
    expect(memberTag({ role: "owner" }, false, false)).toBe("Owner");
  });
});

describe("the time of last activity on Spaces", () => {
  it("comes from the newest line of someone not blocked, or you", () => {
    const v = room({ messages: [say("a", "me", daysAgo(5)), say("b", "sam", daysAgo(1))] });
    expect(lastLine(v, blocking("sam"))?.id).toBe("a");
    expect(lastLine(v, none)?.id).toBe("b");
  });
  it("is nothing when every line is from a blocked person", () => {
    expect(lastLine(room({ messages: [say("b", "sam", daysAgo(1))] }), blocking("sam"))).toBeUndefined();
    expect(lastLine(undefined, none)).toBeUndefined();
  });
});

describe("Supporting", () => {
  it("raises no check-in for a blocked owner, and does once unblocked", () => {
    expect(checkIns(summaries, views(room()), NOW, blocking("alex"))).toEqual([]);
    expect(checkIns(summaries, views(room()), NOW, none)).toHaveLength(1);
    expect(checkIns(summaries, views(room()), NOW, blocking("sam"))).toHaveLength(1);
  });
  it("keeps a blocked owner's space in the list by name, without their name or face", () => {
    const [row] = supportedRows(summaries, views(room()), "me", blocking("alex"));
    expect(row).toMatchObject({ spaceId: "run", spaceName: "Running", ownerId: "", ownerName: "" });
    expect(JSON.stringify(row)).not.toContain("Alex");
  });
  it("counts only people you haven't blocked as the others", () => {
    expect(supportedRows(summaries, views(room()), "me", none)[0]?.othersCount).toBe(1);
    expect(supportedRows(summaries, views(room()), "me", blocking("sam"))[0]?.othersCount).toBe(0);
    expect(supportedRows(summaries, views(room()), "me", blocking("sam"))[0]?.ownerName).toBe("Alex");
  });
  it("takes the row's last line and time from someone not blocked", () => {
    const [row] = supportedRows(summaries, views(room()), "me", blocking("sam"));
    expect(row?.last?.id).toBe("m1");
    expect(row?.lastBy).toBe("Alex");
  });
  it("leaves a blocked owner out of the quiet cards on Today", () => {
    expect(quietPeople(summaries, views(room()), "me", blocking("alex"), NOW)).toEqual([]);
    expect(quietPeople(summaries, views(room()), "me", none, NOW)).toHaveLength(1);
  });
});

describe("the nudge strip in a space", () => {
  it("is not offered for a blocked owner, and is once unblocked", () => {
    expect(nudgeFor(room(), "me", NOW, blocking("alex"))).toBeNull();
    expect(nudgeFor(room(), "me", NOW, none)?.ownerName).toBe("Alex");
    expect(nudgeFor(room(), "me", NOW, blocking("sam"))?.ownerName).toBe("Alex");
  });
});

describe("while the blocked list is unknown", () => {
  it("leaves no stray separator when the people are held back", () => {
    expect(phoneSeparators({ people: false, flame: false, status: true })).toEqual({ comma: "", dot: "" });
    expect(phoneSeparators({ people: false, flame: true, status: true })).toEqual({ comma: "", dot: " · " });
    expect(phoneSeparators({ people: true, flame: true, status: true })).toEqual({ comma: ", ", dot: " · " });
    expect(phoneSeparators({ people: true, flame: false, status: false })).toEqual({ comma: "", dot: "" });
  });
  it("leaves the goal strip's to-do count out", () => {
    expect(toDoLabel(null)).toBe("");
    expect(toDoLabel(1)).toBe("1 to do");
  });
  it("says why nothing matches in the search", () => {
    expect(noMatches(true)).toBe("Nothing matches.");
    expect(noMatches(false)).toMatch(/blocked/);
  });
});

describe("who is in a space for you", () => {
  const me = { userId: "me", name: "Me" };
  const alex = { userId: "alex", name: "Alex" };
  const sam = { userId: "sam", name: "Sam" };
  const of = (...m: { userId: string; name: string }[]) => ({
    members: Object.fromEntries(m.map((x) => [x.userId, x])),
  });
  it("is not known for an empty view", () => {
    expect(spacePeople(of(), "me", none)).toEqual({ known: false });
    expect(spacePeople(undefined, "me", none)).toEqual({ known: false });
    expect(aloneInSpace(of(), "me")).toBe(false);
  });
  it("is not known while you are not yet a member, whoever else is", () => {
    expect(spacePeople(of(alex), "me", none)).toEqual({ known: false });
    expect(spacePeople(of(alex, sam), "me", blocking("alex", "sam"))).toEqual({ known: false });
    expect(aloneInSpace(of(alex), "me")).toBe(false);
  });
  it("counts blocked others by ID once you are a member", () => {
    expect(spacePeople(of(me, alex, sam), "me", blocking("sam"))).toMatchObject({
      known: true,
      blockedOthers: 1,
      alone: false,
    });
    const both = spacePeople(of(me, alex, sam), "me", blocking("alex", "sam"));
    expect(both).toMatchObject({ known: true, others: [], blockedOthers: 2, alone: false });
    expect(spacePeople(of(me), "me", none)).toMatchObject({ known: true, blockedOthers: 0, alone: true });
  });
  it("ignores blocked IDs that are not members", () => {
    expect(spacePeople(of(me, alex), "me", blocking("gone"))).toMatchObject({ blockedOthers: 0 });
  });
});

describe("a blocked person's name", () => {
  it("stays out of a to-do's Added by line", () => {
    expect(addedByLine("Sam", true)).toBe("Added by someone you blocked");
    expect(addedByLine("Sam", false)).toBe("Added by Sam");
  });
});

describe("Supporting row with no lines", () => {
  it("is empty only when the space has no lines at all", () => {
    expect(supportedRows(summaries, views(room({ messages: [] })), "me", none)[0]?.empty).toBe(true);
    const onlyBlocked = room({ messages: [say("b", "sam", daysAgo(1))] });
    const [row] = supportedRows(summaries, views(onlyBlocked), "me", blocking("sam"));
    expect(row?.last).toBeUndefined();
    expect(row?.empty).toBe(false);
  });

  it("is not empty while the space has not loaded", () => {
    const notLoaded = room({ messages: [], seq: 0 });
    expect(supportedRows(summaries, views(notLoaded), "me", none)[0]?.empty).toBe(false);
    expect(supportedRows(summaries, {}, "me", none)[0]?.empty).toBe(false);
  });
});
