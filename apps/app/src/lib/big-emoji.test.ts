import { describe, expect, it } from "vitest";
import { isBigEmoji } from "./big-emoji";

describe("big emoji", () => {
  it("counts one to three emoji, spaces allowed", () => {
    expect(isBigEmoji("🎉")).toBe(true);
    expect(isBigEmoji("🎉 🔥")).toBe(true);
    expect(isBigEmoji("  🎉🔥👍 ")).toBe(true);
    expect(isBigEmoji("🎉🔥👍🙌")).toBe(false);
    expect(isBigEmoji("🎉 🔥 👍 🙌")).toBe(false);
  });

  it("shows words, digits and empty lines as normal", () => {
    expect(isBigEmoji("")).toBe(false);
    expect(isBigEmoji("   ")).toBe(false);
    expect(isBigEmoji("nice 🎉")).toBe(false);
    expect(isBigEmoji("🎉!")).toBe(false);
    expect(isBigEmoji("1")).toBe(false);
    expect(isBigEmoji("#")).toBe(false);
    expect(isBigEmoji("*")).toBe(false);
    expect(isBigEmoji("123")).toBe(false);
    expect(isBigEmoji("©")).toBe(false);
  });

  it("counts a skin tone as part of its emoji", () => {
    expect(isBigEmoji("👍🏽")).toBe(true);
    expect(isBigEmoji("👍🏽👍🏿👍🏻")).toBe(true);
    expect(isBigEmoji("👍🏽👍🏿👍🏻👍")).toBe(false);
    expect(isBigEmoji("🏽")).toBe(false);
  });

  it("counts a flag as one", () => {
    expect(isBigEmoji("🇨🇦")).toBe(true);
    expect(isBigEmoji("🇨🇦🇯🇵🇫🇷")).toBe(true);
    expect(isBigEmoji("🇨🇦🇯🇵🇫🇷🇺🇸")).toBe(false);
    expect(isBigEmoji("🇨")).toBe(false);
    expect(isBigEmoji("🏴󠁧󠁢󠁥󠁮󠁧󠁿")).toBe(true);
  });

  it("counts a joined emoji as one", () => {
    expect(isBigEmoji("👨‍👩‍👧‍👦")).toBe(true);
    expect(isBigEmoji("👩🏽‍💻")).toBe(true);
    expect(isBigEmoji("🏳️‍🌈")).toBe(true);
    expect(isBigEmoji("👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦")).toBe(true);
    expect(isBigEmoji("👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦👨‍👩‍👧‍👦")).toBe(false);
  });

  it("counts keycaps and variation selectors", () => {
    expect(isBigEmoji("1️⃣")).toBe(true);
    expect(isBigEmoji("#️⃣*️⃣0️⃣")).toBe(true);
    expect(isBigEmoji("❤️")).toBe(true);
    expect(isBigEmoji("❤")).toBe(true);
    expect(isBigEmoji("❤️❤️❤️❤️")).toBe(false);
    expect(isBigEmoji("™️")).toBe(true);
  });
});
