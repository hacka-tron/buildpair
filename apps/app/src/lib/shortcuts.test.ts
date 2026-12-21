import { describe, expect, it } from "vitest";
import { isTyping, shortcutKey } from "./shortcuts";

describe("shortcuts", () => {
  it("treats fields as typing and everything else as fair game", () => {
    expect(isTyping({ tagName: "INPUT" } as unknown as EventTarget)).toBe(true);
    expect(isTyping({ tagName: "TEXTAREA" } as unknown as EventTarget)).toBe(true);
    expect(isTyping({ tagName: "DIV", isContentEditable: true } as unknown as EventTarget)).toBe(true);
    expect(isTyping({ tagName: "DIV", isContentEditable: false } as unknown as EventTarget)).toBe(false);
    expect(isTyping(null)).toBe(false);
  });

  const press = (key: string, more: Partial<Parameters<typeof shortcutKey>[0]> = {}) => ({
    key,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    repeat: false,
    target: null,
    ...more,
  });

  it("reads letters whatever their case, and named keys as they are", () => {
    for (const k of ["x", "u", "m"]) {
      expect(shortcutKey(press(k), false)).toBe(k);
      expect(shortcutKey(press(k.toUpperCase()), false)).toBe(k);
    }
    expect(shortcutKey(press("Escape"), false)).toBe("Escape");
    expect(shortcutKey(press("Backspace"), false)).toBe("Backspace");
  });

  it("leaves typing, the browser's own shortcuts, a held key and open sheets alone", () => {
    const field = { tagName: "TEXTAREA" } as unknown as EventTarget;
    for (const k of ["x", "u", "m"]) {
      expect(shortcutKey(press(k, { target: field }), false)).toBeNull();
      expect(shortcutKey(press(k, { metaKey: true }), false)).toBeNull();
      expect(shortcutKey(press(k, { ctrlKey: true }), false)).toBeNull();
      expect(shortcutKey(press(k, { altKey: true }), false)).toBeNull();
      expect(shortcutKey(press(k, { repeat: true }), false)).toBeNull();
      expect(shortcutKey(press(k), true)).toBeNull();
    }
    expect(shortcutKey(press("Escape"), true)).toBeNull();
    expect(shortcutKey(press("Escape", { target: field }), false)).toBe("Escape");
  });
});
