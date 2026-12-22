import { z } from "zod";

/**
 * The cheer stickers (card #122), in the order the tray shows them. A sticker message stores only its ID as the
 * body; the app draws the picture and the words. Adding one is a change to what clients must understand, so it
 * raises PROTOCOL_VERSION like any other fixed list.
 */
export const STICKER_IDS = [
  "proud",
  "ship-it",
  "where-you-at",
  "rest-day",
  "you-got-this",
  "lets-go",
] as const;
export const StickerId = z.enum(STICKER_IDS);
export type StickerId = z.infer<typeof StickerId>;

/** The words on each sticker, which are also what a preview or a notification says. */
export const STICKER_WORDS: Record<StickerId, string> = {
  proud: "Proud of you",
  "ship-it": "Ship it",
  "where-you-at": "Where you at?",
  "rest-day": "Rest day",
  "you-got-this": "You got this",
  "lets-go": "Let's go",
};

export function isStickerId(value: string): value is StickerId {
  return (STICKER_IDS as readonly string[]).includes(value);
}

/** The words for a sticker's ID, or an empty string for one this version doesn't know. */
export function stickerWords(id: string): string {
  return isStickerId(id) ? STICKER_WORDS[id] : "";
}
