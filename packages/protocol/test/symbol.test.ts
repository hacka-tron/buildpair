import { describe, expect, it } from "vitest";
import {
  addSelectors,
  autoSymbol,
  Command,
  EMOJI_BASE_RANGES,
  EMOJI_JOINED_SEQUENCES,
  isOneEmoji,
  parseServerMessage,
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
    ["the flag of Scotland", u(0x1f3f4, 0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074, 0xe007f)],
    ["the flag of Wales", u(0x1f3f4, 0xe0067, 0xe0062, 0xe0077, 0xe006c, 0xe0073, 0xe007f)],
    ["a man technologist", "👨‍💻"],
    ["a woman running", "🏃🏽‍♀️"],
    ["a heart on fire", "❤️‍🔥"],
    ["a bear in the snow", "🐻‍❄️"],
    ["a handshake between two skin tones", "🫱🏻‍🫲🏼"],
    ["the Ukrainian flag", "🇺🇦"],
    ["the flag of the United Nations", "🇺🇳"],
    ["a waving hand with a skin tone", "👋🏿"],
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
    ["a skin tone after a house", `🏠${u(0x1f3fd)}`],
    ["a skin tone after a star", `⭐${u(0x1f3fd)}`],
    ["a skin tone after a heart", `❤${u(0x1f3fd)}`],
    ["a skin tone after a heart with its selector", `❤️${u(0x1f3fd)}`],
    ["a word hidden in a black flag", u(0x1f3f4, 0xe0068, 0xe0065, 0xe006c, 0xe006c, 0xe006f, 0xe007f)],
    ["a made-up tag flag", u(0x1f3f4, 0xe0067, 0xe0062, 0xe0075, 0xe0073, 0xe0063, 0xe0061, 0xe007f)],
    ["a tag flag cut short", u(0x1f3f4, 0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe007f)],
    ["unrelated emoji joined by hand", "😀‍🏠‍🚗‍🍕"],
    ["two unrelated emoji joined", "😀‍😀"],
    ["a house joined to a car", "🏠‍🚗"],
    ["a man and a woman joined with nothing else", "👨‍👩"],
    ["a joined run with a tone in the wrong place", `🏠${u(0x1f3fd)}‍🚗`],
    ["a joined sequence missing its selector", "❤‍🔥"],
    ["a flag of a country that does not exist", "🇫🇺"],
    ["a flag made of AA", u(0x1f1e6, 0x1f1e6)],
    ["a flag made of ZZ", u(0x1f1ff, 0x1f1ff)],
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
    // Events are read forgivingly (see the next tests), commands are not.
    expect(ev({ symbol: { kind: "emoji", value: "x" } }).success).toBe(true);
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

  // Built from text because the `v` flag is newer than this project's TypeScript target.
  // biome-ignore lint/complexity/useRegexLiterals: a literal with the v flag fails the typecheck
  const rgi = new RegExp("^\\p{RGI_Emoji}$", "v");
  // This runtime knows Unicode 18. These are real there but were added after Unicode 16, so they are
  // refused here until the lists are updated: skin tones on 👯 and 🤼, and 🧑‍🩰.
  const NEWER = { tones: new Set([0x1f46f, 0x1f93c]), pairs: new Set([`${0x1f9d1}/${0x1fa70}`]) };
  const q = (c: number) =>
    EMOJI_BASE_RANGES.textFirst.some(([a, b]) => c >= a && c <= b) ? `${u(c)}\uFE0F` : u(c);

  it("takes a skin tone only after a base that has one, as Unicode lists them", () => {
    const tones = [0x1f3fb, 0x1f3fc, 0x1f3fd, 0x1f3fe, 0x1f3ff];
    const bases = [...EMOJI_BASE_RANGES.picture, ...EMOJI_BASE_RANGES.textFirst];
    for (const [a, b] of bases)
      for (let c = a; c <= b; c++) {
        const withTone = `${u(c)}${u(0x1f3fd)}`;
        const real = rgi.test(withTone);
        // Anything accepted must be a real sequence; every real one up to Unicode 16 must be accepted.
        if (isOneEmoji(withTone)) expect(real, `U+${c.toString(16)} + tone`).toBe(true);
        if (real && !NEWER.tones.has(c))
          expect(isOneEmoji(withTone), `U+${c.toString(16)} + tone`).toBe(true);
      }
    expect(tones.every((t) => isOneEmoji(`👍${u(t)}`))).toBe(true);
  });

  it("takes every flag Unicode lists and no other pair of regional indicators", () => {
    let real = 0;
    for (let a = 0; a < 26; a++)
      for (let b = 0; b < 26; b++) {
        const flag = u(0x1f1e6 + a, 0x1f1e6 + b);
        if (rgi.test(flag)) real++;
        expect(isOneEmoji(flag), String.fromCharCode(65 + a, 65 + b)).toBe(rgi.test(flag));
      }
    expect(real).toBe(259);
  });

  it("takes exactly the joined sequences Unicode lists (pairs checked against the runtime, longer ones by sample)", {
    timeout: 60_000,
  }, () => {
    const bases: number[] = [];
    for (const [a, b] of [...EMOJI_BASE_RANGES.picture, ...EMOJI_BASE_RANGES.textFirst])
      for (let c = a; c <= b; c++) bases.push(c);
    let found = 0;
    const wrong: string[] = [];
    for (const x of bases)
      for (const y of bases) {
        const joined = `${q(x)}\u200D${q(y)}`;
        const real = rgi.test(joined) && !NEWER.pairs.has(`${x}/${y}`);
        if (real) found++;
        if (isOneEmoji(joined) !== real) wrong.push(`U+${x.toString(16)} U+${y.toString(16)}`);
      }
    expect(wrong).toEqual([]);
    expect(found).toBeGreaterThan(50);
  });

  it("reads every sequence of the table back as the runtime's own emoji", () => {
    for (const skeleton of EMOJI_JOINED_SEQUENCES) {
      // A is any tone, B is a different one.
      for (const [a, b] of [
        [0x1f3fb, 0x1f3ff],
        [0x1f3fd, 0x1f3fc],
      ]) {
        const text = skeleton.replaceAll("A", u(a as number)).replaceAll("B", u(b as number));
        expect(rgi.test(text), skeleton).toBe(true);
        expect(isOneEmoji(text), skeleton).toBe(true);
      }
    }
    // The same tone twice is not a handshake.
    expect(isOneEmoji("🫱🏻‍🫲🏻")).toBe(false);
    expect(rgi.test("🫱🏻‍🫲🏻")).toBe(false);
    expect(EMOJI_JOINED_SEQUENCES.length).toBe(453);
  });

  it("adds the selector a pasted heart or sun lacks, and nothing else", () => {
    expect(addSelectors("❤")).toBe("❤️");
    expect(addSelectors("☀")).toBe("☀️");
    expect(isOneEmoji(addSelectors("❤"))).toBe(true);
    expect(addSelectors("❤️")).toBe("❤️");
    expect(addSelectors("😀")).toBe("😀");
    expect(addSelectors("☝🏽")).toBe("☝🏽");
    expect(addSelectors("❤‍🔥")).toBe("❤️‍🔥");
    expect(addSelectors("a")).toBe("a");
    expect(isOneEmoji(addSelectors("aa"))).toBe(false);
    expect(isOneEmoji(addSelectors("😀😀"))).toBe(false);
    expect(addSelectors("")).toBe("");
  });

  it("reads an edit event with a symbol it does not know as the automatic one, and keeps the rest", () => {
    const edited = (changes: unknown) => ({
      seq: 3,
      type: "space.edited",
      actorId: "maya",
      commandId: null,
      at,
      payload: { changes },
    });
    for (const symbol of [
      { kind: "emoji", value: "🫟🫟" },
      { kind: "icon", name: "rocket" },
      { kind: "sticker", id: 9 },
      "🏠",
      7,
    ]) {
      const event = SpaceEvent.safeParse(edited({ name: "New name", symbol }));
      expect(event.success, JSON.stringify(symbol)).toBe(true);
      if (event.success && event.data.type === "space.edited")
        expect(event.data.payload.changes).toEqual({ name: "New name", symbol: null });
      const message = parseServerMessage({
        t: "events",
        after: 2,
        upTo: 3,
        events: [edited({ name: "New name", symbol })],
      });
      expect(message?.t === "events" && message.events.length).toBe(1);
    }
    // A good symbol, a missing one and an explicit null read as they are.
    const good = SpaceEvent.parse(edited({ symbol: { kind: "emoji", value: "💪" } }));
    expect(good.type === "space.edited" && good.payload.changes.symbol).toEqual({
      kind: "emoji",
      value: "💪",
    });
    const none = SpaceEvent.parse(edited({ name: "X" }));
    expect(none.type === "space.edited" && "symbol" in none.payload.changes).toBe(false);
    // The command stays strict.
    expect(
      Command.safeParse({ id, type: "space.edit", at, payload: { symbol: { kind: "emoji", value: "🫟🫟" } } })
        .success,
    ).toBe(false);
  });
});
