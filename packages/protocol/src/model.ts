import { z } from "zod";
import { LocalDate, TimeOfDay, Timestamp, Ulid, UserId } from "./ids";

export const ItemKind = z.enum(["todo", "habit", "goal"]);
export type ItemKind = z.infer<typeof ItemKind>;

/** "space": everyone in the space sees it. "owner": only the person who created it. */
export const Visibility = z.enum(["space", "owner"]);
export type Visibility = z.infer<typeof Visibility>;

/** A space's color, by name; the app picks the exact shade. */
export const SpaceColor = z.enum(["blue", "green", "red", "purple", "amber", "teal", "pink", "slate"]);
export type SpaceColor = z.infer<typeof SpaceColor>;

/**
 * How a to-do repeats: on some weekdays (0 is Sunday), on the same day each month, or every N days.
 * Ticking it moves it to the next date. (Habits count times a week instead.)
 */
export const Repeat = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("week"), days: z.array(z.number().int().min(0).max(6)).min(1).max(7) }),
  /** `day` is the day of the month it falls on (a short month uses its last day). */
  z.object({ kind: z.literal("month"), day: z.number().int().min(1).max(31).optional() }),
  z.object({ kind: z.literal("days"), every: z.number().int().min(1).max(365) }),
]);
export type Repeat = z.infer<typeof Repeat>;

export const ItemStatus = z.enum(["open", "done", "wont"]);
export type ItemStatus = z.infer<typeof ItemStatus>;

export const Item = z.object({
  id: Ulid,
  kind: ItemKind,
  title: z.string().min(1).max(500),
  ownerId: UserId,
  parentId: Ulid.nullable(),
  visibility: Visibility,
  status: ItemStatus,
  /** To-dos and goals: the day it's due (goals: the deadline). */
  dueOn: LocalDate.nullable(),
  /** An optional time on the due day, HH:MM. Items saved before this existed read as null. */
  dueTime: TimeOfDay.nullable().default(null),
  /** Habits: target check-offs per week. */
  timesPerWeek: z.number().int().min(1).max(7).nullable(),
  /** Days checked off (local dates). Habits collect many; to-dos and goals record the day they were finished. */
  doneOn: z.array(LocalDate),
  /** Days skipped (local dates). Items saved before this existed read as empty. */
  skippedOn: z.array(LocalDate).default([]),
  /** A few lines about it (a number, a link, what done means). Items saved before this existed read as "". */
  notes: z.string().max(5000).default(""),
  /** To-dos only: how it repeats. Items saved before this existed read as null. */
  repeat: Repeat.nullable().default(null),
  createdAt: Timestamp,
});
export type Item = z.infer<typeof Item>;

/**
 * "reflection": a weekly look back; its body is JSON with `wins`, `blockers` and `next` (see Reflection).
 * "nudge": the author nudged `targetId`; it has no text, because the ending shown is the nudged person's
 * own, read when the line is drawn.
 * "sticker": a cheer sticker; its body is one of STICKER_IDS (the app draws the picture and the words).
 */
export const MessageKind = z.enum(["text", "update", "completion", "skip", "reflection", "nudge", "sticker"]);
export type MessageKind = z.infer<typeof MessageKind>;

export const Reflection = z.object({
  wins: z.string().trim().max(1000),
  blockers: z.string().trim().max(1000),
  next: z.string().trim().max(1000),
});
export type Reflection = z.infer<typeof Reflection>;

export const Message = z.object({
  id: Ulid,
  /** Position in the space's log; assigned by the server. */
  seq: z.number().int().nonnegative(),
  authorId: UserId,
  kind: MessageKind,
  body: z.string().max(4000),
  itemId: Ulid.nullable(),
  /** Nudges only: who was nudged. Every other line, and lines saved before nudges existed, has none. */
  targetId: UserId.optional(),
  createdAt: Timestamp,
});
export type Message = z.infer<typeof Message>;

export const Role = z.enum(["owner", "supporter"]);
export type Role = z.infer<typeof Role>;

export const Member = z.object({ userId: UserId, role: Role, name: z.string().max(80) });
export type Member = z.infer<typeof Member>;

/** The longest ending a person can set for nudges ("and owes them a coffee"), counted in code points (see endingLength). */
export const NUDGE_ENDING_MAX = 40;

/** Code points, not UTF-16 units, so an emoji counts once. The app's counter and the server's cap both use this. */
export const endingLength = (text: string) => [...text].length;

/** Control characters (line breaks, tabs, U+0085), line and paragraph separators, and direction marks and overrides. */
const HIDDEN_FORMATTING = /[\p{Cc}\u2028\u2029\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
/** A character someone can see: not a space, a control or format character (joiners, zero-width), or a blank filler. */
const SEEN = /[^\p{White_Space}\p{Cc}\p{Cf}\u2800\u3164\uFFA0\u115F\u1160\u180E]/u;

/** The same text without the characters an ending can't have. A line break or tab becomes a space. */
export const plainEnding = (text: string) =>
  text.replace(/[\t\r\n\u0085\u2028\u2029]+/g, " ").replace(new RegExp(HIDDEN_FORMATTING, "gu"), "");

const endingRules = <T extends z.ZodType<string>>(text: T) =>
  text
    .refine(
      (t) => endingLength(t) <= NUDGE_ENDING_MAX,
      `An ending is at most ${NUDGE_ENDING_MAX} characters.`,
    )
    .refine((t) => !HIDDEN_FORMATTING.test(t), "An ending is one plain line.")
    // Empty clears it. Anything else needs something to see.
    .refine((t) => t === "" || SEEN.test(t), "An ending needs some visible text.");

/** An ending as typed: trimmed, and empty means none. */
export const Ending = endingRules(z.string().trim());
/** An ending as stored in an event. */
export const StoredEnding = endingRules(z.string());
