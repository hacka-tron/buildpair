/**
 * Whether a chat line is only one to three emoji, which the chat shows large. Written as a plain
 * code point scan: Hermes (iPhone and Android) may lack `Intl.Segmenter` and Unicode property escapes
 * in regular expressions. Counts what a person sees, so a skin tone, a flag, a joined (ZWJ) family and
 * a keycap are one emoji each, and plain digits, # and * are not emoji.
 */

const ZWJ = 0x200d;
const VS16 = 0xfe0f;
const KEYCAP = 0x20e3;

const isSkinTone = (c: number) => c >= 0x1f3fb && c <= 0x1f3ff;
const isRegional = (c: number) => c >= 0x1f1e6 && c <= 0x1f1ff;
const isTag = (c: number) => c >= 0xe0020 && c <= 0xe007e;
const isSpace = (c: number) => c === 0x20 || (c >= 0x09 && c <= 0x0d) || c === 0xa0 || c === 0x3000;

/** Emoji that read as plain text unless followed by the emoji variation selector (©, ™, ↔ and so on). */
const needsSelector = (c: number) =>
  c === 0xa9 ||
  c === 0xae ||
  c === 0x203c ||
  c === 0x2049 ||
  c === 0x2122 ||
  c === 0x2139 ||
  (c >= 0x2194 && c <= 0x21aa);

/** A single emoji's first code point (not a skin tone, which only modifies one). */
const isPictograph = (c: number) =>
  needsSelector(c) ||
  (c >= 0x231a && c <= 0x23ff) ||
  c === 0x24c2 ||
  (c >= 0x25aa && c <= 0x25fe) ||
  (c >= 0x2600 && c <= 0x27bf) ||
  c === 0x2934 ||
  c === 0x2935 ||
  (c >= 0x2b05 && c <= 0x2b55) ||
  c === 0x3030 ||
  c === 0x303d ||
  c === 0x3297 ||
  c === 0x3299 ||
  (c >= 0x1f000 && c <= 0x1faff && !isRegional(c) && !isSkinTone(c));

/** Reads one emoji starting at `i`; returns where it ends, or -1 when there isn't one. */
function emojiEnd(cps: number[], i: number): number {
  const c = cps[i];
  if (c === undefined) return -1;
  // A flag: two regional indicators.
  if (isRegional(c)) return cps[i + 1] !== undefined && isRegional(cps[i + 1] as number) ? i + 2 : -1;
  // A keycap: 0-9, # or * then the keycap mark.
  if ((c >= 0x30 && c <= 0x39) || c === 0x23 || c === 0x2a) {
    let j = i + 1;
    if (cps[j] === VS16) j++;
    return cps[j] === KEYCAP ? j + 1 : -1;
  }
  if (!isPictograph(c)) return -1;
  let j = i + 1;
  // A subdivision flag (🏴 then tag letters then a cancel tag).
  if (c === 0x1f3f4 && cps[j] !== undefined && isTag(cps[j] as number)) {
    while (cps[j] !== undefined && isTag(cps[j] as number)) j++;
    return cps[j] === 0xe007f ? j + 1 : -1;
  }
  let selector = false;
  if (cps[j] === VS16) {
    selector = true;
    j++;
  }
  if (needsSelector(c) && !selector) return -1;
  if (cps[j] !== undefined && isSkinTone(cps[j] as number)) j++;
  // Joined emoji: 👨‍👩‍👧, 🏳️‍🌈, 👩🏽‍💻.
  if (cps[j] === ZWJ) {
    const next = emojiEnd(cps, j + 1);
    if (next !== -1) return next;
  }
  return j;
}

/** One to three emoji (spaces between are fine) and nothing else. */
export function isBigEmoji(text: string): boolean {
  const cps: number[] = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.codePointAt(i) as number;
    cps.push(c);
    if (c > 0xffff) i++;
  }
  let count = 0;
  let i = 0;
  while (i < cps.length) {
    if (isSpace(cps[i] as number)) {
      i++;
      continue;
    }
    const end = emojiEnd(cps, i);
    if (end === -1) return false;
    count++;
    if (count > 3) return false;
    i = end;
  }
  return count > 0;
}
