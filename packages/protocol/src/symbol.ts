import { z } from "zod";

export { EMOJI_JOINED_SEQUENCES } from "./emoji-data";

import { FLAG_REGIONS, JOINED_KEYS, MODIFIER_BASES, TAG_FLAGS } from "./emoji-data";

/**
 * The twenty icons a space can wear, in the order the "Make it yours" sheet shows them. The names are stored
 * in the log, so a name never changes meaning and is never reused. The drawings live in the app.
 */
export const SPACE_ICONS = [
  "house",
  "heart",
  "boat",
  "dumbbell",
  "flag",
  "pen",
  "code",
  "bulb",
  "book",
  "briefcase",
  "plane",
  "music",
  "camera",
  "leaf",
  "cup",
  "star",
  "receipt",
  "lock",
  "people",
  "check",
] as const;
export const SpaceIcon = z.enum(SPACE_ICONS);
export type SpaceIcon = z.infer<typeof SpaceIcon>;

// --- Is this text exactly one emoji? ---
// Written with code point ranges rather than Unicode property escapes, so it behaves the same on the
// server, in browsers and in Hermes (the engine on phones). Each range is checked against the Unicode data
// in the tests.

const ZWJ = 0x200d;
const VS16 = 0xfe0f;
const KEYCAP = 0x20e3;
const isModifier = (c: number) => c >= 0x1f3fb && c <= 0x1f3ff;
const isRegional = (c: number) => c >= 0x1f1e6 && c <= 0x1f1ff;
const isTag = (c: number) => c >= 0xe0020 && c <= 0xe007e;
const TAG_END = 0xe007f;

type Range = readonly [number, number];
const inRanges = (c: number, ranges: readonly Range[]) => ranges.some(([a, b]) => c >= a && c <= b);

/** Shown as a picture on their own. */
const PICTURE: readonly Range[] = [
  [0x231a, 0x231b],
  [0x23e9, 0x23ec],
  [0x23f0, 0x23f0],
  [0x23f3, 0x23f3],
  [0x25fd, 0x25fe],
  [0x2614, 0x2615],
  [0x2648, 0x2653],
  [0x267f, 0x267f],
  [0x2693, 0x2693],
  [0x26a1, 0x26a1],
  [0x26aa, 0x26ab],
  [0x26bd, 0x26be],
  [0x26c4, 0x26c5],
  [0x26ce, 0x26ce],
  [0x26d4, 0x26d4],
  [0x26ea, 0x26ea],
  [0x26f2, 0x26f3],
  [0x26f5, 0x26f5],
  [0x26fa, 0x26fa],
  [0x26fd, 0x26fd],
  [0x2705, 0x2705],
  [0x270a, 0x270b],
  [0x2728, 0x2728],
  [0x274c, 0x274c],
  [0x274e, 0x274e],
  [0x2753, 0x2755],
  [0x2757, 0x2757],
  [0x2795, 0x2797],
  [0x27b0, 0x27b0],
  [0x27bf, 0x27bf],
  [0x2b1b, 0x2b1c],
  [0x2b50, 0x2b50],
  [0x2b55, 0x2b55],
];

/** Drawn as text unless the variation selector (FE0F) or a skin tone follows. */
const TEXT_FIRST: readonly Range[] = [
  [0xa9, 0xa9],
  [0xae, 0xae],
  [0x203c, 0x203c],
  [0x2049, 0x2049],
  [0x2122, 0x2122],
  [0x2139, 0x2139],
  [0x2194, 0x2199],
  [0x21a9, 0x21aa],
  [0x2328, 0x2328],
  [0x23cf, 0x23cf],
  [0x23ed, 0x23ef],
  [0x23f1, 0x23f2],
  [0x23f8, 0x23fa],
  [0x24c2, 0x24c2],
  [0x25aa, 0x25ab],
  [0x25b6, 0x25b6],
  [0x25c0, 0x25c0],
  [0x25fb, 0x25fc],
  [0x2600, 0x2604],
  [0x260e, 0x260e],
  [0x2611, 0x2611],
  [0x2618, 0x2618],
  [0x261d, 0x261d],
  [0x2620, 0x2620],
  [0x2622, 0x2623],
  [0x2626, 0x2626],
  [0x262a, 0x262a],
  [0x262e, 0x262f],
  [0x2638, 0x263a],
  [0x2640, 0x2640],
  [0x2642, 0x2642],
  [0x265f, 0x2660],
  [0x2663, 0x2663],
  [0x2665, 0x2666],
  [0x2668, 0x2668],
  [0x267b, 0x267b],
  [0x267e, 0x267e],
  [0x2692, 0x2692],
  [0x2694, 0x2697],
  [0x2699, 0x2699],
  [0x269b, 0x269c],
  [0x26a0, 0x26a0],
  [0x26a7, 0x26a7],
  [0x26b0, 0x26b1],
  [0x26c8, 0x26c8],
  [0x26cf, 0x26cf],
  [0x26d1, 0x26d1],
  [0x26d3, 0x26d3],
  [0x26e9, 0x26e9],
  [0x26f0, 0x26f1],
  [0x26f4, 0x26f4],
  [0x26f7, 0x26f9],
  [0x2702, 0x2702],
  [0x2708, 0x2709],
  [0x270c, 0x270d],
  [0x270f, 0x270f],
  [0x2712, 0x2712],
  [0x2714, 0x2714],
  [0x2716, 0x2716],
  [0x271d, 0x271d],
  [0x2721, 0x2721],
  [0x2733, 0x2734],
  [0x2744, 0x2744],
  [0x2747, 0x2747],
  [0x2763, 0x2764],
  [0x27a1, 0x27a1],
  [0x2934, 0x2935],
  [0x2b05, 0x2b07],
  [0x3030, 0x3030],
  [0x303d, 0x303d],
  [0x3297, 0x3297],
  [0x3299, 0x3299],
  // Above the first plane's text range, the blocks that are almost all pictures.
  [0x1f170, 0x1f171],
  [0x1f17e, 0x1f17f],
  [0x1f202, 0x1f202],
  [0x1f237, 0x1f237],
  [0x1f321, 0x1f321],
  [0x1f324, 0x1f32c],
  [0x1f336, 0x1f336],
  [0x1f37d, 0x1f37d],
  [0x1f396, 0x1f397],
  [0x1f399, 0x1f39b],
  [0x1f39e, 0x1f39f],
  [0x1f3cb, 0x1f3ce],
  [0x1f3d4, 0x1f3df],
  [0x1f3f3, 0x1f3f3],
  [0x1f3f5, 0x1f3f5],
  [0x1f3f7, 0x1f3f7],
  [0x1f43f, 0x1f43f],
  [0x1f441, 0x1f441],
  [0x1f4fd, 0x1f4fd],
  [0x1f549, 0x1f54a],
  [0x1f56f, 0x1f570],
  [0x1f573, 0x1f579],
  [0x1f587, 0x1f587],
  [0x1f58a, 0x1f58d],
  [0x1f590, 0x1f590],
  [0x1f5a5, 0x1f5a5],
  [0x1f5a8, 0x1f5a8],
  [0x1f5b1, 0x1f5b2],
  [0x1f5bc, 0x1f5bc],
  [0x1f5c2, 0x1f5c4],
  [0x1f5d1, 0x1f5d3],
  [0x1f5dc, 0x1f5de],
  [0x1f5e1, 0x1f5e1],
  [0x1f5e3, 0x1f5e3],
  [0x1f5e8, 0x1f5e8],
  [0x1f5ef, 0x1f5ef],
  [0x1f5f3, 0x1f5f3],
  [0x1f5fa, 0x1f5fa],
  [0x1f6cb, 0x1f6cb],
  [0x1f6cd, 0x1f6cf],
  [0x1f6e0, 0x1f6e5],
  [0x1f6e9, 0x1f6e9],
  [0x1f6f0, 0x1f6f0],
  [0x1f6f3, 0x1f6f3],
];

/*
 * Changing any list of emoji or icons, here or in emoji-data.ts, raises PROTOCOL_VERSION (MIN_PROTOCOL_VERSION can
 * stay). A device or room that read a symbol it didn't know saved "automatic", and only a new version makes it
 * read the log again. Never take one away: people may have picked it.
 */
/** Blocks where nearly everything is a picture (checked against the Unicode data in the tests). */
const PICTURE_BLOCKS: readonly Range[] = [
  [0x1f004, 0x1f004],
  [0x1f0cf, 0x1f0cf],
  [0x1f18e, 0x1f18e],
  [0x1f191, 0x1f19a],
  [0x1f201, 0x1f201],
  [0x1f21a, 0x1f21a],
  [0x1f22f, 0x1f22f],
  [0x1f232, 0x1f236],
  [0x1f238, 0x1f23a],
  [0x1f250, 0x1f251],
  [0x1f300, 0x1f320],
  [0x1f32d, 0x1f335],
  [0x1f337, 0x1f37c],
  [0x1f37e, 0x1f393],
  [0x1f3a0, 0x1f3ca],
  [0x1f3cf, 0x1f3d3],
  [0x1f3e0, 0x1f3f0],
  [0x1f3f4, 0x1f3f4],
  [0x1f3f8, 0x1f3fa],
  [0x1f400, 0x1f43e],
  [0x1f440, 0x1f440],
  [0x1f442, 0x1f4fc],
  [0x1f4ff, 0x1f53d],
  [0x1f54b, 0x1f54e],
  [0x1f550, 0x1f567],
  [0x1f57a, 0x1f57a],
  [0x1f595, 0x1f596],
  [0x1f5a4, 0x1f5a4],
  [0x1f5fb, 0x1f64f],
  [0x1f680, 0x1f6c5],
  [0x1f6cc, 0x1f6cc],
  [0x1f6d0, 0x1f6d2],
  [0x1f6d5, 0x1f6d7],
  [0x1f6dc, 0x1f6df],
  [0x1f6eb, 0x1f6ec],
  [0x1f6f4, 0x1f6fc],
  [0x1f7e0, 0x1f7eb],
  [0x1f7f0, 0x1f7f0],
  [0x1f90c, 0x1f93a],
  [0x1f93c, 0x1f945],
  [0x1f947, 0x1f9ff],
  [0x1fa70, 0x1fa7c],
  [0x1fa80, 0x1fa89],
  [0x1fa8f, 0x1fac6],
  [0x1face, 0x1fadc],
  [0x1fadf, 0x1fae9],
  [0x1faf0, 0x1faf8],
];

/** The code point ranges this check accepts as a base, so the tests can compare them with Unicode. */
export const EMOJI_BASE_RANGES = { picture: [...PICTURE, ...PICTURE_BLOCKS], textFirst: TEXT_FIRST } as const;

const upper = (c: number) => c.toString(16).toUpperCase();

/** The code points as the table writes them: tones become A (the first one) and B (a different one). */
function toneKey(cps: number[]): string {
  const seen: number[] = [];
  return cps
    .map((c) => {
      if (!isModifier(c)) return upper(c);
      if (!seen.includes(c)) seen.push(c);
      return seen.length > 2 ? "?" : "AB"[seen.indexOf(c)];
    })
    .join(" ");
}

/** One picture: a base with the selector it needs, or (where Unicode lists one) a skin tone. Index after it, or -1. */
function element(cps: number[], at: number): number {
  const base = cps[at];
  if (base === undefined) return -1;
  const picture = inRanges(base, PICTURE) || inRanges(base, PICTURE_BLOCKS);
  if (!picture && !inRanges(base, TEXT_FIRST)) return -1;
  const next = cps[at + 1];
  if (next === VS16) return at + 2;
  if (next !== undefined && isModifier(next)) return inRanges(base, MODIFIER_BASES) ? at + 2 : -1;
  return picture ? at + 1 : -1;
}

/** No real emoji is longer than this many UTF-16 units, so anything longer is refused before it is read. */
const MAX_UNITS = 32;

/**
 * True for exactly one emoji and nothing else, as Unicode (version 16) lists them: one picture (with the
 * selector it needs, or a skin tone where it takes one), a recommended joined sequence, a flag of a real
 * region, a keycap, or one of the three flags of England, Scotland and Wales. Letters, digits, spaces,
 * invisible characters, two emoji, unrelated emoji joined by hand and long runs are all refused. Emoji
 * added after Unicode 16 are refused until the lists are updated.
 */
export function isOneEmoji(text: unknown): boolean {
  if (typeof text !== "string" || text.length === 0 || text.length > MAX_UNITS) return false;
  const cps = Array.from(text, (ch) => ch.codePointAt(0) as number);
  const n = cps.length;
  const first = cps[0] as number;
  // A flag: two regional indicators that make a real region.
  if (isRegional(first))
    return (
      n === 2 &&
      isRegional(cps[1] as number) &&
      FLAG_REGIONS.has(String.fromCharCode(first - 0x1f1e6 + 65, (cps[1] as number) - 0x1f1e6 + 65))
    );
  // A keycap: 0-9, # or *, the selector (optional), then the keycap mark.
  if ((first >= 0x30 && first <= 0x39) || first === 0x23 || first === 0x2a) {
    if (n === 2) return cps[1] === KEYCAP;
    return n === 3 && cps[1] === VS16 && cps[2] === KEYCAP;
  }
  // A flag of a region: the black flag, tag letters, the end tag. Only the three that exist.
  if (first === 0x1f3f4 && n > 2 && isTag(cps[1] as number)) {
    if (cps[n - 1] !== TAG_END) return false;
    const letters = cps.slice(1, n - 1);
    return letters.every(isTag) && TAG_FLAGS.has(String.fromCharCode(...letters.map((c) => c - 0xe0000)));
  }
  // Joined pictures: only a sequence on Unicode's list (skin tones aside).
  if (cps.includes(ZWJ)) return JOINED_KEYS.has(toneKey(cps));
  return element(cps, 0) === n;
}

/**
 * Adds the variation selector (U+FE0F) that a pasted text-style symbol such as a heart or a sun lacks, so it
 * draws as the emoji. Everything else is left as it was, and the result still has to pass `isOneEmoji`.
 */
export function addSelectors(text: string): string {
  const out: number[] = [];
  const cps = Array.from(text, (ch) => ch.codePointAt(0) as number);
  cps.forEach((c, i) => {
    out.push(c);
    const next = cps[i + 1];
    if (inRanges(c, TEXT_FIRST) && next !== VS16 && !(next !== undefined && isModifier(next))) out.push(VS16);
  });
  return String.fromCodePoint(...out);
}

/** Either one of the listed icons or one emoji. A name and an emoji can't be mixed up: `kind` says which. */
export const SpaceSymbol = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("icon"), name: SpaceIcon }),
  z.object({ kind: z.literal("emoji"), value: z.string().refine(isOneEmoji, "Pick a single emoji.") }),
]);
export type SpaceSymbol = z.infer<typeof SpaceSymbol>;

/**
 * A symbol as one line of text, for the spaces list and Discover in the database: `icon:house` or
 * `emoji:💪`. The prefix says which it is.
 */
export function symbolToText(symbol: SpaceSymbol): string {
  return symbol.kind === "icon" ? `icon:${symbol.name}` : `emoji:${symbol.value}`;
}

/** Reads `symbolToText` back. Anything missing, unknown or not valid is no symbol (null). */
export function symbolFromText(text: string | null | undefined): SpaceSymbol | null {
  if (typeof text !== "string") return null;
  const cut = text.indexOf(":");
  if (cut < 0) return null;
  const kind = text.slice(0, cut);
  const rest = text.slice(cut + 1);
  const parsed = SpaceSymbol.safeParse(kind === "icon" ? { kind, name: rest } : { kind, value: rest });
  return parsed.success ? parsed.data : null;
}

/**
 * The symbol a space wears until its owner picks one: one of the twenty icons, chosen from its ID alone
 * (FNV-1a), so every member and every screen shows the same one and it never changes. Don't change this.
 */
export function autoSymbol(spaceId: string): SpaceSymbol {
  let h = 0x811c9dc5;
  for (let i = 0; i < spaceId.length; i++) h = Math.imul(h ^ spaceId.charCodeAt(i), 0x01000193) >>> 0;
  return { kind: "icon", name: SPACE_ICONS[h % SPACE_ICONS.length] as SpaceIcon };
}
