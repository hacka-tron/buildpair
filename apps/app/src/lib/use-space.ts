import { SpaceSync } from "@buildpair/sync";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { requestsChanged } from "./request-notices";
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

/** Resolves once what these spaces were still saving is on the device (also what an earlier stop left under way). */
export async function stopSpaceSyncs(userId?: string): Promise<void> {
  const saves: Promise<void>[] = [];
  for (const [key, s] of syncs) {
    const who = key.slice(0, key.indexOf(":"));
    if (userId !== undefined && who !== userId) continue;
    s.stop();
    const saving = s.flush();
    const set = stopping.get(who) ?? new Set();
    stopping.set(who, set);
    set.add(saving);
    void saving.then(() => {
      set.delete(saving);
      if (set.size === 0 && stopping.get(who) === set) stopping.delete(who);
    });
    syncs.delete(key);
  }
  for (const [who, set] of stopping) if (userId === undefined || who === userId) saves.push(...set);
  await Promise.all(saves);
}

/** How long another person's sign-in waits for the earlier person's saves before clearing anyway. */
const SAVE_WAIT_MS = 5_000;

/**
 * Another person is signed in: let the earlier person's saves finish, then clear what stays on the device.
 * A save that fails or hangs only delays the clearing, never the new person. The clearing leaves whoever is
 * signed in by then alone, since they may have saved a copy while it waited.
 */
function clearAfterSwitch(earlier: string): void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, SAVE_WAIT_MS);
  });
  void Promise.race([stopSpaceSyncs(earlier).catch(() => undefined), late])
    .then(() => clearCopies(signedIn))
    .catch(() => undefined)
    .finally(() => clearTimeout(timer));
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

/** Listen for news from every space through the person's inbox, while they're signed in. */
export function useInbox(userId: string) {
  useEffect(() => {
    // The session can end without the Sign out button: it expired, or another tab signed out.
    if (signedIn && signedIn !== userId) clearAfterSwitch(signedIn);
    signedIn = userId;
    if (!userId) return;
    const forSpace = (spaceId: string) => syncs.get(`${userId}:${spaceId}`);
    stopInbox?.();
    const stop = connectInbox(userId, {
      onPoke: (spaceId, seq) => forSpace(spaceId)?.catchUp(seq),
      onReads: (reads, all) => mergeReads(userId, reads, all),
      onRequests: requestsChanged,
      onOpen: (send) => {
        connectReads(userId, send);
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
