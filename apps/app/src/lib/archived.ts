import type { SpaceState } from "@buildpair/domain";
import type { Item } from "@buildpair/protocol";

/** What an archived space changes on screen. The rules themselves are `decide`'s. */

/** The space's own copy knows best, this device's unsent change included. The list stands in until it loads. */
export const isArchived = (
  view: Pick<SpaceState, "seq" | "archived">,
  summary: { archived?: boolean } | undefined,
): boolean => (view.seq > 0 ? view.archived : Boolean(summary?.archived));

/** The spaces under "Archived" on the Spaces tab, the ones you own and the ones you support, by name. */
export const archivedSpaces = <T extends { name: string; archived?: boolean }>(all: readonly T[]): T[] =>
  all.filter((s) => s.archived).sort((a, b) => a.name.localeCompare(b.name));

/**
 * Why there is no space to show: you never made or joined one ("none"), or every one is archived. Null when
 * there is one, or the list hasn't loaded.
 */
export function noSpaces(all: readonly { archived?: boolean }[] | null): "none" | "archived" | null {
  if (!all?.every((s) => s.archived)) return null;
  return all.length === 0 ? "none" : "archived";
}

/** Nobody can be let into an archived space, so an older count from the list is not shown. */
export const waitingToJoin = (isOwner: boolean, archived: boolean, requests: number | undefined): number =>
  isOwner && !archived ? (requests ?? 0) : 0;

/** Whether the item's details offer to change it: edit, notes, steps, tick, skip, won't do, update, move. */
export const canChange = (item: Item, userId: string, archived: boolean): boolean =>
  !archived && item.ownerId === userId && item.status === "open";

/**
 * Who the details offer to show the item to next, or null for no offer. Making your own item private still
 * works in an archived space; sharing it doesn't.
 */
export function visibilityOffer(item: Item, userId: string, archived: boolean): "owner" | "space" | null {
  if (item.ownerId !== userId || item.parentId) return null;
  if (item.visibility === "space") return "owner";
  return archived ? null : "space";
}
