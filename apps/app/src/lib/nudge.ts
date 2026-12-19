import { NUDGE_ENDING_MAX } from "@buildpair/protocol";

/**
 * The line a nudge shows: "Jordan nudged Maya 👋", with the nudged person's own ending after it, if they set one.
 * A person the viewer blocked has no ending shown, since it's their text.
 */
export function nudgeLine(who: {
  author: string;
  target: string;
  ending?: string;
  targetBlocked?: boolean;
}): string {
  const ending = who.targetBlocked ? undefined : who.ending?.trim();
  return `${who.author} nudged ${who.target} 👋${ending ? ` ${ending}` : ""}`;
}

/** Two taps this close together are a double tap. Matches the heart on a message. */
export const DOUBLE_TAP_MS = 300;

/** The most of `text` that fits an ending, counting characters the way the room does. */
export function clipEnding(text: string): string {
  return [...text].slice(0, NUDGE_ENDING_MAX).join("");
}
