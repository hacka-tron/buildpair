import type { Item, SpaceEvent, UnsequencedEvent, UserId } from "@buildpair/protocol";
import type { SpaceState } from "./state";

type Reject = { ok: false; reason: string };

/**
 * Moving an item to another space, first half: what leaves this one. Only the person who added a
 * top-level item can move it, and a goal takes their own steps along. Runs in the room the item leaves.
 */
export function decideMoveOut(
  state: SpaceState,
  itemId: string,
  actorId: UserId,
  base: { commandId: string; at: string },
): { ok: true; items: Item[]; event: UnsequencedEvent } | Reject {
  if (!state.members[actorId]) return { ok: false, reason: "You're not a member of this space." };
  if (state.archived) return { ok: false, reason: "This space is archived, so nothing can move out of it." };
  const item = state.items[itemId];
  if (!item) return { ok: false, reason: "That item no longer exists." };
  if (item.ownerId !== actorId)
    return { ok: false, reason: "Only the person who added this item can move it." };
  if (item.parentId) return { ok: false, reason: "Steps move with their goal. Move the goal instead." };
  const items = [
    item,
    ...Object.values(state.items).filter((i) => i.parentId === item.id && i.ownerId === actorId),
  ];
  return {
    ok: true,
    items,
    event: {
      ...base,
      actorId,
      type: "item.moved",
      payload: { itemIds: items.map((i) => i.id), visibility: item.visibility },
    },
  };
}

/** Second half: the items arrive in the space they were moved to, owned by the same person. */
export function decideArrive(
  state: SpaceState,
  items: Item[],
  actorId: UserId,
  base: { commandId: string; at: string },
): { ok: true; events: UnsequencedEvent[] } | Reject {
  if (!state.members[actorId]) return { ok: false, reason: "You're not a member of the space you picked." };
  if (state.archived)
    return { ok: false, reason: "The space you picked is archived, so nothing can move into it." };
  if (items.length === 0 || items.some((i) => i.ownerId !== actorId))
    return { ok: false, reason: "Only the person who added this item can move it." };
  if (items.some((i) => state.items[i.id]))
    return { ok: false, reason: "This item is already in that space." };
  return { ok: true, events: [{ ...base, actorId, type: "item.arrived", payload: { items } }] };
}

/**
 * Whether an event in the log is about these items and should leave with them. Chat lines about shared
 * items stay (they're part of the space's conversation); lines about private ones go.
 */
export function leavesWith(event: SpaceEvent, ids: ReadonlySet<string>, keepLines: boolean): boolean {
  switch (event.type) {
    case "item.created":
      return ids.has(event.payload.item.id);
    case "item.edited":
    case "item.completed":
    case "item.skipped":
    case "item.unskipped":
    case "item.wont":
    case "item.reopened":
      return ids.has(event.payload.itemId);
    case "item.visibility":
      return event.payload.itemIds.some((id) => ids.has(id));
    case "item.arrived":
      return event.payload.items.some((i) => ids.has(i.id));
    case "message.posted":
      return !keepLines && Boolean(event.payload.message.itemId && ids.has(event.payload.message.itemId));
    default:
      return false;
  }
}

/**
 * What to change in a space's log when items leave it (moved or deleted): events to delete outright, and
 * events to rewrite because they also name items that stay (a goal's visibility change listing its steps,
 * or an arrival of a goal with its steps). Chat lines about the items stay when `keepLines`, except a line
 * a reopen had already taken back, which goes with that reopen. Reactions on lines that go, go too.
 */
export function forgetPlan(
  log: readonly SpaceEvent[],
  ids: ReadonlySet<string>,
  keepLines: boolean,
): { drop: number[]; rewrite: SpaceEvent[] } {
  const gone = new Set<string>();
  for (const e of log) {
    if (
      (e.type === "item.reopened" || e.type === "item.unskipped") &&
      ids.has(e.payload.itemId) &&
      e.payload.messageId
    )
      gone.add(e.payload.messageId);
    if (
      !keepLines &&
      e.type === "message.posted" &&
      e.payload.message.itemId &&
      ids.has(e.payload.message.itemId)
    )
      gone.add(e.payload.message.id);
  }
  // An item's latest visibility change stays, as IDs only, when it was "went private", so a device that was
  // offline still removes the item.
  const latest = new Map<string, SpaceEvent>();
  for (const e of log)
    if (e.type === "item.visibility") for (const id of e.payload.itemIds) if (ids.has(id)) latest.set(id, e);
  const drop: number[] = [];
  const rewrite: SpaceEvent[] = [];
  for (const e of log) {
    if (e.type === "item.visibility" && e.payload.itemIds.some((id) => ids.has(id))) {
      const private_ = e.payload.visibility === "owner";
      const itemIds = e.payload.itemIds.filter((id) => !ids.has(id) || (private_ && latest.get(id) === e));
      if (itemIds.length === 0) drop.push(e.seq);
      else if (private_)
        rewrite.push({
          ...e,
          payload: { itemIds, visibility: "owner", items: [], messages: [], reactions: {} },
        });
      else {
        const messages = e.payload.messages.filter(
          (m) => !gone.has(m.id) && !(m.itemId && ids.has(m.itemId) && !keepLines),
        );
        const kept = new Set(messages.map((m) => m.id));
        rewrite.push({
          ...e,
          payload: {
            ...e.payload,
            itemIds,
            items: e.payload.items.filter((i) => !ids.has(i.id)),
            messages,
            reactions: Object.fromEntries(Object.entries(e.payload.reactions).filter(([id]) => kept.has(id))),
          },
        });
      }
    } else if (e.type === "item.arrived" && e.payload.items.some((i) => ids.has(i.id))) {
      const items = e.payload.items.filter((i) => !ids.has(i.id));
      if (items.length === 0) drop.push(e.seq);
      else rewrite.push({ ...e, payload: { items } });
    } else if (e.type === "message.posted" && gone.has(e.payload.message.id)) drop.push(e.seq);
    else if (e.type === "reaction.toggled" && gone.has(e.payload.messageId)) drop.push(e.seq);
    else if (e.type !== "message.posted" && leavesWith(e, ids, true)) drop.push(e.seq);
  }
  return { drop, rewrite };
}

/**
 * The chat lines (and reactions on them) that leave with a private item, in log order. A move that is
 * refused hands them back so nothing is lost. Lines a reopen had already taken back are not among them.
 */
export function privateLines(log: readonly SpaceEvent[], ids: ReadonlySet<string>): SpaceEvent[] {
  const kept = new Set(forgetPlan(log, ids, true).drop);
  const all = new Set(forgetPlan(log, ids, false).drop);
  return log.filter(
    (e) =>
      all.has(e.seq) && !kept.has(e.seq) && (e.type === "message.posted" || e.type === "reaction.toggled"),
  );
}

/**
 * Saved chat lines and reactions with everything of one person taken out, for when they delete their
 * account while the lines wait: what they did, what they wrote, nudges to them, and reactions on their lines.
 */
export function withoutPersonLines(events: readonly SpaceEvent[], userId: string): SpaceEvent[] {
  const theirs = new Set<string>();
  for (const e of events)
    if (e.type === "message.posted" && (e.actorId === userId || e.payload.message.authorId === userId))
      theirs.add(e.payload.message.id);
  return events.filter((e) => {
    if (e.actorId === userId) return false;
    if (e.type === "message.posted")
      return !theirs.has(e.payload.message.id) && e.payload.message.targetId !== userId;
    if (e.type === "reaction.toggled") return e.payload.userId !== userId && !theirs.has(e.payload.messageId);
    return true;
  });
}
