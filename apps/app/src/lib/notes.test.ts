import { describe, expect, it } from "vitest";
import {
  leaveStep,
  NOTES_MAX,
  type NotesState,
  notesChoice,
  settleNotes,
  startNotes,
  startSave,
} from "./notes";

const none = new Set<string>();
const settle = (s: NotesState, typed: string, saved: string, pending = none) =>
  settleNotes(s, { typed, saved, pending });

describe("notesChoice", () => {
  it("saves your typing when the saved notes are as they were", () => {
    expect(notesChoice("a", "a b", "a")).toBe("save");
  });
  it("has nothing to do when typing equals the saved notes, spaces aside", () => {
    expect(notesChoice("a", "  b ", "b")).toBe("same");
    expect(notesChoice("a", "a", "a")).toBe("same");
    expect(notesChoice("a", "b", " b ")).toBe("same");
  });
  it("shows new saved notes when you typed nothing", () => {
    expect(notesChoice("a", "a", "b")).toBe("adopt");
    expect(notesChoice("a", " a ", "b")).toBe("adopt");
    expect(notesChoice(" a ", "a", "b")).toBe("adopt");
  });
  it("asks when both changed", () => {
    expect(notesChoice("a", "mine", "theirs")).toBe("conflict");
    expect(notesChoice("a", "", "theirs")).toBe("conflict");
  });
  it("saves a cleared field when nothing changed underneath", () => {
    expect(notesChoice("a", "", "a")).toBe("save");
  });
});

describe("the notes follow a save from start to finish", () => {
  it("a refused save keeps the words and says they are not saved", () => {
    let s = startNotes("old");
    // Typed, left the field: the screen shows the save at once, the server has not answered.
    s = startSave(s, "c1", "new words");
    let r = settle(s, "new words", "new words", new Set(["c1"]));
    expect(r.choice).toBe("wait");
    expect(r.state.base).toBe("old");
    // The server refuses: the view rolls back to the old text.
    r = settle(r.state, "new words", "old");
    expect(r.typed).toBe("new words");
    expect(r.choice).toBe("save");
    expect(r.state).toEqual({ base: "old", saving: null, notSaved: true });
    // Settled: asking again changes nothing, and leaving would first save again.
    expect(settle(r.state, r.typed, "old").state).toEqual(r.state);
    expect(leaveStep(r.choice)).toBe("save");
  });

  it("a confirmed save followed by a change elsewhere simply appears", () => {
    const s = startSave(startNotes("old"), "c1", "new words");
    let r = settle(s, "new words", "new words", new Set(["c1"]));
    r = settle(r.state, "new words", "new words");
    expect(r.state).toEqual({ base: "new words", saving: null, notSaved: false });
    // Someone else changes it later.
    r = settle(r.state, "new words", "theirs");
    expect(r.choice).toBe("adopt");
    expect(r.typed).toBe("theirs");
    expect(r.state.base).toBe("theirs");
  });

  it("asks when the saved notes say something else once the save is done", () => {
    // Taken and then changed elsewhere, or refused: they look alike here, so no words are dropped.
    const r = settle(startSave(startNotes("old"), "c1", "new words"), "new words", "theirs");
    expect(r.choice).toBe("conflict");
    expect(r.typed).toBe("new words");
  });

  it("never takes a save for done because nobody said it was refused", () => {
    // Two refusals in one step, or a dismissed message: only the rolled back text gives it away.
    const r = settle(startSave(startNotes("old"), "c1", "new words"), "new words", "old");
    expect(r.typed).toBe("new words");
    expect(r.state.notSaved).toBe(true);
  });

  it("more typing while a save waits can be saved and never blocks leaving", () => {
    let s = startSave(startNotes("old"), "c1", "new");
    let r = settle(s, "new", "new", new Set(["c1"]));
    expect(leaveStep(r.choice)).toBe("go");
    r = settle(s, "new and more", "new", new Set(["c1"]));
    expect(leaveStep(r.choice)).toBe("save");
    // Both wait in line, and the last one settles it.
    s = startSave(r.state, "c2", "new and more");
    r = settle(s, "new and more", "new and more", new Set(["c1", "c2"]));
    expect(r.choice).toBe("wait");
    r = settle(r.state, "new and more", "new and more");
    expect(r.state).toEqual({ base: "new and more", saving: null, notSaved: false });
  });

  it("two versions wait for a choice and block leaving", () => {
    const r = settle(startNotes("old"), "mine", "theirs");
    expect(r.choice).toBe("conflict");
    expect(r.typed).toBe("mine");
    expect(leaveStep(r.choice)).toBe("ask");
  });
});

it("reads the notes limit from the protocol", () => {
  expect(NOTES_MAX).toBe(5000);
});
