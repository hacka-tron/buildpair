import type { Item } from "@buildpair/protocol";
import type { Change } from "@buildpair/sync";
import { useEffect, useSyncExternalStore } from "react";

/**
 * Ticking, untick and delete, the way good to-do apps do it (see docs/design/todo-study.md): a tick can
 * always be taken back, a just-ticked item stays where it was for a moment, and every tick or delete
 * shows a short "Undo" notice. Deletes wait until the notice is gone, so Undo needs nothing from the
 * server.
 */

/** How long a just-ticked item keeps its place before moving down. */
export const SETTLE_MS = 1200;
/** How long the Undo notice stays. */
export const UNDO_MS = 5000;

/** How long a reminder stays. Longer than Undo, because nobody was waiting for it. */
export const REMINDER_MS = 10_000;

/** `open`: a reminder, and the item it is about. Pressing it goes there. */
type Notice = {
  id: number;
  text: string;
  undo: (() => void) | null;
  open?: { spaceId: string; itemId: string };
  /** Where the words of a reminder come from. */
  say?: Reminder["say"];
};

let notice: Notice | null = null;
let held = new Set<string>();
let hidden = new Set<string>();
const listeners = new Set<() => void>();
const emit = () => {
  for (const l of listeners) l();
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

let noticeTimer: ReturnType<typeof setTimeout> | null = null;
let nextId = 1;

function show(next: Omit<Notice, "id">, ms: number) {
  if (noticeTimer) clearTimeout(noticeTimer);
  const id = nextId++;
  notice = { id, ...next };
  noticeTimer = setTimeout(() => dismiss(id), ms);
  emit();
}

/**
 * Show a short notice, with Undo when there's something to take back. Replaces any notice showing, except that a
 * reminder comes back after it.
 */
export function notify(text: string, undo: (() => void) | null = null) {
  putBack();
  show({ text, undo }, UNDO_MS);
}

export function dismiss(id?: number) {
  if (!notice || (id !== undefined && notice.id !== id)) return;
  notice = null;
  emit();
  nextReminder();
}

/** `say` is asked each time it is about to show, and answers null when there is nothing to remind of any more. */
type Reminder = { say: () => string | null; open: { spaceId: string; itemId: string } };
/** Reminders not shown yet, shown one after another. */
let waiting: Reminder[] = [];
/** Sheets open right now. They cover the notice, so reminders wait until they close. */
let sheets = 0;

/** Reminders that a notification has shown (the service worker, with every tab out of view), and when. */
const notified = new Map<string, number>();
/** A reminder that shows up in the app this soon after its notification is the same one. */
const NOTIFIED_MS = 60_000;
const notifiedKey = (o: Reminder["open"]) => `${o.spaceId}/${o.itemId}`;

/**
 * A notification showed this reminder, so a tab that was out of view and is waiting to show it doesn't show it
 * again when it comes back. One that hears of it later is told to skip it (see `remind`).
 */
export function shownAsNotification(open: Reminder["open"]) {
  const now = Date.now();
  for (const [k, at] of notified) if (now - at > NOTIFIED_MS) notified.delete(k);
  notified.set(notifiedKey(open), now);
  waiting = waiting.filter((r) => notifiedKey(r.open) !== notifiedKey(open));
}

/** Show a reminder in the same place: now, or once nothing covers it and the page is looked at. */
export function remind(say: Reminder["say"], open: Reminder["open"]) {
  const at = notified.get(notifiedKey(open));
  if (at !== undefined && Date.now() - at <= NOTIFIED_MS) return;
  waiting.push({ say, open });
  nextReminder();
}

function nextReminder() {
  if (notice || sheets > 0 || (typeof document !== "undefined" && document.hidden)) return;
  for (let next = waiting.shift(); next; next = waiting.shift()) {
    const text = next.say();
    if (text) return show({ ...next, text, undo: null }, REMINDER_MS);
  }
}

/** Take a reminder off the screen for now. It shows again later. */
function putBack() {
  if (!notice?.open || !notice.say) return;
  waiting.unshift({ say: notice.say, open: notice.open });
  notice = null;
  emit();
}

/** Forget every reminder waiting or showing (someone signed out). */
export function dropReminders() {
  waiting = [];
  notified.clear();
  if (notice?.open) dismiss(notice.id);
}

/** Reminders wait while a sheet covers the screen. */
export function useHoldReminders(covered: boolean) {
  useEffect(() => (covered ? holdReminders() : undefined), [covered]);
}

export function holdReminders() {
  sheets++;
  putBack();
  return () => {
    sheets--;
    nextReminder();
  };
}

if (typeof document !== "undefined" && typeof document.addEventListener === "function")
  document.addEventListener("visibilitychange", () => (document.hidden ? putBack() : nextReminder()));

/** The notice showing now, for tests. */
export const currentNotice = () => notice;

export function useNotice(): Notice | null {
  return useSyncExternalStore(
    subscribe,
    () => notice,
    () => notice,
  );
}

/** Whether an item counts as ticked for the day it's shown on. */
export function isTicked(item: Item, today: string): boolean {
  if (item.status === "wont") return true;
  // Habits and repeating to-dos are ticked per day.
  return item.kind === "habit" || item.repeat ? item.doneOn.includes(today) : item.status !== "open";
}

/** Items that keep their place for a moment after being ticked. */
export function useHeld(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => held,
    () => held,
  );
}

function hold(itemId: string) {
  held = new Set(held).add(itemId);
  emit();
  setTimeout(() => {
    held = new Set(held);
    held.delete(itemId);
    emit();
  }, SETTLE_MS);
}

/**
 * The circle: tick it, or take the tick back. `apply` returns why it didn't happen, or null.
 * Returns the problem, if any.
 */
export function toggle(item: Item, today: string, apply: (change: Change) => string | null): string | null {
  const reopen: Change = { type: "item.reopen", payload: { itemId: item.id, on: today } };
  if (isTicked(item, today)) return apply(reopen);
  const problem = apply({ type: "item.complete", payload: { itemId: item.id, on: today } });
  if (problem) return problem;
  hold(item.id);
  notify(item.kind === "goal" ? "Goal finished" : "Done", () => apply(reopen));
  return null;
}

/**
 * Skip one day of an item, with an Undo notice for the same five seconds as a tick. Undo asks the room, which
 * works out the old date itself and refuses when the item has changed since; then the reason shows. Returns
 * why the skip didn't happen, or null.
 */
export function skipItem(
  item: Item,
  today: string,
  reason: string | null,
  apply: (change: Change) => string | null,
): string | null {
  const problem = apply({ type: "item.skip", payload: { itemId: item.id, on: today, reason } });
  if (problem) return problem;
  // Habits keep no record of a skip, so there is nothing to take back.
  if (item.kind === "habit") return null;
  notify("Skipped", () => {
    const refused = apply({ type: "item.unskip", payload: { itemId: item.id, on: today } });
    if (refused) notify(refused);
  });
  return null;
}

/** Items deleted but not sent yet, while their Undo notice shows. */
export function useHidden(): ReadonlySet<string> {
  return useSyncExternalStore(
    subscribe,
    () => hidden,
    () => hidden,
  );
}

const pending = new Map<string, { timer: ReturnType<typeof setTimeout>; send: () => void }>();

/**
 * Delete items after the Undo notice, hiding them meanwhile. `send` makes the actual change and returns
 * why it didn't happen, if it didn't; then the items come back and the reason shows.
 */
export function deleteLater(itemIds: string[], text: string, send: () => string | null) {
  const key = itemIds.join(",");
  const finish = () => {
    if (!pending.delete(key)) return;
    const problem = send();
    if (problem) notify(problem);
    hidden = new Set(hidden);
    for (const id of itemIds) hidden.delete(id);
    emit();
  };
  pending.set(key, { timer: setTimeout(finish, UNDO_MS), send: finish });
  hidden = new Set([...hidden, ...itemIds]);
  notify(text, () => {
    const p = pending.get(key);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(key);
    hidden = new Set(hidden);
    for (const id of itemIds) hidden.delete(id);
    emit();
  });
}

/**
 * Delete one of your own items the way the item sheet does: after the Undo notice, and a goal takes the
 * steps that are yours. `items` is the space's items, to find those steps.
 */
export function deleteItem(
  item: Item,
  items: Record<string, Item> | undefined,
  userId: string,
  apply: (change: Change) => string | null,
) {
  const steps = Object.values(items ?? {}).filter((i) => i.parentId === item.id && i.ownerId === userId);
  deleteLater(
    [item.id, ...steps.map((s) => s.id)],
    item.kind === "goal" ? "Goal and its steps deleted" : "Deleted",
    () => apply({ type: "item.delete", payload: { itemId: item.id } }),
  );
}

/** Send every waiting delete now (the page is closing, or the person is signing out). */
export function flushDeletes() {
  for (const { timer, send } of [...pending.values()]) {
    clearTimeout(timer);
    send();
  }
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function")
  window.addEventListener("pagehide", flushDeletes);
