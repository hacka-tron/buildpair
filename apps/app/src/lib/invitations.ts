import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { ApiError, type Invitation, listInvitations } from "./api";
import { onRequestsChanged } from "./request-notices";

/**
 * The invitations waiting for the signed-in person, shared by Activity and the bell. Read again on the inbox's
 * `requests` notice, when the app or Activity comes to the front, and after answering one.
 */
export interface Invitations {
  list: readonly Invitation[];
  /** A first answer is in, a failed one included, so the rest of Activity doesn't wait for it. */
  loaded: boolean;
  /** The last answer was the server's word. An older server's "no such thing" counts, a failure doesn't. */
  real: boolean;
}
const NONE: Invitations = { list: [], loaded: false, real: false };
let owner = "";
let snapshot = NONE;
let loading: Promise<void> | null = null;
/** Asked again while a load was running, which may have missed it, so one more follows. */
let again = false;
/** Bumped when an invitation is taken off the screen: an answer asked for before that would bring it back. */
let version = 0;
const listeners = new Set<() => void>();

function set(next: Invitations) {
  snapshot = next;
  for (const l of listeners) l();
}

export function refreshInvitations(userId = owner): Promise<void> {
  if (!userId) return Promise.resolve();
  if (userId !== owner) {
    // Someone else is here now: nothing of the earlier person's stays.
    owner = userId;
    loading = null;
    again = false;
    set(NONE);
  }
  if (loading) {
    again = true;
    return loading;
  }
  const asked = version;
  const current = () => owner === userId && asked === version;
  const request: Promise<void> = listInvitations()
    .then((r) => {
      if (current()) set({ list: r.invitations ?? [], loaded: true, real: true });
    })
    .catch((e: unknown) => {
      if (!current()) return;
      // An older server has no invitations. Any other failure keeps what there was.
      if (e instanceof ApiError && e.status === 404) set({ list: [], loaded: true, real: true });
      else set({ list: snapshot.list, loaded: true, real: false });
    })
    .finally(() => {
      if (loading !== request) return;
      loading = null;
      if (again) {
        again = false;
        void refreshInvitations(userId);
      }
    });
  loading = request;
  return request;
}
onRequestsChanged(() => void refreshInvitations());

/** Takes an answered invitation off the screen at once, then asks the server again. */
export function dropInvitation(spaceId: string) {
  version += 1;
  set({ ...snapshot, list: snapshot.list.filter((i) => i.spaceId !== spaceId) });
  void refreshInvitations();
}

/** Forget everything on sign-out, or when someone else is here now. */
export function resetInvitations() {
  version += 1;
  owner = "";
  loading = null;
  again = false;
  set(NONE);
}

/** What is known right now, without React (what the hook returns). */
export const invitationsSnapshot = () => snapshot;

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useInvitations(userId: string): Invitations {
  const snap = useSyncExternalStore(
    subscribe,
    () => snapshot,
    () => snapshot,
  );
  useEffect(() => {
    if (!userId) return;
    if (owner !== userId || !snapshot.loaded) void refreshInvitations(userId);
    const app = AppState.addEventListener("change", (s) => s === "active" && void refreshInvitations(userId));
    return () => app.remove();
  }, [userId]);
  return owner === userId ? snap : NONE;
}
