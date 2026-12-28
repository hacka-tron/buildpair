import type { SpaceState } from "@buildpair/domain";
import type { Message } from "@buildpair/protocol";
import type { ComplimentTag } from "./api";
import { speech } from "./chat";

export const PROMPT_PREFIX = "compliment:";
export const promptKey = (userId: string) => PROMPT_PREFIX + userId;
export type Prompt = { line: string; person: string; shown: number; closed: boolean };
const DAY = 86_400_000;

export function availableTags(labels: Record<ComplimentTag, string>, mine: readonly ComplimentTag[]) {
  return (Object.keys(labels) as ComplimentTag[]).filter((tag) => !mine.includes(tag));
}

export function canAsk(last: Prompt | null, line: string, now: number) {
  if (!last || now - last.shown >= 30 * DAY) return true;
  return last.line === line && !last.closed;
}

export function reachedGoal(view: SpaceState, m: Message, me: string, now: number) {
  if (view.archived || m.kind !== "completion" || m.authorId !== me || !m.itemId) return;
  const goal = view.items[m.itemId];
  if (
    goal?.kind === "goal" &&
    goal.ownerId === me &&
    goal.visibility === "space" &&
    goal.status === "done" &&
    now - Date.parse(m.createdAt) <= DAY
  )
    return goal;
}

export function supporter(view: SpaceState, me: string, blocked: ReadonlySet<string>, since: string) {
  const scores = new Map<string, { count: number; latest: number }>();
  const add = (id: string, seq: number) => {
    if (id === me || !view.members[id] || blocked.has(id)) return;
    const score = scores.get(id);
    scores.set(id, { count: (score?.count ?? 0) + 1, latest: Math.max(score?.latest ?? 0, seq) });
  };
  // Reactions have an order but no date. Use the line's date and the reaction's order.
  const start = Date.parse(since);
  for (const m of view.messages) {
    if (Date.parse(m.createdAt) < start) continue;
    if (m.authorId === me) {
      for (const ids of Object.values(view.reactions[m.id] ?? {}))
        for (const id of ids) add(id, view.reactedSeq?.[m.id]?.[id] ?? m.seq);
    } else if (speech(m)) add(m.authorId, m.seq);
  }
  return [...scores].sort(([, a], [, b]) => b.count - a.count || b.latest - a.latest)[0]?.[0];
}
