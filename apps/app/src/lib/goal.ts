import type { Item } from "@buildpair/protocol";

/**
 * The goal a space shows on top: of its open goals, the one due soonest, an undated one after the dated
 * ones, and the oldest first among equals. Steps (items under a goal) are never featured. The other goals
 * stay in the to-do list as rows, so nothing is hidden. Pass only items this person can see.
 */
export function pickGoal(items: readonly Item[]): Item | undefined {
  const goals = items.filter((i) => i.kind === "goal" && i.status === "open" && !i.parentId);
  goals.sort(
    (a, b) =>
      (a.dueOn ?? "9999-99-99").localeCompare(b.dueOn ?? "9999-99-99") ||
      a.createdAt.localeCompare(b.createdAt) ||
      a.id.localeCompare(b.id),
  );
  return goals[0];
}

/** Steps finished out of the steps still to be done (a step marked "won't do" no longer counts). */
export function goalProgress(goal: Item, items: Readonly<Record<string, Item>>) {
  const steps = Object.values(items).filter((i) => i.parentId === goal.id && i.status !== "wont");
  const done = steps.filter((i) => i.status === "done").length;
  const total = steps.length;
  const label = total === 0 ? "No steps yet" : `${done} of ${total} ${total === 1 ? "step" : "steps"} done`;
  return { done, total, fraction: total === 0 ? 0 : done / total, label };
}

/** Open top-level items in the to-do list: the featured goal is on top, so it isn't counted here. */
export function toDoCount(items: readonly Item[], featured: Item | undefined): number {
  return items.filter((i) => !i.parentId && i.status === "open" && i.id !== featured?.id).length;
}

/** "3 to do", and nothing while the count isn't known (it would count only your own to-dos). */
export const toDoLabel = (toDo: number | null) => (toDo === null ? "" : `${toDo} to do`);

/** "Goal, by January 15" (the year too when it isn't this year), or just "Goal". */
export function goalDate(dueOn: string | null, today: string): string {
  if (!dueOn) return "Goal";
  const date = new Date(`${dueOn}T12:00:00`);
  const sameYear = dueOn.slice(0, 4) === today.slice(0, 4);
  const text = date.toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    ...(sameYear ? {} : { year: "numeric" }),
  });
  return `Goal, by ${text}`;
}
