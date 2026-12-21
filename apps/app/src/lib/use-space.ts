import { SpaceSync } from "@buildpair/sync";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { clearCopies, spaceStorage } from "./storage";
import { connectInbox, setLive, spaceTransport } from "./transport";
import { connectReads, mergeReads } from "./unread";

const syncs = new Map<string, SpaceSync>();

const requestListeners = new Set<(spaceId?: string) => void>();
/**
 * Runs `fn` when the inbox says who's waiting to join a space changed (with its ID), and after every
 * (re)connect (with none, since any may have changed).
 */
export function onRequestsChanged(fn: (spaceId?: string) => void) {
  requestListeners.add(fn);
  return () => requestListeners.delete(fn);
}
const requestsChanged = (spaceId?: string) => {
  for (const fn of requestListeners) fn(spaceId);
};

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

/** Resolves once what these spaces were still saving is on the device. */
export async function stopSpaceSyncs(userId?: string): Promise<void> {
  const saves: Promise<void>[] = [];
  for (const [key, s] of syncs) {
    if (userId !== undefined && !key.startsWith(`${userId}:`)) continue;
    s.stop();
    saves.push(s.flush());
    syncs.delete(key);
  }
  await Promise.all(saves);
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
    if (signedIn && signedIn !== userId) void stopSpaceSyncs(signedIn).then(clearCopies);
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
