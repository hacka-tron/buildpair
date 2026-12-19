import { Item } from "@buildpair/protocol";

/** The most a notes field holds, read from the protocol's own rule so the two cannot drift apart. */
export const NOTES_MAX = Item.shape.notes.unwrap().maxLength ?? 5000;

/**
 * Notes are saved when you leave the field, so someone else's change (or your own, on another device)
 * can land while you are typing, and a save can be refused after the screen already showed it as done.
 * This decides what to do, so nobody's words are lost.
 *
 * `base` is the saved notes the field started from, `typed` what is in the field now, `saved` what the
 * item holds now (this device's own waiting changes included).
 * - "same": nothing differs, so there is nothing to save or ask.
 * - "save": the saved notes did not change underneath, so the typed ones can be saved.
 * - "adopt": nothing was typed but the saved notes changed, so show the new ones.
 * - "conflict": both changed. Keep the typing in the field and let the person choose.
 */
export type NotesChoice = "same" | "save" | "adopt" | "conflict";

export function notesChoice(base: string, typed: string, saved: string): NotesChoice {
  const [b, t, s] = [base.trim(), typed.trim(), saved.trim()];
  if (t === s) return "same";
  if (s === b) return "save";
  if (t === b) return "adopt";
  return "conflict";
}

/**
 * What the sheet remembers about the notes. `base` only moves when the server has confirmed a save (or
 * the person adopted the saved text), never on this device's guess, so a refused save cannot make the
 * typed words look like old text. `saving` is the save waiting for the server.
 */
export interface NotesState {
  base: string;
  saving: { id: string; text: string } | null;
  /** The last save was refused, so the words are still only in the field. */
  notSaved: boolean;
}

export const startNotes = (saved: string): NotesState => ({ base: saved, saving: null, notSaved: false });

export const startSave = (s: NotesState, id: string, text: string): NotesState => ({
  ...s,
  saving: { id, text: text.trim() },
  notSaved: false,
});

/**
 * Bring the state up to date with what the sync layer reports. `pending` is the IDs of changes still
 * waiting for the server, `refusedId` the ID of the change the server last refused. Pure and settled:
 * calling it again with its own result changes nothing. `typed` is what the field should now show.
 */
export function settleNotes(
  s: NotesState,
  input: { typed: string; saved: string; pending: ReadonlySet<string>; refusedId: string | null },
): { state: NotesState; typed: string; choice: NotesChoice | "wait" } {
  let { base, saving, notSaved } = s;
  let { typed } = input;
  if (saving) {
    if (input.pending.has(saving.id)) return { state: s, typed, choice: "wait" };
    // Done waiting: refused (keep the old base, the words stay unsaved) or confirmed.
    if (input.refusedId === saving.id) notSaved = true;
    else base = saving.text;
    saving = null;
  }
  const choice = notesChoice(base, typed, input.saved);
  if (choice === "adopt") typed = input.saved;
  if (choice === "adopt" || choice === "same") {
    base = input.saved;
    notSaved = false;
  }
  return { state: { base, saving, notSaved }, typed, choice };
}

/**
 * Whether leaving the sheet (or ticking, moving...) may go ahead. "save" means save the typed words
 * first and then go. "ask" means two versions wait for a choice. "unsaved" means a save is on its way
 * but more was typed since.
 */
export function leaveStep(
  choice: NotesChoice | "wait",
  typed: string,
  s: NotesState,
): "go" | "save" | "ask" | "unsaved" {
  if (choice === "conflict") return "ask";
  if (choice === "save") return "save";
  if (choice === "wait") return typed.trim() === s.saving?.text ? "go" : "unsaved";
  return "go";
}
