import { Ending, NUDGE_ENDING_MAX, plainEnding } from "@buildpair/protocol";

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

/**
 * What the field keeps of typed or pasted text: no invisible characters (Hebrew and Arabic text often carries
 * direction marks), and only as much as fits, counted the way the room does.
 */
export function clipEnding(text: string): string {
  return [...plainEnding(text)].slice(0, NUDGE_ENDING_MAX).join("");
}

/** The ending to save for what's in the field. Text with nothing to see is no ending. */
export function endingToSave(text: string): string {
  const ending = Ending.safeParse(text);
  return ending.success ? ending.data : "";
}
