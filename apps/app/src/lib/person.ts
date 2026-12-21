import { useEffect } from "react";
import { drawnFor } from "./api";
import { resetBlocks } from "./blocks";
import { resetSpaces } from "./spaces";
import { flushDeletes, notify } from "./ticks";

/** The person the screens were last drawn for ("" when nobody was signed in), and how often they were swapped. */
let seen: string | undefined;
let swaps = 0;

/** The person whose effects have run, so a change is noticed once. */
let settled: string | undefined;

/**
 * Called on every draw of the root layout with the person the session names. Requests name this person, and
 * the number it returns changes only when the session goes straight from one person to another, which is when
 * the screens must start again so nothing typed for the first is sent as the second. Signing in or out, a
 * second check of the same person and a theme change leave it alone. While the session check has no answer
 * (`answered` false) nothing changes.
 */
export function usePerson(userId: string, answered: boolean): number {
  if (answered) {
    drawnFor(userId);
    if (seen && userId && seen !== userId) swaps += 1;
    seen = userId;
  }
  useEffect(() => {
    if (!answered) return;
    if (settled && settled !== userId) {
      // Whatever the earlier person had in view or in line to be sent is theirs, not the next person's.
      flushDeletes();
      resetBlocks();
      resetSpaces();
      if (userId) notify("Someone else is signed in now. What was typed before is gone.");
    }
    settled = userId;
  }, [userId, answered]);
  return swaps;
}
