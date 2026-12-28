import { useEffect, useState } from "react";
import { drawnFor } from "./api";
import { resetBlocks } from "./blocks";
import { resetInvitations } from "./invitations";
import { resetNotices } from "./notices";
import { resetReminders } from "./reminders";
import { resetSpaces } from "./spaces";
import { flushDeletes, notify } from "./ticks";

/**
 * Called on every draw of the root layout with the person the session names. Requests name this person. False
 * while the session has gone straight from one person to another and the first one's things are still being put
 * away: the layout then draws no screens, so nothing typed for the first is sent as the second, and the new
 * screens load the second person's things only after the first one's are gone. Signing in or out, a second
 * check of the same person and a theme change keep the screens. While the session check has no answer
 * (`answered` false) nothing changes.
 */
export function usePerson(userId: string, answered: boolean): boolean {
  /** The person whose things are in memory ("" when nobody was signed in). */
  const [settled, setSettled] = useState("");
  if (answered) drawnFor(userId);
  useEffect(() => {
    if (!answered || settled === userId) return;
    if (settled) {
      // Before the earlier person's syncs stop, so a delete waiting for its Undo is kept as theirs.
      flushDeletes();
      resetBlocks();
      resetReminders();
      resetSpaces();
      resetInvitations();
      resetNotices();
      if (userId) notify("Someone else is signed in now. What was typed before is gone.");
    }
    setSettled(userId);
  }, [userId, answered, settled]);
  return !(answered && settled && userId && settled !== userId);
}
