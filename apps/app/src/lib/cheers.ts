import type { Message } from "@buildpair/protocol";

/** The reaction that is a high five. */
export const HIGH_FIVE = "🙌";

/**
 * Who high fived each finished item, from the chat's own finished-item lines and their reactions: people
 * you blocked leave out, each person counts once per item, in the order they cheered. Only items with a
 * cheer appear. Built from what this person can see, so a private item never shows a cheer it doesn't have.
 */
export function cheersByItem(
  messages: readonly Message[],
  reactions: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>>,
  blocked: ReadonlySet<string>,
): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const m of messages) {
    if (m.kind !== "completion" || !m.itemId) continue;
    const who = reactions[m.id]?.[HIGH_FIVE];
    if (!who) continue;
    const list = out.get(m.itemId) ?? [];
    for (const u of who) if (!blocked.has(u) && !list.includes(u)) list.push(u);
    if (list.length) out.set(m.itemId, list);
  }
  return out;
}
