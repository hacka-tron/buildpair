import { SpaceSync } from "@buildpair/sync";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { reconcilePush } from "./push";
import { connectReminders, mergeReminders, showDue } from "./reminders";
import { requestsChanged } from "./request-notices";
import { connectSeen, mergeSeen } from "./seen";
import { clearCopies, spaceStorage } from "./storage";
import { connectInbox, setLive, spaceTransport } from "./transport";
import { connectReads, mergeReads } from "./unread";

const syncs = new Map<string, SpaceSync>();

/** One SpaceSync per space per signed-in person, kept for the app's lifetime so reopening is instant. */
export function getSync(spaceId: string, userId: string) {
  const key = `${userId}:${spaceId}`;
  let sync = syncs.get(key);
  if (!sync) {
    sync = new SpaceSync(spaceId, userId, spaceStorage, spaceTransport);
    syncs.set(key, sync);
    void sync.start();
  }
  return sync;
}

/** Saves a person's stopped syncs still have under way, so a later stop waits for them too. */
const stopping = new Map<string, Set<Promise<void>>>();

/** How long a stop waits for saves, before whoever waited for it (a sign-out, a clearing) goes on anyway. */
const SAVE_WAIT_MS = 5_000;

/** Resolves when `saves` have all settled, or after `SAVE_WAIT_MS`. A save that hangs delays, never blocks. */
async function savedOrLate(saves: Promise<void>[]): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SAVE_WAIT_MS);
  });
  try {
    await Promise.race([Promise.all(saves).then(() => undefined), late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Stops the syncs (of one person, or all) and resolves once what they were still saving is on the device, but
 * not for longer than `SAVE_WAIT_MS`. Naming a person also waits for saves an earlier stop left of theirs,
 * which is what a switch of person needs. Stopping all waits only for the syncs stopped now.
 */
export async function stopSpaceSyncs(userId?: string): Promise<void> {
  const saves: Promise<void>[] = [];
  for (const [key, s] of syncs) {
    const who = key.slice(0, key.indexOf(":"));
    if (userId !== undefined && who !== userId) continue;
    s.stop();
    const saving = s.flush();
    saves.push(saving);
    const set = stopping.get(who) ?? new Set();
    stopping.set(who, set);
    set.add(saving);
    void saving.then(() => {
      set.delete(saving);
      if (set.size === 0 && stopping.get(who) === set) stopping.delete(who);
    });
    syncs.delete(key);
  }
  if (userId !== undefined) saves.push(...(stopping.get(userId) ?? []));
  await savedOrLate(saves);
}

/**
 * Another person is signed in: let the earlier person's saves finish, then clear what stays on the device.
 * The clearing leaves whoever is signed in by then alone, since they may have saved a copy while it waited.
 */
function clearAfterSwitch(earlier: string): void {
  void stopSpaceSyncs(earlier)
    .then(() => clearCopies(signedIn))
    .catch(() => undefined);
}

export function stopAllSyncs(): Promise<void> {
  const saved = stopSpaceSyncs();
  stopInbox?.();
  stopInbox = null;
  return saved;
}

let stopInbox: (() => void) | null = null;
/** Who was signed in when `useInbox` last ran. */
let signedIn = "";
export const signedInPerson = () => signedIn;

/** Listen for news from every space through the person's inbox, while they're signed in. */
export function useInbox(userId: string) {
  useEffect(() => {
    // The session can end without the Sign out button: it expired, or another tab signed out.
    if (signedIn && signedIn !== userId) clearAfterSwitch(signedIn);
    signedIn = userId;
    if (!userId) return;
    // A browser that was set up for another person stops getting theirs, and this person's own is kept up to date.
    void reconcilePush(userId).catch(() => undefined);
    const forSpace = (spaceId: string) => syncs.get(`${userId}:${spaceId}`);
    stopInbox?.();
    const stop = connectInbox(userId, {
      onPoke: (spaceId, seq) => forSpace(spaceId)?.catchUp(seq),
      onReads: (reads, all) => mergeReads(userId, reads, all),
      onSeen: (msg) => mergeSeen(userId, msg),
      onRequests: requestsChanged,
      onReminders: (msg) => mergeReminders(userId, msg),
      onDue: (spaceId, itemId, due) => showDue(userId, spaceId, itemId, getSync(spaceId, userId), due),
      onOpen: (send) => {
        connectReads(userId, send);
        connectSeen(userId, send);
        connectReminders(userId, send);
        // Notices may have been missed while away.
        requestsChanged();
        for (const [key, s] of syncs) if (key.startsWith(`${userId}:`)) s.catchUp();
      },
    });
    stopInbox = stop;
    return () => {
      stop();
      if (stopInbox === stop) stopInbox = null;
    };
  }, [userId]);
}

/** A space on screen: it holds a live socket (presence, typing) until the screen closes. */
export function useSpace(spaceId: string, userId: string) {
  const sync = useMemo(() => getSync(spaceId, userId), [spaceId, userId]);
  useEffect(() => {
    setLive(spaceId, true);
    return () => setLive(spaceId, false);
  }, [spaceId]);
  const snapshot = useSyncExternalStore(sync.subscribe, sync.getSnapshot, sync.getSnapshot);
  return { sync, ...snapshot };
}

const NONE: ReadonlySet<string> = new Set<string>();
const noListen = () => () => undefined;

/** Which of this device's changes still wait for the server. */
export function usePendingIds(spaceId: string, userId: string) {
  const sync = useMemo(() => (spaceId ? getSync(spaceId, userId) : null), [spaceId, userId]);
  const get = () => sync?.getSnapshot().pendingIds ?? NONE;
  return useSyncExternalStore<ReadonlySet<string>>(sync ? sync.subscribe : noListen, get, get);
}
