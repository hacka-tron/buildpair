import { describe, expect, it } from "vitest";
import { clipEnding, nudgeLine } from "./nudge";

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
