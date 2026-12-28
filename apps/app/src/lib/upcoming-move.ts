import type { Item } from "@buildpair/protocol";
import type { Change } from "@buildpair/sync";

export const canMove = (item: Item, userId: string) =>
  item.ownerId === userId && item.status === "open" && item.kind !== "habit" && !!item.dueOn;

type Box = { left: number; right: number; top: number; bottom: number };

export function dropDay(
  x: number,
  y: number,
  list: Box,
  days: { date: string; box: Box }[],
  from: string | null,
) {
  const inside = (b: Box) => x >= b.left && x < b.right && y >= b.top && y < b.bottom;
  if (!inside(list)) return null;
  const day = days.find((d) => inside(d.box));
  return day && day.date !== from ? day.date : null;
}

export function moveDate(item: Item, userId: string, to: string | null) {
  if (!canMove(item, userId) || !item.dueOn || !to || to === item.dueOn) return null;
  // As in Edit, keep the repeat. The room adjusts a monthly repeat to the new day.
  const edit = (dueOn: string): Change => ({
    type: "item.edit",
    payload: { itemId: item.id, dueOn, ...(item.repeat ? { repeat: item.repeat } : {}) },
  });
  return { change: edit(to), undo: edit(item.dueOn) };
}
