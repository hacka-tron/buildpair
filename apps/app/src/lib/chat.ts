import type { Item, Message } from "@buildpair/protocol";
import { localToday } from "./format";

/** Bars can overlap while the pointer moves. Keep each line, even when several share a card. */
export function raisedCell() {
  const lines = new Map<string, string>();
  return (cell: string, line: string, on: boolean) => {
    lines.delete(line);
    if (on) lines.set(line, cell);
    return [...lines.values()].at(-1) ?? null;
  };
}

/** How close together two lines from one person must be to group under one avatar. */
const RUN_GAP_MS = 5 * 60_000;

export const speech = (m: Message) => m.kind === "text" || m.kind === "sticker";

/** Whether `b` continues `a`: both plain text or stickers, from the same person, within five minutes, on one day. */
export function runs(a: Message | undefined, b: Message | undefined): boolean {
  if (!a || !b || !speech(a) || !speech(b) || a.authorId !== b.authorId) return false;
  if (Math.abs(Date.parse(b.createdAt) - Date.parse(a.createdAt)) >= RUN_GAP_MS) return false;
  return localToday(new Date(a.createdAt)) === localToday(new Date(b.createdAt));
}

/**
 * Where new messages start after time away: the position of the first line from someone else past what was
 * read, and how many there are. Your own lines and blocked people's don't count, nor do lines written after
 * `openedAt` (you were here to see those). Nothing when there is no saved position (a space never read here
 * starts as read) or nothing new.
 */
export function newMessages(
  messages: readonly Message[],
  readUpTo: number | undefined,
  userId: string,
  blocked: ReadonlySet<string>,
  openedAt: number,
): { seq: number; count: number } | null {
  if (readUpTo === undefined) return null;
  let seq = 0;
  let count = 0;
  for (const m of messages) {
    if (m.seq <= readUpTo || m.authorId === userId || blocked.has(m.authorId)) continue;
    if (Date.parse(m.createdAt) > openedAt) continue;
    if (count === 0) seq = m.seq;
    count++;
  }
  return count ? { seq, count } : null;
}

/**
 * Whether a finished line may share a card with others: to-dos and habits do, a goal never does. The line of an
 * item that was deleted or moved away stays, and nothing says any more what it was, so it stands alone.
 */
export function sharesCard(items: Readonly<Record<string, Pick<Item, "kind">>>, m: Message): boolean {
  const kind = m.itemId ? items[m.itemId]?.kind : undefined;
  return kind === "todo" || kind === "habit";
}

/** A chat row. Messages know whether they start or end a run from one person, to group them. */
export type Row =
  | { kind: "message"; message: Message; first: boolean; last: boolean }
  | { kind: "finished"; messages: [Message, Message, ...Message[]]; key: string }
  | { kind: "day"; label: string; key: string }
  | { kind: "new"; count: number; key: string };

/**
 * The chat's rows, newest first (the list is upside down): day labels, the lines of people not blocked with
 * their run edges, and the "new messages" line where `readUpTo` says new ones start.
 */
export function chatRows(
  messages: readonly Message[],
  opts: {
    blocked: ReadonlySet<string>;
    userId: string;
    readUpTo: number | undefined;
    /** When the chat was opened (milliseconds). */
    openedAt: number;
    /** Whether a finished line may share a card (see `sharesCard`). */
    sharesCard: (message: Message) => boolean;
    dayLabel: (iso: string) => string;
  },
): Row[] {
  const out: Row[] = [];
  const fresh = newMessages(messages, opts.readUpTo, opts.userId, opts.blocked, opts.openedAt);
  const shown = messages.filter((m) => !opts.blocked.has(m.authorId));
  let lastDay = "";
  shown.forEach((m, i) => {
    const day = localToday(new Date(m.createdAt));
    if (day !== lastDay) {
      out.push({ kind: "day", label: opts.dayLabel(m.createdAt), key: `day-${day}` });
      lastDay = day;
    }
    if (fresh && m.seq === fresh.seq) out.push({ kind: "new", count: fresh.count, key: "new-messages" });
    // A day or new-messages marker already sits between the two lines, so it ends the card too.
    const previous = out.at(-1);
    if (m.kind === "completion" && opts.sharesCard(m)) {
      if (previous?.kind === "finished" && previous.messages[0].authorId === m.authorId) {
        previous.messages.push(m);
        return;
      }
      if (
        previous?.kind === "message" &&
        previous.message.kind === "completion" &&
        previous.message.authorId === m.authorId &&
        opts.sharesCard(previous.message)
      ) {
        out[out.length - 1] = { kind: "finished", messages: [previous.message, m], key: previous.message.id };
        return;
      }
    }
    // The line also ends a run, so the first new line shows its sender again.
    const next = shown[i + 1];
    out.push({
      kind: "message",
      message: m,
      first: !runs(shown[i - 1], m) || m.seq === fresh?.seq,
      last: !runs(m, next) || (next !== undefined && next.seq === fresh?.seq),
    });
  });
  return out.reverse();
}
