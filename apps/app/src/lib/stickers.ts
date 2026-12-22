import { isStickerId, type Message, STICKER_IDS, type StickerId, stickerWords } from "@buildpair/protocol";

/** The picture on each cheer sticker. The emoji is the only color, as everywhere in the app. */
export const STICKER_PICTURE: Record<StickerId, string> = {
  proud: "🏅",
  "ship-it": "🚀",
  "where-you-at": "👀",
  "rest-day": "😴",
  "you-got-this": "💪",
  "lets-go": "🔥",
};

/** The stickers in tray order, each with its picture and words. */
export const STICKERS = STICKER_IDS.map((id) => ({
  id,
  picture: STICKER_PICTURE[id],
  words: stickerWords(id),
}));

/** The sticker a line carries, or null when it isn't one (or its ID is one this version doesn't know). */
export function stickerOf(
  m: Pick<Message, "kind" | "body">,
): { id: StickerId; picture: string; words: string } | null {
  if (m.kind !== "sticker" || !isStickerId(m.body)) return null;
  return { id: m.body, picture: STICKER_PICTURE[m.body], words: stickerWords(m.body) };
}

/** What a line says in a preview or a notification: a sticker's words, never its ID. Other lines say their body. */
export function previewText(m: Pick<Message, "kind" | "body">): string {
  return m.kind === "sticker" ? stickerWords(m.body) || "A sticker" : m.body;
}
