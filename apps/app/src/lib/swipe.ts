import type { Item } from "@buildpair/protocol";
import { isTicked } from "./ticks";

/** How wide each button is when a row is swiped left, and how far a right swipe must go to finish. */
export const ACTION_WIDTH = 92;
export const FINISH_AT = 96;
/** Touches that start this close to the row's left or right end are left to the system's back swipe. */
export const EDGE_GUARD = 8;
/** A move this much more up and down than sideways is a scroll, and closes the open row. */
export const SCROLL_SLOP = 10;

export type SwipeActions = { finish: boolean; reschedule: boolean };

/**
 * What a row may offer when swiped, or null when it must not swipe at all: someone else's items and rows
 * that can't be changed. Mirrors the circle and the item sheet:
 * right ticks only what the circle would tick, Reschedule is the sheet's Edit (open items only). Delete is
 * always there for your own items.
 */
export function swipeActions(p: {
  item: Item;
  userId: string;
  today: string;
  readOnly: boolean;
}): SwipeActions | null {
  if (p.readOnly || !p.userId || p.item.ownerId !== p.userId) return null;
  return {
    // Taking a tick back stays on the circle: it has no Undo notice, so a stray swipe shouldn't do it.
    finish: p.item.status === "open" && !isTicked(p.item, p.today),
    reschedule: p.item.status === "open",
  };
}

type Rect = { x: number; y: number; width: number; height: number };

/** Whether a touch at (x, y) landed outside the row that is open. */
export const touchedOutside = (rect: Rect, x: number, y: number) =>
  x < rect.x || x > rect.x + rect.width || y < rect.y || y > rect.y + rect.height;

/** Whether a finger that moved (dx, dy) is scrolling rather than swiping sideways. */
export const isScroll = (dx: number, dy: number) => Math.abs(dy) > SCROLL_SLOP && Math.abs(dy) > Math.abs(dx);

// Only one row stays open: opening another, or touching anywhere else, closes it.
let openRow: { close: () => void; rect: () => Rect | null } | null = null;

export function claimOpenRow(row: { close: () => void; rect: () => Rect | null }) {
  if (openRow && openRow !== row) openRow.close();
  openRow = row;
}
export function releaseOpenRow(row: object) {
  if (openRow === row) openRow = null;
}
export function closeOpenRow() {
  const row = openRow;
  openRow = null;
  row?.close();
}

// What the finger in contact is doing: nothing decided yet, a scroll, or a sideways swipe. The first move
// past SCROLL_SLOP decides, and it stays decided until the finger lifts.
let origin = { x: 0, y: 0 };
let intent: "scroll" | "swipe" | null = null;
let scrolling = false;
let mouse = false;
let finger = false;
const watchers = new Set<() => void>();

/** Whether rows may start a swipe right now: not while a finger scrolls, and never for a mouse. */
export const swipeAllowed = () => !scrolling && !mouse;
/** For `useSyncExternalStore`: rows re-read `swipeAllowed` when it changes. */
export function watchSwipeAllowed(watcher: () => void) {
  watchers.add(watcher);
  return () => void watchers.delete(watcher);
}
function change(apply: () => void) {
  const was = swipeAllowed();
  apply();
  if (was !== swipeAllowed()) for (const w of [...watchers]) w();
}
/**
 * Whether the finger in contact has moved. A press and hold that moved is a slow swipe or drag, not a hold.
 * react-native-web cancels a hold that moves too, but often misses it on a slow swipe (27 of 36 tries).
 */
export const fingerMoved = () => intent !== null;
/** What is pointing: a mouse never swipes a row (it has hover and a scroll wheel), touch and pen do. */
export function pointerSeen(type: string) {
  finger = type !== "mouse";
  change(() => {
    mouse = type === "mouse";
  });
}
/** Whether the last pointer was a finger or a pen. False before any pointer, as for a keyboard alone. */
export const touching = () => finger;
const settle = (next: "scroll" | "swipe" | null) => {
  intent = next;
  change(() => {
    scrolling = next === "scroll";
  });
};

/** A finger went down at (x, y): close the open row unless the touch landed on it. */
export function touchStarted(x: number, y: number) {
  origin = { x, y };
  settle(null);
  const rect = openRow?.rect();
  if (openRow && (!rect || touchedOutside(rect, x, y))) closeOpenRow();
}
/**
 * The finger moved to (x, y). A move that is mostly up and down before it has gone sideways is a scroll:
 * it closes the open row and keeps every row from starting a swipe until the finger lifts, even if the
 * drag then drifts sideways. A drag that went sideways first stays a swipe whatever it does after.
 */
export function touchMoved(x: number, y: number) {
  if (intent) return;
  const dx = x - origin.x;
  const dy = y - origin.y;
  if (isScroll(dx, dy)) {
    settle("scroll");
    closeOpenRow();
  } else if (Math.abs(dx) > SCROLL_SLOP) settle("swipe");
}
/** The finger lifted or the system took the touch away. */
export function touchEnded() {
  settle(null);
}
