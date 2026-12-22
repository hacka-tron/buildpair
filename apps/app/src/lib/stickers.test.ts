import { STICKER_IDS } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { previewText, STICKER_PICTURE, STICKERS, stickerOf } from "./stickers";

describe("stickers", () => {
  it("draws every sticker the protocol lists, in order, with words and a picture", () => {
    expect(STICKERS.map((s) => s.id)).toEqual([...STICKER_IDS]);
    expect(STICKERS.map((s) => s.words)).toEqual([
      "Proud of you",
      "Ship it",
      "Where you at?",
      "Rest day",
      "You got this",
      "Let's go",
    ]);
    for (const id of STICKER_IDS) expect(STICKER_PICTURE[id]).toBeTruthy();
  });

  it("reads a sticker line, and nothing else", () => {
    expect(stickerOf({ kind: "sticker", body: "proud" })).toMatchObject({
      words: "Proud of you",
      picture: "🏅",
    });
    expect(stickerOf({ kind: "sticker", body: "unknown-one" })).toBeNull();
    expect(stickerOf({ kind: "text", body: "proud" })).toBeNull();
  });

  it("previews a sticker as its words and other lines as their text", () => {
    expect(previewText({ kind: "sticker", body: "lets-go" })).toBe("Let's go");
    expect(previewText({ kind: "text", body: "hi there" })).toBe("hi there");
  });

  it("uses no colons or semicolons in what people read", () => {
    for (const s of STICKERS) expect(s.words).not.toMatch(/[:;]/);
  });
});
