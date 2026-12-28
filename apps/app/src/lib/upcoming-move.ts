import type { Item } from "@buildpair/protocol";
import type { Change } from "@buildpair/sync";

export const canMove = (item: Item, userId: string) =>
  item.ownerId === userId && item.status === "open" && item.kind !== "habit" && !!item.dueOn;

type Box = { left: number; right: number; top: number; bottom: number };

/**
 * The day under the pointer, or null. `over` is the day this said last. That day is drawn taller, which pushes
 * the ones below it down, and they jump back up when it lets go. So going down past it always means the next
 * day, or a slow drag would skip every other one. The gap under a day belongs to that day for the same reason.
 */
export function dayUnder(
  x: number,
  y: number,
  list: Box,
  days: { date: string; box: Box }[],
  over: string | null,
): string | null {
  if (x < list.left || x >= list.right || y < list.top || y >= list.bottom) return null;
  const end = (i: number) => days[i + 1]?.box.top ?? days[i]!.box.bottom;
  const last = days.findIndex((d) => d.date === over);
  const i = last >= 0 && y >= end(last) ? last + 1 : days.findIndex((d, i) => y >= d.box.top && y < end(i));
  const day = days[i];
  return day && x >= day.box.left && x < day.box.right ? day.date : null;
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
