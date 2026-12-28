import { z } from "zod";
import { LocalDate, TimeOfDay, Timestamp, Ulid, UserId } from "./ids";
import { Ending, ItemKind, Reflection, Repeat, SpaceColor, Visibility } from "./model";
import { StickerId } from "./stickers";
import { SpaceSymbol } from "./symbol";

const cmd = <T extends string, P extends z.ZodType>(type: T, payload: P) =>
  z.object({ id: Ulid, type: z.literal(type), at: Timestamp, payload });

export const CreateItem = cmd(
  "item.create",
  z.object({
    itemId: Ulid,
    kind: ItemKind,
    title: z.string().trim().min(1).max(500),
    parentId: Ulid.nullable().default(null),
    visibility: Visibility.default("space"),
    dueOn: LocalDate.nullable().default(null),
    timesPerWeek: z.number().int().min(1).max(7).nullable().default(null),
    dueTime: TimeOfDay.nullable().default(null),
    notes: z.string().trim().max(5000).default(""),
    repeat: Repeat.nullable().default(null),
  }),
);

/** Change an item's details. Only the fields present change; null clears a date or time. */
export const EditItem = cmd(
  "item.edit",
  z.object({
    itemId: Ulid,
    title: z.string().trim().min(1).max(500).optional(),
    dueOn: LocalDate.nullable().optional(),
    dueTime: TimeOfDay.nullable().optional(),
    timesPerWeek: z.number().int().min(1).max(7).optional(),
    notes: z.string().trim().max(5000).optional(),
    repeat: Repeat.nullable().optional(),
  }),
);

/** Change a space's name, purpose, color or symbol (null: back to the automatic one). Owners only. */
export const EditSpace = cmd(
  "space.edit",
  z.object({
    name: z.string().trim().min(1).max(60).optional(),
    purpose: z.string().trim().min(1).max(280).optional(),
    color: SpaceColor.nullable().optional(),
    symbol: SpaceSymbol.nullable().optional(),
  }),
);

/**
 * Close a space for everyone (nothing in it changes, nothing is lost), or bring it back. Owners only.
 */
export const ArchiveSpace = cmd("space.archive", z.object({ archived: z.boolean() }));

/**
 * Make an item "only visible to me", or share it with the space again. Goals take their steps with
 * them; steps follow their goal and can't be changed alone.
 */
export const SetItemVisibility = cmd("item.visibility", z.object({ itemId: Ulid, visibility: Visibility }));

export const CompleteItem = cmd("item.complete", z.object({ itemId: Ulid, on: LocalDate }));
/**
 * Take back a tick (or "won't do"): a to-do or goal opens again, a habit loses that day's tick. The chat
 * line it posted goes too.
 */
export const ReopenItem = cmd("item.reopen", z.object({ itemId: Ulid, on: LocalDate }));
/** Delete an item for good. A goal takes its steps with it. */
export const DeleteItem = cmd("item.delete", z.object({ itemId: Ulid }));
export const SkipItem = cmd(
  "item.skip",
  z.object({ itemId: Ulid, on: LocalDate, reason: z.string().trim().max(500).nullable().default(null) }),
);
/** Take back your own skip of that day. Works while the item is as the skip left it. */
export const UnskipItem = cmd(
  "item.unskip",
  z.object({ itemId: Ulid, on: LocalDate, zone: z.string().min(1).max(64).optional() }),
);
export const WontDoItem = cmd(
  "item.wont",
  z.object({ itemId: Ulid, reason: z.string().trim().max(500).nullable().default(null) }),
);
/** "Update" on an item: a note about it that lands in the chat. */
export const PostUpdate = cmd(
  "item.update",
  z.object({ itemId: Ulid, body: z.string().trim().min(1).max(4000) }),
);
export const SendMessage = cmd(
  "message.send",
  z.object({ messageId: Ulid, body: z.string().trim().min(1).max(4000) }),
);
/** A cheer sticker: a chat line that carries one of the fixed sticker IDs instead of words. */
export const SendSticker = cmd("sticker.send", z.object({ messageId: Ulid, sticker: StickerId }));
/** A weekly look back, posted to the space's chat. */
export const PostReflection = cmd("reflection.post", Reflection.extend({ messageId: Ulid }));
export const ToggleReaction = cmd(
  "reaction.toggle",
  z.object({ messageId: Ulid, emoji: z.string().min(1).max(16) }),
);

/** Nudge another member: a small line in the chat, "Jordan nudged Maya 👋". */
export const SendNudge = cmd("nudge.send", z.object({ messageId: Ulid, targetId: UserId }));
/** Take your own nudge back. Only works for a few seconds, and takes the line away for everyone. */
export const UndoNudge = cmd("nudge.undo", z.object({ messageId: Ulid }));
/** Your own ending for nudges in this space. An empty one clears it. */
export const SetNudgeEnding = cmd("nudge.ending", z.object({ text: Ending }));

export const Command = z.discriminatedUnion("type", [
  CreateItem,
  EditItem,
  SetItemVisibility,
  EditSpace,
  ArchiveSpace,
  CompleteItem,
  ReopenItem,
  DeleteItem,
  SkipItem,
  UnskipItem,
  WontDoItem,
  PostUpdate,
  SendMessage,
  SendSticker,
  PostReflection,
  ToggleReaction,
  SendNudge,
  UndoNudge,
  SetNudgeEnding,
]);
export type Command = z.infer<typeof Command>;
export type CommandInput = z.input<typeof Command>;
export type CommandType = Command["type"];
