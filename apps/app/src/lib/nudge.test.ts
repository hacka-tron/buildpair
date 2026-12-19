import { Ending } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { clipEnding, endingToSave, nudgeLine } from "./nudge";

describe("nudgeLine", () => {
  it("names both people", () => {
    expect(nudgeLine({ author: "Jordan", target: "Maya" })).toBe("Jordan nudged Maya 👋");
  });

  it("adds the nudged person's ending, and ignores an empty one", () => {
    expect(nudgeLine({ author: "Jordan", target: "Maya", ending: "and owes them a coffee" })).toBe(
      "Jordan nudged Maya 👋 and owes them a coffee",
    );
    expect(nudgeLine({ author: "Jordan", target: "Maya", ending: "  " })).toBe("Jordan nudged Maya 👋");
  });

  it("leaves the ending out when the viewer blocked the person nudged", () => {
    expect(
      nudgeLine({ author: "Sam", target: "Jordan", ending: "and owes them a coffee", targetBlocked: true }),
    ).toBe("Sam nudged Jordan 👋");
  });
});

describe("clipEnding", () => {
  it("counts characters, so 40 emoji fit and the 41st is cut", () => {
    expect([...clipEnding("😀".repeat(45))]).toHaveLength(40);
    expect(clipEnding("short")).toBe("short");
  });
});

describe("a pasted ending", () => {
  it("loses invisible characters as it's typed, so the room takes what's left", () => {
    expect(clipEnding("קפה\u200F!")).toBe("קפה!");
    expect(clipEnding("a\tb\nc\u2028d")).toBe("a b c d");
    // Joiners that words and emoji need stay.
    expect(clipEnding("می\u200Cخواهد")).toBe("می\u200Cخواهد");
    expect(clipEnding("👨\u200D👩\u200D👧")).toBe("👨\u200D👩\u200D👧");
  });

  it("counts as no ending when there is nothing to see", () => {
    for (const t of ["\u200B", "\u200F", " \t ", "\u2800"]) expect(endingToSave(clipEnding(t))).toBe("");
    expect(endingToSave("  and owes them a coffee ")).toBe("and owes them a coffee");
  });

  it("is always something the room accepts", () => {
    for (const t of ["קפה\u200F!", "a\tb", "\u200B", "😀".repeat(45), "\u202Eabc\u0000"])
      expect(Ending.safeParse(endingToSave(clipEnding(t))).success).toBe(true);
  });
});
