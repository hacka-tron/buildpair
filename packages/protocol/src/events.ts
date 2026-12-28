import { z } from "zod";
import { LocalDate, TimeOfDay, Timestamp, Ulid, UserId } from "./ids";
import { Item, Member, Message, Repeat, SpaceColor, StoredEnding, Visibility } from "./model";
import { SpaceSymbol } from "./symbol";

const ev = <T extends string, P extends z.ZodType>(type: T, payload: P) =>
  z.object({
    seq: z.number().int().positive(),
    type: z.literal(type),
    actorId: UserId,
    /** The command that produced this event, so its sender can match it to a pending change. */
    commandId: Ulid.nullable(),
    at: Timestamp,
    payload,
  });

export const SpaceCreated = ev("space.created", z.object({ name: z.string(), purpose: z.string() }));
export const SpaceEdited = ev(
  "space.edited",
  z.object({
    changes: z.object({
      name: z.string().min(1).max(60).optional(),
      purpose: z.string().min(1).max(280).optional(),
      color: SpaceColor.nullable().optional(),
      // Read forgivingly: a symbol this version doesn't know (a newer emoji, say) reads as automatic, so the
      // event, and a new name in it, still count. Commands stay strict.
      symbol: SpaceSymbol.nullable().optional().catch(null),
    }),
  }),
);
/** The owner closed the space to changes (`archived`), or brought it back. */
export const SpaceArchived = ev("space.archived", z.object({ archived: z.boolean() }));
export const MemberJoined = ev("member.joined", z.object({ member: Member }));
/**
 * Someone deleted their account. They leave the space, and their items, messages and reactions go with
 * them. The room also removes their earlier events from its log, so nothing of theirs is sent again.
 */
export const MemberErased = ev("member.erased", z.object({ userId: UserId }));
/**
 * Someone left the space, or its owner removed them. Their messages stay in the chat and their items stay
 * as they were (private ones still hidden), but they can't see or change anything here any more.
 */
export const MemberRemoved = ev("member.removed", z.object({ userId: UserId }));
export const ItemCreated = ev("item.created", z.object({ item: Item }));
export const ItemEdited = ev(
  "item.edited",
  z.object({
    itemId: Ulid,
    changes: z.object({
      title: z.string().min(1).max(500).optional(),
      dueOn: LocalDate.nullable().optional(),
      dueTime: TimeOfDay.nullable().optional(),
      timesPerWeek: z.number().int().min(1).max(7).optional(),
      notes: z.string().max(5000).optional(),
      repeat: Repeat.nullable().optional(),
    }),
  }),
);
/**
 * An item (and a goal's steps) became private or shared. Going private names the items only, so it
 * can go to everyone and their devices drop them. Going shared carries the items as they are now,
 * with the chat lines and reactions about them, because the other members never received them.
 */
export const ItemVisibilitySet = ev(
  "item.visibility",
  z.object({
    itemIds: z.array(Ulid).min(1),
    visibility: Visibility,
    items: z.array(Item),
    messages: z.array(Message),
    reactions: z.record(z.string(), z.record(z.string(), z.array(UserId))),
  }),
);
/**
 * Items left this space for another one (a goal with its steps). Their earlier events are deleted from
 * this space's log; chat lines about shared items stay. Says only IDs, so the other space stays unnamed.
 */
export const ItemMoved = ev(
  "item.moved",
  z.object({ itemIds: z.array(Ulid).min(1), visibility: Visibility }),
);
/** Items moved here from another space, as they were there (done days, skips, visibility). */
export const ItemArrived = ev("item.arrived", z.object({ items: z.array(Item).min(1) }));
export const ItemCompleted = ev("item.completed", z.object({ itemId: Ulid, on: LocalDate }));
export const ItemSkipped = ev("item.skipped", z.object({ itemId: Ulid, on: LocalDate }));
/**
 * A skip taken back within its few seconds: the item gets `dueOn` again (the date it had before the skip, which
 * the room worked out from its own record, never from a device) and loses that skipped day, and the chat line
 * the skip posted (`messageId`, if it is still there) goes.
 */
export const ItemUnskipped = ev(
  "item.unskipped",
  z.object({ itemId: Ulid, on: LocalDate, dueOn: LocalDate.nullable(), messageId: Ulid.nullable() }),
);
export const ItemWontDo = ev("item.wont", z.object({ itemId: Ulid }));
/**
 * A tick or "won't do" taken back. `messageId` is the chat line it posted, which goes with it. For a repeating
 * to-do, `dueOn` is the date it had before that tick, worked out by the room from its own record, never from a
 * device. `null` means the room had no date to give back (the item keeps its date). Missing means an event from
 * before this field, and a device then uses its own record.
 */
export const ItemReopened = ev(
  "item.reopened",
  z.object({
    itemId: Ulid,
    on: LocalDate,
    messageId: Ulid.nullable(),
    dueOn: LocalDate.nullable().optional(),
  }),
);
/**
 * Items deleted (a goal with its steps). Like a move, their earlier events are deleted from the log and
 * chat lines about shared items stay.
 */
export const ItemDeleted = ev(
  "item.deleted",
  z.object({ itemIds: z.array(Ulid).min(1), visibility: Visibility }),
);
export const MessagePosted = ev("message.posted", z.object({ message: Message }));
export const ReactionToggled = ev(
  "reaction.toggled",
  z.object({ messageId: Ulid, emoji: z.string(), userId: UserId, on: z.boolean() }),
);

/** A nudge taken back within its few seconds. The line (posted as a message) goes. */
export const NudgeUndone = ev("nudge.undone", z.object({ messageId: Ulid }));
/** What the actor wants shown after nudges to them in this space. Empty means none. */
export const NudgeEndingSet = ev("nudge.ending", z.object({ text: StoredEnding }));

export const SpaceEvent = z.discriminatedUnion("type", [
  SpaceCreated,
  SpaceEdited,
  SpaceArchived,
  MemberJoined,
  MemberErased,
  MemberRemoved,
  ItemCreated,
  ItemEdited,
  ItemVisibilitySet,
  ItemMoved,
  ItemArrived,
  ItemCompleted,
  ItemSkipped,
  ItemUnskipped,
  ItemWontDo,
  ItemReopened,
  ItemDeleted,
  MessagePosted,
  ReactionToggled,
  NudgeUndone,
  NudgeEndingSet,
]);
export type SpaceEvent = z.infer<typeof SpaceEvent>;
export type SpaceEventType = SpaceEvent["type"];
/** An event before the server has numbered it. */
export type UnsequencedEvent = SpaceEvent extends infer E
  ? E extends SpaceEvent
    ? Omit<E, "seq">
    : never
  : never;

export { Timestamp };
