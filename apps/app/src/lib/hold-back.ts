import type { SpaceState } from "@buildpair/domain";
import { namesLine } from "./format";

/**
 * A space as one person may see it before we know who they blocked: only their own lines, to-dos and
 * reactions, and nobody else's name. The space's own name and purpose stay. This is what screens draw from,
 * and what a space's own sync (which still holds everything) is never changed by.
 */
export function holdBack(view: SpaceState, userId: string): SpaceState {
  const me = view.members[userId];
  const reactions: SpaceState["reactions"] = {};
  const mine = new Set<string>();
  const messages = view.messages.filter((m) => {
    // A nudge shows the other person's own ending, so it waits too.
    const keep = m.authorId === userId && m.kind !== "nudge";
    if (keep) mine.add(m.id);
    return keep;
  });
  for (const id of mine) {
    const byEmoji = Object.fromEntries(
      Object.entries(view.reactions[id] ?? {})
        .map(([emoji, users]) => [emoji, users.filter((u) => u === userId)] as const)
        .filter(([, users]) => users.length > 0),
    );
    if (Object.keys(byEmoji).length > 0) reactions[id] = byEmoji;
  }
  return {
    ...view,
    members: me ? { [userId]: me } : {},
    former: {},
    items: Object.fromEntries(Object.entries(view.items).filter(([, i]) => i.ownerId === userId)),
    messages,
    reactions,
    endings: userId in view.endings ? { [userId]: view.endings[userId]! } : {},
    undone: {},
  };
}

/** What Spaces says about a space's open things. Not a count at all while others' to-dos are held back. */
export function openSummary(open: number, purpose: string, known: boolean): string {
  if (!known) return purpose;
  const left = open === 0 ? "Nothing open" : `${open} ${open === 1 ? "thing" : "things"} open`;
  return `${left} · ${purpose}`;
}

/** The spoken label for who is in a space. It says nothing about who is there until we know. */
export function peopleLabel(name: string, people: string, known: boolean): string {
  return known
    ? `${name}, ${people}. Open the people in this space.`
    : `${name}. Open the people in this space.`;
}

/** The members to draw as faces: you, and everyone you haven't blocked. */
export function shownMembers<T extends { userId: string }>(
  members: readonly T[],
  userId: string,
  blocked: ReadonlySet<string>,
): T[] {
  return members.filter((m) => m.userId === userId || !blocked.has(m.userId));
}

/** The others among them, to name: not you, and not anyone you blocked. */
export const shownOthers = <T extends { userId: string }>(
  members: readonly T[],
  userId: string,
  blocked: ReadonlySet<string>,
): T[] => shownMembers(members, userId, blocked).filter((m) => m.userId !== userId);

/** "1 blocked person", "3 blocked people". */
export const blockedCount = (n: number) => `${n} blocked ${n === 1 ? "person" : "people"}`;

/**
 * Who shares a space with you, in words. A blocked person is still in the space and can read what you write,
 * so it never says "Only you" while one is there: with nobody else it says how many are blocked, and with
 * others it names only them.
 */
export function peopleSummary(shown: readonly string[], blockedOthers: number): string {
  return shown.length === 0 && blockedOthers > 0 ? blockedCount(blockedOthers) : namesLine([...shown]);
}

/**
 * Who shares a space with you, counted by ID. Not known until you are yourself in the view's members (an empty
 * view, or one whose log has only come in part of the way), since only then is "who else" a real answer.
 */
export function spacePeople<T extends { userId: string }>(
  view: { members: Record<string, T> } | undefined,
  userId: string,
  blocked: ReadonlySet<string>,
): { known: false } | { known: true; others: T[]; blockedOthers: number; alone: boolean } {
  if (!view?.members[userId]) return { known: false };
  const all = Object.values(view.members).filter((m) => m.userId !== userId);
  const others = all.filter((m) => !blocked.has(m.userId));
  return { known: true, others, blockedOthers: all.length - others.length, alone: all.length === 0 };
}

/** Nobody else at all is a member, blocked or not, and you are one. The one case where a space is yours alone. */
export const aloneInSpace = (view: { members: Record<string, { userId: string }> }, userId: string) => {
  const p = spacePeople(view, userId, new Set());
  return p.known && p.alone;
};

/** The line under a to-do's title naming who added it. A blocked person's name stays out. */
export const addedByLine = (name: string, isBlocked: boolean) =>
  `Added by ${isBlocked ? "someone you blocked" : name}`;

/** Who is here now or typing, without people you blocked. */
export const notBlocked = (ids: readonly string[], blocked: ReadonlySet<string>) =>
  ids.filter((id) => !blocked.has(id));

/** The newest line in a space from you or someone you haven't blocked, which is what its activity time is. */
export function lastLine(view: Pick<SpaceState, "messages"> | undefined, blocked: ReadonlySet<string>) {
  return view?.messages.filter((m) => !blocked.has(m.authorId)).at(-1);
}

/** The phone header's second line is people, then the streak, then the status. Each separator only where both sides are there. */
export function phoneSeparators(has: { people: boolean; flame: boolean; status: boolean }) {
  return {
    comma: has.people && has.flame ? ", " : "",
    dot: (has.people || has.flame) && has.status ? " · " : "",
  };
}

/** What ⌘K says when nothing matches. Before the blocked list is known, other people's items are left out. */
export const noMatches = (known: boolean) =>
  known
    ? "Nothing matches."
    : "Nothing matches yet. Other people's items show once we know who you've blocked.";

/** The word at the end of a person's row in a space's People list. Blocked people stay listed, so they can be unblocked or removed. */
export function memberTag(m: { role: string }, here: boolean, isBlocked: boolean): string {
  if (isBlocked) return "Blocked";
  return here ? "Here now" : m.role === "owner" ? "Owner" : "Supporter";
}
