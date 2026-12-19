import { describe, expect, it } from "vitest";
import { nudgeLine } from "./nudge";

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
});
