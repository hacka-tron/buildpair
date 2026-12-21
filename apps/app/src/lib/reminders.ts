import type { SpaceState } from "@buildpair/domain";
import {
  type InboxClientMessage,
  type InboxMessage,
  MAX_REMINDERS_PER_MESSAGE,
  type ReminderChoice,
  ReminderSet,
} from "@buildpair/protocol";
import { useEffect, useSyncExternalStore } from "react";
import { dueLabel, localToday } from "./format";
import { remindersKey, remindersUnsentKey } from "./reminders-key";
import { kvStorage } from "./storage";
import { dropReminders, notify, remind } from "./ticks";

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

/** The device's time zone ("Europe/Berlin"). */
export const deviceZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

const emit = () => {
  for (const l of listeners) l();
};

function save() {
  if (!owner || !ready) return;
  // Damaged or full storage only means the choices don't survive a restart.
  void kvStorage.set(remindersKey(owner), JSON.stringify(saved)).catch(() => undefined);
  void kvStorage.set(remindersUnsentKey(owner), JSON.stringify(unsent)).catch(() => undefined);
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
  flush();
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

/** Send what the hub doesn't have yet. `all` also asks for every reminder back (once per connect). */
function flush(all = false) {
  const waiting = Object.entries(unsent);
  for (let i = 0; i < waiting.length || all; i += MAX_REMINDERS_PER_MESSAGE) {
    const set = Object.fromEntries(waiting.slice(i, i + MAX_REMINDERS_PER_MESSAGE));
    if (!sender?.({ t: "remind", zone: deviceZone(), set, ...(all ? { all } : {}) })) return;
    all = false;
  }
}

/** The inbox opened. Says the time zone too, which may have changed since. */
export function connectReminders(userId: string, send: (msg: InboxClientMessage) => boolean) {
  void load(userId);
  sender = send;
  flush(true);
}

/** Set a reminder on one of your items, or take it off (null). */
export function setReminder(userId: string, spaceId: string, itemId: string, choice: ReminderChoice | null) {
  void load(userId);
  const set = { spaceId, remind: choice, at: new Date().toISOString() };
  unsent[itemId] = set;
  save();
  sender?.({ t: "remind", zone: deviceZone(), set: { [itemId]: set } });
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
  for (const [id, mine] of Object.entries(unsent))
    if ((msg.all || id in msg.reminders) && mine.remind === (msg.reminders[id] ?? null)) delete unsent[id];
  const refused = (msg.full ?? []).filter((id) => id in unsent);
  for (const id of refused) delete unsent[id];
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
  const { text } = dueLabel(item.dueOn, today, item.dueTime);
  return `${title} is due ${text.replace(/^(Today|Tomorrow|Yesterday)/, (w) => w.toLowerCase())}`;
}

/** The parts of a space's sync used here. */
type Source = { getSnapshot(): { view: SpaceState }; subscribe(l: () => void): () => void };

/** A reminder is due: show it with the title from this device's own copy of the space. */
export function showDue(userId: string, spaceId: string, itemId: string, space: Source) {
  const show = (): boolean => {
    // Signed out, or someone else is here since it was due.
    if (owner !== userId) return true;
    const item = space.getSnapshot().view.items[itemId];
    if (!item) return false;
    // Finished on this device a moment ago, and the room doesn't know yet.
    if (item.status === "open") remind(reminderText(item, localToday()), { spaceId, itemId });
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
    if (owner === userId && !show()) remind("You have a reminder", { spaceId, itemId });
  }, ITEM_WAIT_MS);
}
