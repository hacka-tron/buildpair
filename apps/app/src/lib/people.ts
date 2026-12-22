import type { SpaceState } from "@buildpair/domain";
import type { SpaceSymbol } from "@buildpair/protocol";
import type { SpaceSummary } from "./api";
import { previewText } from "./stickers";
import { checkIns, QUIET_DAYS } from "./supporting";
import { shownSymbol } from "./symbols";

const DAY = 86_400_000;
/** Words from the last week count as recent, the same week it takes for someone to count as quiet. */
export const NOTE_DAYS = QUIET_DAYS;
/** The column shows this many notes at most: enough to feel the room, not a feed. */
export const NOTE_MAX = 3;
/** A note is a glance, so a long message is cut to about this many characters at a word. */
export const NOTE_CLIP = 140;

export interface Note {
  /** The message's ID. */
  key: string;
  spaceId: string;
  spaceName: string;
  symbol: SpaceSymbol | null;
  authorId: string;
  authorName: string;
  body: string;
  createdAt: string;
}

export interface QuietPerson {
  spaceId: string;
  spaceName: string;
  ownerId: string;
  ownerName: string;
  quietDays: number;
}

/** Only the spaces this person is in right now: a space they left or that is gone has no view with them in it. */
const mineNow = (
  spaces: readonly SpaceSummary[],
  views: Record<string, SpaceState | undefined>,
  userId: string,
) => spaces.filter((s) => views[s.id]?.members[userId]);

/** Whole characters as a person sees them (an emoji with joiners is one), or code points where there is no Segmenter. */
export function characters(text: string, segmenter: Intl.Segmenter | null = defaultSegmenter): string[] {
  return segmenter ? Array.from(segmenter.segment(text), (x) => x.segment) : Array.from(text);
}
const defaultSegmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

/** One line of text, cut at a word with an ellipsis when it is long, and never inside a character. */
export function snippet(
  text: string,
  max = NOTE_CLIP,
  segmenter: Intl.Segmenter | null = defaultSegmenter,
): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const chars = characters(flat, segmenter);
  if (chars.length <= max) return flat;
  const cut = chars.slice(0, max);
  const atWord = cut.lastIndexOf(" ");
  const kept = atWord > max / 2 ? cut.slice(0, atWord) : cut;
  return `${kept.join("").replace(/[\s,.;:!?-]+$/, "")}…`;
}

/**
 * What your people said lately, for the "Your people" column. Words someone wrote (text and updates, not
 * finished-item lines, skips, reflections or nudges) from the last week, by people who are still in the space
 * and are not you and not blocked. One note per person per space, newest first, at most three. Words tied to
 * an item you cannot see (someone else's "only me" item) leave out. Nothing from a space you are no longer in.
 */
export function recentWords(
  spaces: readonly SpaceSummary[],
  views: Record<string, SpaceState | undefined>,
  userId: string,
  blocked: ReadonlySet<string>,
  now = Date.now(),
): Note[] {
  const notes: Note[] = [];
  for (const s of mineNow(spaces, views, userId)) {
    const view = views[s.id] as SpaceState;
    const seen = new Set<string>();
    // The whole log is scanned, newest line first. The order is the room's numbering, not the clock: a line's
    // time is the one its sender's device wrote, so a later line can carry an earlier time, and stopping at the
    // first old one could hide a recent one.
    for (let i = view.messages.length - 1; i >= 0; i--) {
      const m = view.messages[i];
      if (!m || (m.kind !== "text" && m.kind !== "update" && m.kind !== "sticker")) continue;
      if (m.authorId === userId || blocked.has(m.authorId) || seen.has(m.authorId)) continue;
      const author = view.members[m.authorId];
      if (!author) continue;
      if (now - Date.parse(m.createdAt) > NOTE_DAYS * DAY) continue;
      if (m.itemId) {
        const item = view.items[m.itemId];
        if (!item || (item.visibility === "owner" && item.ownerId !== userId)) continue;
      }
      const body = snippet(previewText(m));
      if (!body) continue;
      seen.add(m.authorId);
      notes.push({
        key: m.id,
        spaceId: s.id,
        spaceName: view.name || s.name,
        symbol: shownSymbol(s.symbol, view),
        authorId: m.authorId,
        authorName: author.name,
        body,
        createdAt: m.createdAt,
      });
    }
  }
  return notes.sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, NOTE_MAX);
}

/**
 * Who in the spaces you support has gone quiet (`checkIns` decides, and it only ever speaks to supporters),
 * without a blocked person and without a space you are no longer in. Longest quiet first.
 */
export function quietPeople(
  spaces: readonly SpaceSummary[],
  views: Record<string, SpaceState | undefined>,
  userId: string,
  blocked: ReadonlySet<string>,
  now = Date.now(),
): QuietPerson[] {
  // Supporters only, by what the space itself says about you, so an owner never hears it about themselves.
  const asSupporter = spaces.filter((s) => views[s.id]?.members[userId]?.role === "supporter");
  return checkIns(asSupporter, views, now, blocked).map(
    ({ spaceId, spaceName, ownerId, ownerName, quietDays }) => ({
      spaceId,
      spaceName: views[spaceId]?.name || spaceName,
      ownerId,
      ownerName,
      quietDays,
    }),
  );
}

/** How many people besides you, and not blocked, share any of your spaces. Zero means invite someone. */
export function othersIn(
  spaces: readonly SpaceSummary[],
  views: Record<string, SpaceState | undefined>,
  userId: string,
  blocked: ReadonlySet<string>,
): number {
  const people = new Set<string>();
  for (const s of mineNow(spaces, views, userId))
    for (const id of Object.keys((views[s.id] as SpaceState).members))
      if (id !== userId && !blocked.has(id)) people.add(id);
  return people.size;
}

/** "Ana Lopez" is "Ana" in a line of text, like the nudge suggestions do. */
export const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;

/** "9 days", for how long someone has been quiet. */
export const quietFor = (days: number) => `${days} ${days === 1 ? "day" : "days"}`;

/**
 * How wide the "Your people" column is at this window width: 340 from 1280 (the canvas at 1440 and a little
 * under), 300 from 1080, and none below that, where the page keeps its list at a readable width and the
 * people go under it (see Today). The sidebar takes 248 and the list wants about 550 at the least.
 */
export function peopleWidthFor(window: number): number {
  return window >= 1280 ? 340 : window >= 1080 ? 300 : 0;
}
