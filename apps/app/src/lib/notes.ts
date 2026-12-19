/**
 * Notes are saved when you leave the field, so someone else's change (or your own, on another device)
 * can land while you are typing. This decides what to do, so nobody's words are lost.
 *
 * `base` is the saved notes the field started from, `typed` what is in the field now, `saved` what the
 * item holds now.
 * - "same": nothing differs, so there is nothing to save or ask.
 * - "save": the saved notes did not change underneath, so the typed ones can be saved.
 * - "adopt": nothing was typed but the saved notes changed, so show the new ones.
 * - "conflict": both changed. Keep the typing in the field and let the person choose.
 */
export type NotesChoice = "same" | "save" | "adopt" | "conflict";

export function notesChoice(base: string, typed: string, saved: string): NotesChoice {
  const mine = typed.trim();
  if (mine === saved) return "same";
  if (saved === base) return "save";
  if (mine === base) return "adopt";
  return "conflict";
}
