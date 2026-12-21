import type { SpaceState } from "@buildpair/domain";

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
