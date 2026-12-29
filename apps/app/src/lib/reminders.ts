import { REMINDER_MORNING, type SpaceState, stillToDo } from "@buildpair/domain";
import {
  type InboxClientMessage,
  type InboxMessage,
  MAX_REMINDERS_PER_MESSAGE,
  type ReminderChoice,
  ReminderSet,
} from "@buildpair/protocol";
import { useEffect, useSyncExternalStore } from "react";
import { dueLabel, localToday, timeLabel } from "./format";
import { remindersKey, remindersUnsentKey } from "./reminders-key";
import { kvStorage } from "./storage";
import { dropReminders, notify, remind } from "./ticks";
import { knownZone } from "./zone";

/**
 * This person's reminders, by item. They live in their UserHub and are nobody else's business, so they are not part
 * of a space. A choice made here is saved on the device and sent when the inbox is connected. It counts as sent
 * only when the hub says it has it, so an older server, or a connection lost halfway, loses nothing.
 */
let saved: Record<string, ReminderChoice> = {};
/** Choices the hub hasn't confirmed. They win over `saved`. */
let unsent: Record<string, ReminderSet> = {};
let owner = "";
/** What the device kept has loaded for `owner`. Nothing is written before that. */
let ready = false;
let sender: ((msg: InboxClientMessage) => boolean) | null = null;
const listeners = new Set<() => void>();

const FULL = "That's more reminders than Buildpair can keep. Take one off something else first.";

/** The device's time zone, or UTC when it doesn't say. */
export const deviceZone = () => knownZone() ?? "UTC";
/** The zone as the server is told it. One we don't know is no zone's name, so the last one the server knows stays. */
const zoneToSend = () => knownZone() ?? "unknown";

const emit = () => {
  for (const l of listeners) l();
};

function save() {
  if (!owner || !ready) return;
  // Damaged or full storage only means the choices don't survive a restart.
  void kvStorage.set(remindersKey(owner), JSON.stringify(saved)).catch(() => undefined);
}

/** Changes to the unsent choices on the device, one after another. */
let writing: Promise<void> = Promise.resolve();
/**
 * Keep these choices on the device until the hub has them, or let go of them (`done`). Only these, because another
 * tab keeps its own in the same place, and may have made a newer one for the same item.
 */
function keep(choices: Record<string, ReminderSet>, done = false) {
  const key = remindersUnsentKey(owner);
  if (!owner || Object.keys(choices).length === 0) return;
  writing = writing
    .then(async () => {
      const kept = (await read(key)) as typeof unsent;
      for (const [id, choice] of Object.entries(choices)) {
        if (!done) kept[id] = choice;
        else if (kept[id]?.at === choice.at) delete kept[id];
      }
      await kvStorage.set(key, JSON.stringify(kept));
    })
    .catch(() => undefined);
}

async function read(key: string): Promise<Record<string, unknown>> {
  try {
    return (JSON.parse((await kvStorage.get(key)) ?? "{}") as Record<string, unknown>) ?? {};
  } catch {
    return {};
  }
}

async function load(userId: string) {
  if (owner === userId) return;
  clear();
  owner = userId;
  const [kept, waiting] = await Promise.all([read(remindersKey(userId)), read(remindersUnsentKey(userId))]);
  if (owner !== userId || ready) return;
  // Anything chosen or heard while this loaded is newer.
  saved = { ...(kept as typeof saved), ...saved };
  for (const [id, choice] of Object.entries(waiting)) {
    const good = ReminderSet.safeParse(choice);
    if (good.success) unsent[id] ??= good.data;
  }
  ready = true;
  save();
  void flush();
  emit();
}

function clear() {
  saved = {};
  unsent = {};
  owner = "";
  ready = false;
  sender = null;
}

/** Sign-out, or someone else is here now: forget everything in memory, also a reminder on screen. */
export function resetReminders() {
  clear();
  dropReminders();
  emit();
}

/**
 * Send what the hub doesn't have yet. `all` also asks for every reminder back (once per connect). Before that, a
 * choice is not sent when the device's storage holds a newer one for the same item (another tab that was offline
 * as well made it, and sending this older one after it would bring the older choice back). That newer one is
 * sent in its place.
 */
async function flush(all = false) {
  const who = owner;
  await writing;
  const kept = await read(remindersUnsentKey(who));
  if (owner !== who) return;
  for (const [id, mine] of Object.entries(unsent)) {
    const newer = ReminderSet.safeParse(kept[id]);
    // The newer one is taken as this tab's own, so the screen shows it and it goes out even if that tab is closed.
    if (newer.success && Date.parse(newer.data.at) > Date.parse(mine.at)) unsent[id] = newer.data;
  }
  emit();
  flushNow(unsent, all);
}

/** Send these choices (in pieces the hub takes), with the hello first when `all`. Stops when the socket isn't open. */
function flushNow(choices: Record<string, ReminderSet>, all: boolean) {
  const waiting = Object.entries(choices);
  for (let i = 0; i < waiting.length || all; i += MAX_REMINDERS_PER_MESSAGE) {
    const set = Object.fromEntries(waiting.slice(i, i + MAX_REMINDERS_PER_MESSAGE));
    if (!sender?.({ t: "remind", zone: zoneToSend(), set, ...(all ? { all } : {}) })) return;
    all = false;
  }
}

/** The inbox opened. Says the time zone too, which may have changed since. */
export function connectReminders(userId: string, send: (msg: InboxClientMessage) => boolean) {
  void load(userId);
  sender = send;
  // Before the device's own choices are read there are none to send: only the hello goes, and `load` sends the rest.
  if (!ready) flushNow({}, true);
  else void flush(true);
}

/** Set a reminder on one of your items, or take it off (null). */
export function setReminder(userId: string, spaceId: string, itemId: string, choice: ReminderChoice | null) {
  void load(userId);
  const set = { spaceId, remind: choice, at: new Date().toISOString() };
  unsent[itemId] = set;
  keep({ [itemId]: set });
  sender?.({ t: "remind", zone: zoneToSend(), set: { [itemId]: set } });
  emit();
}

/** The hub's word: what changed, or everything it has (`all`). A newer choice made here meanwhile stays. */
export function mergeReminders(userId: string, msg: Extract<InboxMessage, { t: "reminders" }>) {
  void load(userId);
  const next = msg.all ? {} : { ...saved };
  for (const [id, choice] of Object.entries(msg.reminders)) {
    if (choice) next[id] = choice;
    else delete next[id];
  }
  saved = next;
  const refused = (msg.full ?? []).filter((id) => id in unsent);
  const settled = Object.entries(unsent).filter(
    ([id, mine]) =>
      refused.includes(id) ||
      // The hub took a newer choice over this very one (matched by when it was made, so a later one stays).
      msg.overruled?.[id] === mine.at ||
      ((msg.all || id in msg.reminders) && mine.remind === (msg.reminders[id] ?? null)),
  );
  for (const [id] of settled) delete unsent[id];
  keep(Object.fromEntries(settled), true);
  if (refused.length) notify(FULL);
  save();
  emit();
}

const choiceFor = (itemId: string): ReminderChoice | null =>
  itemId in unsent ? (unsent[itemId]?.remind ?? null) : (saved[itemId] ?? null);

export function useReminder(userId: string, itemId: string): ReminderChoice | null {
  useEffect(() => {
    if (userId) void load(userId);
  }, [userId]);
  const get = () => (owner === userId ? choiceFor(itemId) : null);
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    get,
    get,
  );
}

/** The choices for an item with this time, in the words shown to people. */
export const reminderChoices = (dueTime: string | null): [ReminderChoice, string][] =>
  dueTime
    ? [
        ["at", "At the time"],
        ["5m", "5 minutes before"],
        ["30m", "30 minutes before"],
        ["1h", "1 hour before"],
        ["1d", "1 day before"],
      ]
    : [
        ["at", `${timeLabel(REMINDER_MORNING)} that day`],
        ["1d", `${timeLabel(REMINDER_MORNING)} the day before`],
      ];

/** What a choice means on an item with this time: "30 minutes before" is 9:00 that day without one (see reminderAt). */
export const choiceShown = (choice: ReminderChoice, dueTime: string | null): ReminderChoice =>
  reminderChoices(dueTime).some(([c]) => c === choice) ? choice : "at";

/** "reminder 30 minutes before", for the line that says when an item is due. */
export function reminderLabel(choice: ReminderChoice, dueTime: string | null): string {
  const shown = choiceShown(choice, dueTime);
  const label = reminderChoices(dueTime).find(([c]) => c === shown)?.[1] ?? "";
  return `reminder ${label.charAt(0).toLowerCase()}${label.slice(1)}`;
}

/** How long to wait for an item this device doesn't have yet (it was just added or moved somewhere else). */
const ITEM_WAIT_MS = 10_000;
const TITLE_MAX = 80;

/** "Call the bank is due today 3:00 PM". */
export function reminderText(
  item: { title: string; dueOn: string | null; dueTime: string | null },
  today: string,
) {
  const chars = [...item.title];
  const title =
    chars.length > TITLE_MAX
      ? `${chars
          .slice(0, TITLE_MAX - 1)
          .join("")
          .trimEnd()}…`
      : item.title;
  if (!item.dueOn) return `Reminder for ${title}`;
  const { text, late } = dueLabel(item.dueOn, today, item.dueTime);
  return `${title} ${late ? "was" : "is"} due ${text.replace(/^(Today|Tomorrow|Yesterday)/, (w) => w.toLowerCase())}`;
}

/** The parts of a space's sync used here. */
type Source = { getSnapshot(): { view: SpaceState }; subscribe(l: () => void): () => void };

/**
 * A reminder is due: show it with the title from this device's own copy of the space. It may have to wait (a sheet,
 * a hidden tab), so what it says is worked out when it shows, and it is dropped when the item was closed, moved to
 * another time or is gone by then.
 */
export function showDue(
  userId: string,
  spaceId: string,
  itemId: string,
  space: Source,
  /** What the room had for the item when the reminder fired. Absent from an older server. */
  due?: { dueOn?: string | null; dueTime?: string | null },
) {
  const find = () => space.getSnapshot().view.items[itemId];
  const when = (item: { dueOn: string | null; dueTime: string | null }) => `${item.dueOn} ${item.dueTime}`;
  /**
   * The day and time it is about. The room's word when it gave one, so a copy of the item that is behind (it was
   * offline when the date changed) doesn't set it wrong and get the reminder dropped when it catches up. Otherwise
   * what the item had when it was first seen here.
   */
  const told = due && due.dueOn !== undefined ? { dueOn: due.dueOn, dueTime: due.dueTime ?? null } : null;
  let about: string | null = told ? when(told) : null;
  let caughtUp = false;
  /** This device has had the item. Then its going missing means it was deleted or moved, not that it hasn't arrived. */
  let seen = false;
  const say = (): string | null => {
    // Signed out, or someone else is here since it was due.
    if (owner !== userId) return null;
    const item = find();
    if (!item) return seen ? null : "You have a reminder";
    seen = true;
    about ??= when(item);
    const same = when(item) === about;
    // A copy that is behind still holds the old date. Until it has caught up with the room's, it isn't judged by it.
    // After that, any other date is a change made later, and the reminder is dropped.
    if (same) caughtUp = true;
    else if (!told || caughtUp) return null;
    if (!stillToDo(item, space.getSnapshot().view.items)) return null;
    return reminderText({ ...item, ...(told ?? {}) }, localToday());
  };
  const show = (): boolean => {
    const item = find();
    if (!item && owner === userId) return false;
    if (item) seen = true;
    if (item && !told) about = when(item);
    remind(say, { spaceId, itemId });
    return true;
  };
  if (show()) return;
  const stop = () => {
    off();
    clearTimeout(timer);
  };
  const off = space.subscribe(() => {
    if (show()) stop();
  });
  const timer = setTimeout(() => {
    stop();
    if (!show()) remind(say, { spaceId, itemId });
  }, ITEM_WAIT_MS);
}
