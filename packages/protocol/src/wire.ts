import { z } from "zod";
import { Command } from "./commands";
import { SpaceEvent } from "./events";
import { LocalDate, SpaceId, TimeOfDay, Timestamp, Ulid, UserId } from "./ids";

/** Bump when a change would break older clients. */
export const PROTOCOL_VERSION = 16;
/**
 * The oldest version the server still talks to; older clients are told to update. Clients before 3
 * drop a whole batch when one event is new to them, so they can't stay connected safely.
 */
export const MIN_PROTOCOL_VERSION = 16;

export const ClientMessage = z.discriminatedUnion("t", [
  z.object({ t: z.literal("hello"), v: z.number().int(), afterSeq: z.number().int().nonnegative() }),
  z.object({ t: z.literal("cmd"), cmd: Command }),
  z.object({ t: z.literal("typing") }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

export const ServerMessage = z.discriminatedUnion("t", [
  /**
   * Events in (after, upTo]. Some numbers in that range may be missing on purpose: events about
   * other people's private items are never sent. Move the cursor to `upTo`; if `after` is beyond
   * your cursor, you missed something and should pull.
   */
  z.object({
    t: z.literal("events"),
    after: z.number().int().nonnegative(),
    upTo: z.number().int().nonnegative(),
    events: z.array(SpaceEvent),
    /** Set by the catch-up over HTTP when the room has more after `upTo`. Left out by the socket and older apps: nothing more is coming. */
    more: z.boolean().optional(),
  }),
  z.object({ t: z.literal("ack"), id: Ulid, seq: z.number().int().nonnegative() }),
  z.object({ t: z.literal("reject"), id: Ulid, reason: z.string() }),
  /** Too many changes in a short time: keep this one and send it again a little later. */
  z.object({ t: z.literal("busy"), id: Ulid, reason: z.string() }),
  z.object({ t: z.literal("presence"), online: z.array(UserId) }),
  z.object({ t: z.literal("typing"), userId: UserId }),
  z.object({ t: z.literal("error"), reason: z.string() }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

/** spaceId -> the last chat position someone has read there, on any of their devices. */
export const ReadPositions = z.record(z.string().min(1).max(64), z.number().int().nonnegative());
export type ReadPositions = z.infer<typeof ReadPositions>;

/**
 * How far someone has looked at Activity, on any of their devices: per space, the last event number they had
 * seen there, and (`requests`) the time, as the server wrote it, of the newest join request they had seen.
 */
export const SeenRequests = z.number().int().nonnegative();

/**
 * When to remind someone, relative to the item's own date, so it follows the item. For an item with a day and no
 * time, "1d" is 9:00 the day before and the others are 9:00 that day.
 */
export const ReminderChoice = z.enum(["at", "5m", "30m", "1h", "1d"]);
export type ReminderChoice = z.infer<typeof ReminderChoice>;

/** itemId -> the reminder on it, null for none. A person's own only: it never leaves their UserHub. */
export const Reminders = z.record(Ulid, ReminderChoice.nullable());
export type Reminders = z.infer<typeof Reminders>;

/** One choice made on a device: for an item in a space, and when it was made (it may be sent much later). */
export const ReminderSet = z.object({
  spaceId: SpaceId,
  remind: ReminderChoice.nullable(),
  at: Timestamp,
});
export type ReminderSet = z.infer<typeof ReminderSet>;
/** Choices one message may carry. */
export const MAX_REMINDERS_PER_MESSAGE = 100;

/**
 * Messages on a person's inbox socket (their UserHub): small notices that a space has news, and how far
 * they've read (all of it after they say hello, then whatever another device reads), and when the people
 * waiting to join one of their spaces change, and their own reminders. Older apps skip a message they don't know.
 */
export const InboxMessage = z.discriminatedUnion("t", [
  z.object({ t: z.literal("poke"), spaceId: z.string(), seq: z.number().int().nonnegative() }),
  /** The owner's waiting list for this space changed, or your invitation to it did: look again. */
  z.object({ t: z.literal("requests"), spaceId: z.string() }),
  /** `all` marks the answer to a hello: every saved position. */
  z.object({ t: z.literal("reads"), reads: ReadPositions, all: z.boolean().optional() }),
  /** How far they have looked at Activity: what moved (which also tells a device its own arrived), or all (the answer to a hello). Left out by an older server. */
  z.object({
    t: z.literal("seen"),
    spaces: ReadPositions,
    requests: SeenRequests.optional(),
    all: z.boolean().optional(),
  }),
  /**
   * Reminders as the hub now holds them: the ones that changed (which also tells a device its choice arrived), or
   * every one (`all`, the answer to a hello). `full` names the ones it has no room for. `overruled` names, by item,
   * a choice the hub did not take because a newer one stood: the value is that choice's own `at`, so a device drops
   * exactly that one and keeps any it made since. Left out by an older server.
   */
  z.object({
    t: z.literal("reminders"),
    reminders: Reminders,
    all: z.boolean().optional(),
    full: z.array(Ulid).optional(),
    overruled: z.record(Ulid, Timestamp).optional(),
  }),
  /**
   * A reminder is due now. No title: the device has its own copy of the item. `dueOn` and `dueTime` are what the item
   * had in its room when this was sent, so a device whose copy is behind still knows what the reminder is about.
   * Left out by an older server.
   */
  z.object({
    t: z.literal("due"),
    spaceId: z.string(),
    itemId: Ulid,
    dueOn: LocalDate.nullable().optional(),
    dueTime: TimeOfDay.nullable().optional(),
  }),
  z.object({ t: z.literal("error"), reason: z.string() }),
]);
export type InboxMessage = z.infer<typeof InboxMessage>;

/**
 * What a device says on its inbox socket: how far it has read, and which reminders were set on it, with its time
 * zone. `all` asks for everything saved back. An older server ignores a message it doesn't know.
 */
export const InboxClientMessage = z.discriminatedUnion("t", [
  z.object({
    t: z.literal("read"),
    reads: ReadPositions.refine((r) => Object.keys(r).length <= 200, "Too many at once."),
    all: z.boolean().optional(),
  }),
  z.object({
    t: z.literal("seen"),
    spaces: ReadPositions.refine((r) => Object.keys(r).length <= 200, "Too many at once."),
    requests: SeenRequests.optional(),
    all: z.boolean().optional(),
  }),
  z.object({
    t: z.literal("remind"),
    zone: z.string().min(1).max(64),
    set: z
      .record(Ulid, ReminderSet)
      .refine((r) => Object.keys(r).length <= MAX_REMINDERS_PER_MESSAGE, "Too many at once."),
    all: z.boolean().optional(),
  }),
]);
export type InboxClientMessage = z.infer<typeof InboxClientMessage>;

/**
 * Read a server message, skipping single events this version doesn't know (newer servers add event
 * types). The batch's `after`/`upTo` still apply, so the cursor moves on instead of getting stuck.
 */
export function parseServerMessage(raw: unknown): ServerMessage | null {
  const whole = ServerMessage.safeParse(raw);
  if (whole.success) return whole.data;
  const batch = z
    .object({
      t: z.literal("events"),
      after: z.number().int().nonnegative(),
      upTo: z.number().int().nonnegative(),
      events: z.array(z.unknown()),
    })
    .safeParse(raw);
  if (!batch.success) return null;
  const events = batch.data.events.flatMap((e) => {
    const one = SpaceEvent.safeParse(e);
    return one.success ? [one.data] : [];
  });
  return { ...batch.data, events };
}
