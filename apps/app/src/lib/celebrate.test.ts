import { describe, expect, it } from "vitest";
import { effectFor } from "./celebrate";

describe("effectFor", () => {
  it("finds the celebration words", () => {
    expect(effectFor("congrats!")).toBe("🎉");
    expect(effectFor("Congratulations, Dana")).toBe("🎉");
    expect(effectFor("HAPPY BIRTHDAY Sam")).toBe("🎂");
    expect(effectFor("we shipped it")).toBe("🚀");
    expect(effectFor("Launched!")).toBe("🚀");
    expect(effectFor("so proud 🎉")).toBe("🎉");
  });

  it("takes let's go with a straight or curly apostrophe", () => {
    expect(effectFor("let's go")).toBe("🔥");
    expect(effectFor("Let\u2019s go!!")).toBe("🔥");
    expect(effectFor("ok, let's  go team")).toBe("🔥");
  });

  it("matches whole words only", () => {
    expect(effectFor("worshipped")).toBeNull();
    expect(effectFor("unshipped")).toBeNull();
    expect(effectFor("shipped2")).toBeNull();
    expect(effectFor("prelaunched")).toBeNull();
    expect(effectFor("congratsss")).toBeNull();
    expect(effectFor("unhappy birthday")).toBeNull();
    expect(effectFor("happy birthdays")).toBeNull();
    expect(effectFor("lets go")).toBeNull();
    expect(effectFor("let's gone")).toBeNull();
    expect(effectFor("élaunched")).toBeNull();
  });

  it("matches next to punctuation and inside quotes", () => {
    expect(effectFor("(shipped)")).toBe("🚀");
    expect(effectFor("big-congrats")).toBe("🎉");
    expect(effectFor("'shipped'")).toBe("🚀");
  });

  it("needs a phrase's words together", () => {
    expect(effectFor("happy today, no birthday")).toBeNull();
    expect(effectFor("")).toBeNull();
    expect(effectFor("just a normal line")).toBeNull();
  });
});
