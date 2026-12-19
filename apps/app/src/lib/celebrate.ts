/**
 * Which words in a chat line make emoji fall (see docs/design/chat-study.md, "Celebrations"). Plain
 * string scanning, no lookbehind or Unicode property escapes in regular expressions, which Hermes
 * (iPhone and Android) may lack. Whole words only: "shipped" in "worshipped" does not count.
 */

/** Phrases as lowercase words, and the emoji each brings. The first match wins. */
const PHRASES: [string[], string][] = [
  [["happy", "birthday"], "🎂"],
  [["congrats"], "🎉"],
  [["congratulations"], "🎉"],
  [["shipped"], "🚀"],
  [["launched"], "🚀"],
  [["let's", "go"], "🔥"],
];

const isWordChar = (ch: string) =>
  (ch >= "a" && ch <= "z") ||
  (ch >= "0" && ch <= "9") ||
  (ch > "\x7f" && ch.toLowerCase() !== ch.toUpperCase());
const isApostrophe = (ch: string) => ch === "'" || ch === "\u2019";

/** Lowercase words; an apostrophe inside a word stays in it, as a straight one. */
function words(text: string): string[] {
  const out: string[] = [];
  let cur = "";
  const lower = text.toLowerCase();
  for (let i = 0; i < lower.length; i++) {
    const ch = lower.charAt(i);
    if (isWordChar(ch) || (cur && isApostrophe(ch) && isWordChar(lower.charAt(i + 1)))) {
      cur += isApostrophe(ch) ? "'" : ch;
    } else if (cur) {
      out.push(cur);
      cur = "";
    }
  }
  if (cur) out.push(cur);
  return out;
}

/** The emoji to rain for a line someone wrote, or null when it has no celebration words. */
export function effectFor(text: string): string | null {
  const w = words(text);
  for (const [phrase, emoji] of PHRASES) {
    for (let i = 0; i + phrase.length <= w.length; i++) {
      if (phrase.every((p, k) => w[i + k] === p)) return emoji;
    }
  }
  return text.includes("🎉") ? "🎉" : null;
}
