import { describe, expect, it } from "vitest";
import { notesChoice } from "./notes";

describe("notesChoice", () => {
  it("saves your typing when the saved notes are as they were", () => {
    expect(notesChoice("a", "a b", "a")).toBe("save");
  });
  it("has nothing to do when typing equals the saved notes, spaces aside", () => {
    expect(notesChoice("a", "  b ", "b")).toBe("same");
    expect(notesChoice("a", "a", "a")).toBe("same");
  });
  it("shows new saved notes when you typed nothing", () => {
    expect(notesChoice("a", "a", "b")).toBe("adopt");
    expect(notesChoice("a", " a ", "b")).toBe("adopt");
  });
  it("asks when both changed", () => {
    expect(notesChoice("a", "mine", "theirs")).toBe("conflict");
  });
  it("asks when you cleared the field and the saved notes changed", () => {
    expect(notesChoice("a", "", "theirs")).toBe("conflict");
  });
  it("saves a cleared field when nothing changed underneath", () => {
    expect(notesChoice("a", "", "a")).toBe("save");
  });
});
