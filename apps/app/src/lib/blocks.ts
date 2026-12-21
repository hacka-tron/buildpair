import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { blockPerson, listBlocks, unblockPerson } from "./api";

/**
 * People the signed-in person has blocked. Their messages and reactions are hidden everywhere. The list is
 * asked for once per sign-in and is never stored on the device. Until it has arrived (`loaded`), screens that
 * show other people hold back instead of showing someone who may be blocked.
 */
let blocked: ReadonlySet<string> = new Set();
let loaded = false;
/** Bumped on sign-out: an answer for an earlier person is dropped. */
let epoch = 0;
/** Bumped when this person blocks or unblocks: an answer asked for before that is out of date. */
let version = 0;
let loading: Promise<void> | null = null;
let failures = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();
let snapshot = { blocked, loaded };

function emit() {
  snapshot = { blocked, loaded };
  for (const l of listeners) l();
}

function set(next: ReadonlySet<string>) {
  blocked = next;
  emit();
}

/** Tries again after 2 s, then 4, 8 and so on up to a minute, until the list arrives. */
function retryLater() {
  if (retryTimer) return;
  const wait = Math.min(60_000, 2000 * 2 ** Math.min(failures - 1, 5));
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void refreshBlocks();
  }, wait);
}

export function refreshBlocks(): Promise<void> {
  if (loading) return loading;
  const mine = epoch;
  const asked = version;
  const request: Promise<void> = listBlocks()
    .then(({ blocks }) => {
      if (mine !== epoch) return;
      if (asked !== version) {
        // Blocking or unblocking happened while it was on its way: ask again for the whole truth.
        loading = null;
        return refreshBlocks();
      }
      failures = 0;
      loaded = true;
      set(new Set(blocks.map((b) => b.userId)));
    })
    .catch(() => {
      if (mine !== epoch) return;
      failures += 1;
      retryLater();
    })
    .finally(() => {
      if (loading === request) loading = null;
    });
  loading = request;
  return request;
}

/** The app came back online or to the front: if the list never arrived, ask now. */
export function retryBlocksNow() {
  if (loaded || loading) return;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  void refreshBlocks();
}

export async function block(userId: string): Promise<void> {
  await blockPerson(userId);
  version += 1;
  set(new Set([...blocked, userId]));
}

export async function unblock(userId: string): Promise<void> {
  await unblockPerson(userId);
  version += 1;
  set(new Set([...blocked].filter((id) => id !== userId)));
}

/** Forget everything when someone signs out. */
export function resetBlocks() {
  epoch += 1;
  version = 0;
  loading = null;
  failures = 0;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  loaded = false;
  blocked = new Set();
  emit();
}

/** The list and whether it has arrived, without React (what the hook returns). */
export const blocksSnapshot = () => snapshot;

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** The blocked set and whether it has arrived. Starts the first load, and tries again if it failed. */
export function useBlockedState(): { blocked: ReadonlySet<string>; loaded: boolean } {
  const snap = useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => snapshot,
  );
  useEffect(() => {
    if (!loaded) void refreshBlocks();
    const app = AppState.addEventListener("change", (s) => s === "active" && retryBlocksNow());
    const online = () => retryBlocksNow();
    if (typeof window !== "undefined" && typeof window.addEventListener === "function")
      window.addEventListener("online", online);
    return () => {
      app.remove();
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function")
        window.removeEventListener("online", online);
    };
  }, []);
  return snap;
}

export function useBlocked(): ReadonlySet<string> {
  return useBlockedState().blocked;
}
