import type { Item } from "@buildpair/protocol";
import type { Change } from "@buildpair/sync";

/**
 * What the selection bar does to several items at once beyond a single change each: Duplicate, Move and
 * whether Update is possible. Kept apart from the bar so it can be tested.
 */

/** A selected item and the space it lives in, so each change goes to the right room. */
export type Picked = { item: Item; spaceId: string };

/** The longest title the protocol takes. */
const TITLE_MAX = 500;
const COPY = " (copy)";

/** The title of a copy: marked as one, unless there is no room to say so. */
export const copyTitle = (title: string) =>
  title.length + COPY.length <= TITLE_MAX ? `${title}${COPY}` : title;

/** A goal carries its steps, so a step whose goal is also picked needs no change of its own. */
function carriedBy(p: Picked, picked: Picked[]): Picked | undefined {
  return p.item.parentId ? picked.find((g) => g.item.id === p.item.parentId) : undefined;
}

/** Whether Update can be posted for this selection: null when it can, otherwise why not. */
export function updateBlock(picked: Picked[]): string | null {
  const [only, ...rest] = picked;
  if (!only || rest.length) return "Pick one item to post an update";
  return only.item.visibility === "space" ? null : "Updates on private items aren't shared";
}

/** What the selection allows, the same for the bar's buttons, their keys and the right-click menu. */
export function allowed(picked: Picked[]) {
  const any = picked.length > 0;
  return {
    done: any,
    skip: picked.some((p) => p.item.kind !== "goal"),
    wont: any,
    update: !updateBlock(picked),
    move: any,
    reschedule: picked.some((p) => p.item.kind !== "habit"),
    duplicate: any,
    delete: any,
  };
}

export interface Outcome {
  /** IDs of the selected items that went through (steps their goal carried included). */
  done: string[];
  /** How many selected items didn't. */
  failed: number;
  /** Why the first thing that didn't go through didn't. */
  problem: string | null;
}

type Created = Extract<Change, { type: "item.create" }>["payload"];

/** A new item like this one, open and with no history. A reminder is the person's own and isn't copied. */
function likeness(item: Item, itemId: string, title: string, parentId: string | null): Created {
  return {
    itemId,
    kind: item.kind,
    title,
    parentId,
    visibility: item.visibility,
    dueOn: item.dueOn,
    dueTime: item.dueTime,
    timesPerWeek: item.timesPerWeek,
    notes: item.notes,
    repeat: item.repeat,
  };
}

/**
 * Add a copy of each picked item to its own space, as it is now rather than as it was when picked. A goal's
 * open steps (your own) are copied under the new goal. `copies` are the items to delete to take it all back.
 */
export function duplicate(
  picked: Picked[],
  env: {
    userId: string;
    itemsOf: (spaceId: string) => Record<string, Item> | undefined;
    /** Items waiting to be deleted, which are not there to copy. */
    hidden: ReadonlySet<string>;
    apply: (spaceId: string, change: Change) => string | null;
    newId: () => string;
  },
): Outcome & { copies: { spaceId: string; itemId: string }[] } {
  const outcome = { done: [] as string[], failed: 0, problem: null as string | null };
  const copies: { spaceId: string; itemId: string }[] = [];
  const create = (spaceId: string, payload: Created) => env.apply(spaceId, { type: "item.create", payload });
  for (const p of picked) {
    if (carriedBy(p, picked)) continue;
    const items = env.itemsOf(p.spaceId) ?? {};
    const item = items[p.item.id];
    const covered = picked.filter((s) => s === p || carriedBy(s, picked) === p).map((s) => s.item.id);
    const itemId = env.newId();
    const refused = item
      ? create(p.spaceId, likeness(item, itemId, copyTitle(item.title), item.parentId))
      : "That item no longer exists.";
    if (!item || refused) {
      outcome.failed += covered.length;
      outcome.problem ??= refused;
      continue;
    }
    outcome.done.push(...covered);
    copies.push({ spaceId: p.spaceId, itemId });
    const steps = Object.values(items).filter(
      (s) =>
        s.parentId === item.id && s.ownerId === env.userId && s.status === "open" && !env.hidden.has(s.id),
    );
    for (const step of steps) {
      const problem = create(p.spaceId, likeness(step, env.newId(), step.title, itemId));
      if (problem) outcome.problem ??= `A step couldn't be copied. ${problem}`;
    }
  }
  return { ...outcome, copies };
}

/** The picked items a move to this space would take: those not already there. */
export const movable = (picked: Picked[], toSpaceId: string) => picked.filter((p) => p.spaceId !== toSpaceId);

/**
 * Move the picked items to a space, one after another. `moveIds` keeps one ID per item and destination, so
 * trying again after a failure finishes the same move instead of starting a second one.
 */
export async function moveAll(
  picked: Picked[],
  toSpaceId: string,
  env: {
    moveIds: Record<string, string>;
    move: (fromSpaceId: string, itemId: string, toSpaceId: string, moveId: string) => Promise<unknown>;
    newId: () => string;
  },
): Promise<Outcome> {
  const outcome: Outcome = { done: [], failed: 0, problem: null };
  const targets = movable(picked, toSpaceId);
  for (const p of targets) {
    if (carriedBy(p, targets)) continue;
    const covered = targets.filter((s) => s === p || carriedBy(s, targets) === p).map((s) => s.item.id);
    const key = `${p.item.id}/${toSpaceId}`;
    env.moveIds[key] ??= env.newId();
    try {
      await env.move(p.spaceId, p.item.id, toSpaceId, env.moveIds[key]);
      outcome.done.push(...covered);
    } catch (e) {
      // Refused for good: a new try needs a new move ID. Anything else retries with the same one.
      if ((e as { status?: number }).status === 409) delete env.moveIds[key];
      outcome.failed += covered.length;
      outcome.problem ??= e instanceof Error ? e.message : "Couldn't move it. Try again.";
    }
  }
  return outcome;
}
