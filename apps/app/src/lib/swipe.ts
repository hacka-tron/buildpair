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
 * What a row may offer when swiped, or null when it must not swipe at all: someone else's items, rows that
 * can't be changed, and every row while several are being selected. Mirrors the circle and the item sheet:
 * right ticks only what the circle would tick, Reschedule is the sheet's Edit (open items only). Delete is
 * always there for your own items.
 */
export function swipeActions(p: {
  item: Item;
  userId: string;
  today: string;
  selecting: boolean;
  readOnly: boolean;
}): SwipeActions | null {
  if (p.selecting || p.readOnly || !p.userId || p.item.ownerId !== p.userId) return null;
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
let origin = { x: 0, y: 0 };
/** A finger went down at (x, y): close the open row unless the touch landed on it. */
export function touchStarted(x: number, y: number) {
  origin = { x, y };
  const rect = openRow?.rect();
  if (openRow && (!rect || touchedOutside(rect, x, y))) closeOpenRow();
}
/** The finger moved to (x, y): close the open row if that is a scroll. */
export function touchMoved(x: number, y: number) {
  if (isScroll(x - origin.x, y - origin.y)) closeOpenRow();
}
