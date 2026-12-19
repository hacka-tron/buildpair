/** The line a nudge shows: "Jordan nudged Maya 👋", with the nudged person's own ending after it, if they set one. */
export function nudgeLine(who: { author: string; target: string; ending?: string }): string {
  const ending = who.ending?.trim();
  return `${who.author} nudged ${who.target} 👋${ending ? ` ${ending}` : ""}`;
}

/** Two taps this close together are a double tap. Matches the heart on a message. */
export const DOUBLE_TAP_MS = 300;
