import { useEffect, useRef } from "react";

/** Whether a key press is someone typing (a field has focus), not a shortcut. */
export function isTyping(target: EventTarget | null): boolean {
  const el = target as HTMLElement | null;
  if (!el || typeof el.tagName !== "string") return false;
  const tag = el.tagName.toLowerCase();
  return tag === "input" || tag === "textarea" || tag === "select" || el.isContentEditable === true;
}

type Press = Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey" | "repeat" | "target">;

/**
 * The shortcut a key press asks for, or null when it isn't one: typing in a field, ⌘, Ctrl or Alt held,
 * a key held down, or a sheet in the way (`covered`).
 */
export function shortcutKey(e: Press, covered: boolean): string | null {
  if (covered || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return null;
  if (e.key !== "Escape" && isTyping(e.target)) return null;
  return e.key.length === 1 ? e.key.toLowerCase() : e.key;
}

/**
 * Single-key shortcuts on the web (keys like "q" or "Escape"). Ignored while typing in a field, with ⌘, Ctrl
 * or Alt held, or while a sheet is open, so they never get in the way of writing or the browser's own
 * shortcuts. `overModal` is for keys that belong to what is open (the right-click menu).
 */
export function useShortcuts(
  keys: Record<string, (() => void) | undefined>,
  enabled = true,
  overModal = false,
) {
  const latest = useRef(keys);
  latest.current = keys;
  useEffect(() => {
    if (!enabled || typeof document === "undefined") return;
    const onKey = (e: KeyboardEvent) => {
      // Every sheet is a modal dialog, including ones this screen knows nothing about.
      const key = shortcutKey(e, !overModal && document.querySelector('[aria-modal="true"]') !== null);
      const run = key === null ? undefined : latest.current[key];
      if (!run) return;
      e.preventDefault();
      run();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [enabled, overModal]);
}
