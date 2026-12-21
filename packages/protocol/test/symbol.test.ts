import { describe, expect, it } from "vitest";
import {
  autoSymbol,
  Command,
  EMOJI_BASE_RANGES,
  isOneEmoji,
  SPACE_ICONS,
  SpaceEvent,
  SpaceSymbol,
  symbolFromText,
  symbolToText,
} from "../src";

const id = "01JZ8Q2V9W3X4Y5Z6A7B8C9D0E";
const at = "2026-10-10T09:00:00.000Z";
const u = (...cps: number[]) => String.fromCodePoint(...cps);

describe("a space's symbol", () => {
  it("has twenty listed icons, in the canvas's order, each once", () => {
    expect(SPACE_ICONS).toHaveLength(20);
    expect(new Set(SPACE_ICONS).size).toBe(20);
    expect(SPACE_ICONS[0]).toBe("house");
    expect(SPACE_ICONS[19]).toBe("check");
  });

  it("accepts a listed icon and refuses any other name", () => {
    for (const name of SPACE_ICONS) expect(SpaceSymbol.safeParse({ kind: "icon", name }).success).toBe(true);
    for (const name of ["", "House", "rocket", "heart ", "emoji", "constructor"])
      expect(SpaceSymbol.safeParse({ kind: "icon", name }).success).toBe(false);
    expect(SpaceSymbol.safeParse({ kind: "icon", name: "😀" }).success).toBe(false);
  });

  it("keeps a listed name and an emoji apart", () => {
    expect(SpaceSymbol.safeParse({ kind: "emoji", value: "house" }).success).toBe(false);
    expect(SpaceSymbol.safeParse({ kind: "icon", name: "house", value: "😀" }).success).toBe(true); // extra keys are dropped
    expect(SpaceSymbol.parse({ kind: "icon", name: "house", value: "😀" })).toEqual({
      kind: "icon",
      name: "house",
    });
    expect(SpaceSymbol.safeParse("house").success).toBe(false);
    expect(SpaceSymbol.safeParse({ kind: "other", name: "house" }).success).toBe(false);
    expect(symbolToText({ kind: "icon", name: "house" })).not.toBe(
      symbolToText({ kind: "emoji", value: "🏠" }),
    );
    expect(symbolFromText(symbolToText({ kind: "icon", name: "boat" }))).toEqual({
      kind: "icon",
      name: "boat",
    });
    expect(symbolFromText(symbolToText({ kind: "emoji", value: "💪🏽" }))).toEqual({
      kind: "emoji",
      value: "💪🏽",
    });
  });

  it("reads a stored text back, and treats anything unreadable as no symbol", () => {
    for (const bad of [
      null,
      undefined,
      "",
      "house",
      "icon:rocket",
      "emoji:ab",
      "emoji:",
      "x:😀",
      "icon:house:",
    ])
      expect(symbolFromText(bad)).toBeNull();
  });

  const good: [string, string][] = [
    ["a simple emoji", "😀"],
    ["a symbol that needs its selector", "❤️"],
    ["a medium-skin-tone hand", "👍🏽"],
    ["a light-skin-tone woman", "👩🏻"],
    ["a flag", "🇨🇦"],
    ["another flag", "🇯🇵"],
    ["a keycap", "1️⃣"],
    ["a hash keycap", "#️⃣"],
    ["a family", "👨‍👩‍👧‍👦"],
    ["a joined profession", "👩🏽‍🚀"],
    ["a rainbow flag", "🏳️‍🌈"],
    ["a pirate flag", "🏴‍☠️"],
    ["the flag of England", "🏴󠁧󠁢󠁥󠁮󠁧󠁿"],
    ["a flexed arm", "💪"],
    ["a sun", "☀️"],
    ["a star", "⭐"],
    ["a couple with a heart", "👩🏽‍❤️‍👨🏻"],
  ];
  for (const [what, e] of good)
    it(`accepts ${what}`, () => {
      expect(isOneEmoji(e)).toBe(true);
      expect(SpaceSymbol.safeParse({ kind: "emoji", value: e }).success).toBe(true);
    });

  const bad: [string, string][] = [
    ["empty", ""],
    ["a space", " "],
    ["a letter", "a"],
    ["a capital letter", "A"],
    ["a digit", "7"],
    ["a hash sign", "#"],
    ["a word", "house"],
    ["two emoji", "😀😀"],
    ["two emoji with a space", "😀 😀"],
    ["an emoji and a letter", "😀a"],
    ["a letter and an emoji", "a😀"],
    ["an emoji with a trailing space", "😀 "],
    ["an emoji with a new line", "😀\n"],
    ["three flags", "🇨🇦🇨🇦🇨🇦"],
    ["one regional indicator alone", u(0x1f1e8)],
    ["three regional indicators", u(0x1f1e8, 0x1f1e6, 0x1f1e8)],
    ["a skin tone on its own", u(0x1f3fd)],
    ["two skin tones", u(0x1f44d, 0x1f3fd, 0x1f3fd)],
    ["a keycap without its digit", u(0x20e3)],
    ["a keycap on a letter", `a${u(0xfe0f, 0x20e3)}`],
    ["two keycaps", "1️⃣2️⃣"],
    ["a lone joiner", "‍"],
    ["an emoji and a lone joiner", "😀‍"],
    ["a joiner first", "‍😀"],
    ["two joiners in a row", "😀‍‍😀"],
    ["a joiner then a letter", "😀‍a"],
    ["a very long joined run", Array(40).fill("😀").join("‍")],
    ["a joined run just over the limit", Array(5).fill("👩").join("‍")],
    ["a very long run of selectors", `😀${"\uFE0F".repeat(40)}`],
    ["a zero-width space", "​"],
    ["an emoji and a zero-width space", "😀​"],
    ["a zero-width no-break space", "\uFEFF😀"],
    ["a right-to-left mark", "😀‏"],
    ["a word joiner", "😀⁠"],
    ["a soft hyphen", "\u00AD"],
    ["a control character", "\u0007"],
    ["a null", "\u0000"],
    ["a lone selector", "\uFE0F"],
    ["a lone surrogate", "\uD83D"],
    ["a tag character alone", u(0xe0067)],
    ["a tag flag with no end", u(0x1f3f4, 0xe0067, 0xe0062)],
    ["a tag flag with no tags", u(0x1f3f4, 0xe007f)],
    ["a tag run that never ends", u(0x1f3f4) + u(0xe0067).repeat(50) + u(0xe007f)],
    ["a combining mark on an emoji", "😀\u0301"],
    ["a Chinese character", "日"],
    ["an arrow without its selector", "↔"],
    ["a copyright sign without its selector", "©"],
    ["a text-only symbol", "∑"],
    ["a mathematical bold letter", u(0x1d400)],
    ["a private-use character", u(0xe000)],
    ["a noncharacter", u(0xfffe)],
    ["a very long string", "a".repeat(5000)],
  ];
  for (const [what, e] of bad)
    it(`refuses ${what}`, () => {
      expect(isOneEmoji(e)).toBe(false);
      expect(SpaceSymbol.safeParse({ kind: "emoji", value: e }).success).toBe(false);
    });

  it("refuses non-text values", () => {
    for (const v of [null, undefined, 5, {}, [], ["😀"]])
      expect(SpaceSymbol.safeParse({ kind: "emoji", value: v }).success).toBe(false);
  });

  it("gives the same automatic symbol for the same space, spread over the list", () => {
    expect(autoSymbol(id)).toEqual(autoSymbol(id));
    expect(SpaceSymbol.safeParse(autoSymbol(id)).success).toBe(true);
    expect(autoSymbol(id).kind).toBe("icon");
    const seen = new Set<string>();
    for (let i = 0; i < 400; i++) {
      const s = autoSymbol(`01JZ8Q2V9W3X4Y5Z6A7B8C${String(i).padStart(4, "0")}`);
      if (s.kind === "icon") seen.add(s.name);
    }
    expect(seen.size).toBe(20);
    // Fixed forever: changing the hash would change every space's symbol.
    expect(autoSymbol(id)).toEqual({ kind: "icon", name: "leaf" });
    expect(autoSymbol("")).toEqual({ kind: "icon", name: "heart" });
    expect(autoSymbol("a")).toEqual({ kind: "icon", name: "house" });
  });

  it("rides in space.edit and space.edited, and old payloads without it still parse", () => {
    const edit = (payload: unknown) => Command.safeParse({ id, type: "space.edit", at, payload });
    expect(edit({ symbol: { kind: "icon", name: "leaf" } }).success).toBe(true);
    expect(edit({ symbol: { kind: "emoji", value: "💪" } }).success).toBe(true);
    expect(edit({ symbol: null }).success).toBe(true);
    expect(edit({ name: "Home" }).success).toBe(true);
    expect(edit({ symbol: { kind: "emoji", value: "ab" } }).success).toBe(false);
    expect(edit({ symbol: "💪" }).success).toBe(false);
    const ev = (changes: unknown) =>
      SpaceEvent.safeParse({
        id,
        seq: 1,
        type: "space.edited",
        actorId: "maya",
        commandId: null,
        at,
        payload: { changes },
      });
    expect(ev({ symbol: { kind: "icon", name: "leaf" } }).success).toBe(true);
    expect(ev({ symbol: null }).success).toBe(true);
    expect(ev({ color: "teal" }).success).toBe(true);
    expect(ev({ symbol: { kind: "emoji", value: "x" } }).success).toBe(false);
  });

  it("accepts only code points Unicode calls emoji, and every picture emoji it lists", () => {
    const all = [...EMOJI_BASE_RANGES.picture, ...EMOJI_BASE_RANGES.textFirst];
    for (const [a, b] of all)
      for (let c = a; c <= b; c++) {
        const ch = String.fromCodePoint(c);
        expect(/\p{Extended_Pictographic}/u.test(ch), `U+${c.toString(16)}`).toBe(true);
        expect(/\p{Emoji_Modifier}|\p{Regional_Indicator}/u.test(ch), `U+${c.toString(16)}`).toBe(false);
      }
    // Nothing that shows as a picture by default is missing. Emoji from Unicode 17 (2025) are left out on
    // purpose: most phones' fonts can't draw them yet, so they would show as an empty box.
    const tooNew = new Set([0x1f6d9, 0x1fa8b, 0x1fa8c, 0x1fa8d, 0x1facc, 0x1fadd, 0x1faeb, 0x1faf9, 0x1fafa]);
    for (const [a, b] of [
      [0x203c, 0x3299],
      [0x1f000, 0x1faff],
    ] as const)
      for (let c = a; c <= b; c++) {
        const ch = String.fromCodePoint(c);
        if (
          tooNew.has(c) ||
          !/\p{Emoji_Presentation}/u.test(ch) ||
          /\p{Emoji_Modifier}|\p{Regional_Indicator}/u.test(ch)
        )
          continue;
        expect(isOneEmoji(ch), `U+${c.toString(16)}`).toBe(true);
      }
  });

  it("agrees with the Unicode list of recommended emoji sequences", () => {
    // Every single emoji the runtime knows as a basic, keycap, flag, modifier or joined sequence.
    // Built from text because the `v` flag is newer than this project's TypeScript target.
    // biome-ignore lint/complexity/useRegexLiterals: a literal with the v flag fails the typecheck
    const rgi = new RegExp("^\\p{RGI_Emoji}$", "v");
    const samples = ["😀", "👍🏽", "🇨🇦", "1️⃣", "👨‍👩‍👧‍👦", "🏳️‍🌈", "🏴󠁧󠁢󠁥󠁮󠁧󠁿", "👩🏽‍🚀", "🫠", "🧑🏻‍🤝‍🧑🏼"];
    for (const s of samples) {
      expect(rgi.test(s)).toBe(true);
      expect(isOneEmoji(s)).toBe(true);
    }
  });
});
