import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { blockPerson, drawnPerson, listBlocks, unblockPerson } from "./api";
import { blocksKey } from "./blocks-key";
import { kvStorage } from "./storage";

/**
 * People the signed-in person has blocked. Their messages and reactions are hidden everywhere. The last list
 * is kept on the device, under the person's own key (user IDs only), so a space is readable at once and
 * offline. It is asked for from the server too, and the server's answer replaces the kept one. Until there is
 * one or the other (`loaded`), screens that show other people hold back instead of showing someone who may be
 * blocked.
 */
let blocked: ReadonlySet<string> = new Set();
/** The names in the server's last answer, for the list on your profile. In memory only, never kept on the device. */
let names: ReadonlyMap<string, string> = new Map();
/** The last time we asked the server went wrong (it is asked again by itself). */
let failed = false;
/** Safe to show people: the kept list or the server's answer is in. */
let loaded = false;
/** The server has answered since sign-in (the kept list alone doesn't count, so we still ask). */
let fresh = false;
/** Whose kept list was looked for, so it is read once per sign-in. */
let restoredFor = "";
/** Bumped on sign-out: an answer for an earlier person is dropped. */
let epoch = 0;
/** Bumped when this person blocks or unblocks: an answer asked for before that is out of date. */
let version = 0;
let loading: Promise<void> | null = null;
let failures = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();
let snapshot = { blocked, loaded, names, failed };

function emit() {
  snapshot = { blocked, loaded, names, failed };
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

/** Keeps the list for this person. Called only with an answer that is theirs. */
function keep(who: string, list: ReadonlySet<string>) {
  if (!who) return;
  // The older one goes first: if this one can't be saved (the web doesn't say so), nothing out of date stays.
  forget(who);
  kvStorage.set(blocksKey(who), JSON.stringify([...list])).catch(() => undefined);
}

/** Removes the kept list, when it is no longer true or can't be brought up to date. */
function forget(who: string) {
  if (who) kvStorage.remove(blocksKey(who)).catch(() => undefined);
}

/** The kept list as user IDs, or null when it is missing or damaged (then we wait for the server). */
function readKept(text: string | null): string[] | null {
  if (!text) return null;
  try {
    const ids: unknown = JSON.parse(text);
    return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? (ids as string[]) : null;
  } catch {
    return null;
  }
}

/** Reads the kept list once per sign-in. It never replaces an answer from the server or a change made since. */
async function restore(): Promise<void> {
  const who = drawnPerson();
  if (!who || restoredFor === who) return;
  restoredFor = who;
  const mine = epoch;
  const asked = version;
  let ids: string[] | null;
  try {
    ids = readKept(await kvStorage.get(blocksKey(who)));
  } catch {
    return;
  }
  if (!ids || mine !== epoch || asked !== version || fresh || loaded || drawnPerson() !== who) return;
  loaded = true;
  set(new Set(ids));
}

export function refreshBlocks(): Promise<void> {
  void restore();
  if (loading) return loading;
  const mine = epoch;
  const asked = version;
  const who = drawnPerson();
  const request: Promise<void> = listBlocks()
    .then(({ blocks }) => {
      if (mine !== epoch) return;
      if (who !== drawnPerson()) {
        // Asked for nobody, or for someone else: not this person's list. Ask again.
        failures += 1;
        retryLater();
        return;
      }
      if (asked !== version) {
        // Blocking or unblocking happened while it was on its way: ask again for the whole truth.
        loading = null;
        return refreshBlocks();
      }
      // First, so an answer without a list goes to the catch and changes nothing.
      const list = new Set(blocks.map((b) => b.userId));
      names = new Map(blocks.map((b) => [b.userId, b.name]));
      failures = 0;
      failed = false;
      fresh = true;
      loaded = true;
      set(list);
      keep(who, list);
    })
    .catch(() => {
      if (mine !== epoch) return;
      failures += 1;
      retryLater();
      if (failed) return;
      failed = true;
      emit();
    })
    .finally(() => {
      if (loading === request) loading = null;
    });
  loading = request;
  return request;
}

/** The app came back online or to the front: if the server hasn't answered yet, or not the last time, ask now (even with a kept list). */
export function retryBlocksNow() {
  if ((fresh && !failed) || loading) return;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  void refreshBlocks();
}

/** Applies a block or unblock that went through, unless the person signed out (or changed) while it was on its way. */
function changed(mine: number, who: string, next: ReadonlySet<string>) {
  if (mine !== epoch || who !== drawnPerson()) return;
  version += 1;
  set(next);
  // Kept only when the whole list is known: a guess would replace the real one, and the older list is now wrong.
  if (loaded) keep(who, next);
  else forget(who);
}

export async function block(userId: string): Promise<void> {
  const mine = epoch;
  const who = drawnPerson();
  await blockPerson(userId);
  changed(mine, who, new Set([...blocked, userId]));
}

export async function unblock(userId: string): Promise<void> {
  const mine = epoch;
  const who = drawnPerson();
  await unblockPerson(userId);
  changed(mine, who, new Set([...blocked].filter((id) => id !== userId)));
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
  fresh = false;
  restoredFor = "";
  blocked = new Set();
  names = new Map();
  failed = false;
  emit();
}

/** The list and whether it has arrived, without React (what the hook returns). */
export const blocksSnapshot = () => snapshot;

/** The people you blocked whose names have arrived, by name. */
export const blockedPeople = (s: typeof snapshot) =>
  [...s.blocked]
    .filter((id) => s.names.has(id))
    .map((id) => ({ id, name: s.names.get(id) || "Someone" }))
    .sort((a, b) => a.name.localeCompare(b.name));

/**
 * What your profile shows about the people you blocked. The section is there for names to list, or to say they
 * could not be loaded. That is said only when something is missing: the list itself, or a name on it. A list
 * known to be empty stays out of sight, also when asking again fails.
 */
export function blockedSection(s: typeof snapshot) {
  const people = blockedPeople(s);
  const unnamed = people.length < s.blocked.size;
  const couldNotLoad = s.failed && (!s.loaded || unnamed);
  return { people, unnamed, couldNotLoad, there: people.length > 0 || couldNotLoad };
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/** The blocked set and whether it is known (kept or answered). Starts the first load, and tries again if it failed. */
export function useBlockedState(): typeof snapshot {
  const snap = useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => snapshot,
  );
  useEffect(() => {
    if (!fresh) void refreshBlocks();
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
