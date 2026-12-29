import { useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { ApiError, getNotices, muteSpace, type NoticeSettings, type NoticeState, setNotices } from "./api";
import { knownZone } from "./zone";

/**
 * What the signed-in person wants to be told, and when, shared by the profile and a space's people. A switch moves
 * at once: what is shown is the server's last answer with the changes still on their way on top, so one that fails
 * moves back by itself. Requests go one after another, so the last press is the one that stands.
 */
export interface Notices {
  /** Null until the server has answered, and until then no switch is shown. */
  settings: NoticeSettings | null;
  muted: ReadonlySet<string>;
  /** What went wrong the last time, and where: at a space's ID, or at "settings". */
  error: { at: string; text: string } | null;
}
type Change = (s: NoticeState) => NoticeState;

const NONE: Notices = { settings: null, muted: new Set(), error: null };
let owner = "";
let known: NoticeState | null = null;
let onTheWay: Change[] = [];
let error: Notices["error"] = null;
let snapshot = NONE;
/** Ends with the last request asked for. A new one, when someone else is here, leaves the earlier behind. */
let line: { end: Promise<void> } = { end: Promise.resolve() };
const listeners = new Set<() => void>();

function emit() {
  const now = known && onTheWay.reduce((s, change) => change(s), known);
  snapshot = { settings: now?.settings ?? null, muted: new Set(now?.muted), error };
  for (const l of listeners) l();
}

/** Forget everything on sign-out, or when someone else is here now. */
export function resetNotices(next = "") {
  owner = next;
  known = null;
  onTheWay = [];
  error = null;
  line = { end: Promise.resolve() };
  emit();
}

/** Asks the server when the requests before this one are done. For someone who left, nothing is asked or used. */
function ask(request: () => Promise<NoticeState>, done: (answer: NoticeState | ApiError) => void) {
  const mine = line;
  mine.end = mine.end.then(async () => {
    if (mine !== line) return;
    const answer = await request().catch((e: unknown) =>
      e instanceof ApiError ? e : new ApiError(0, "error", "Something went wrong. Try again."),
    );
    if (mine !== line) return;
    done(answer);
    emit();
  });
  return mine.end;
}

/** Read them again. A failure keeps what there was. */
export function refreshNotices(userId: string): Promise<void> {
  if (!userId) return Promise.resolve();
  if (userId !== owner) resetNotices(userId);
  const old = error;
  return ask(
    () => getNotices(userId),
    (answer) => {
      if (!(answer instanceof ApiError)) {
        // What could not be read before is there now, and what went wrong before this was asked for is old. A failure
        // that came after that is new, and stays for the person to read.
        if (!known || error === old) error = null;
        known = answer;
      }
      // An older server has no settings, and nothing is said about that.
      else if (!known && answer.status !== 404) error = { at: "settings", text: answer.message };
    },
  );
}

function save(at: string, change: Change, request: () => Promise<NoticeState>): Promise<void> {
  if (!known) return Promise.resolve();
  onTheWay = [...onTheWay, change];
  error = null;
  emit();
  return ask(request, (answer) => {
    onTheWay = onTheWay.filter((c) => c !== change);
    if (answer instanceof ApiError) error = { at, text: answer.message };
    else known = answer;
  });
}

/** Change what you hear about, or when it is quiet. */
export function changeNotices(set: Partial<NoticeSettings>): Promise<void> {
  const who = owner;
  return save(
    "settings",
    (s) => ({ ...s, settings: { ...s.settings, ...set } }),
    () => setNotices(who, set, knownZone()),
  );
}

/** Mute a space for yourself, or no longer. */
export function changeMute(spaceId: string, muted: boolean): Promise<void> {
  const who = owner;
  return save(
    spaceId,
    (s) => ({ ...s, muted: [...s.muted.filter((id) => id !== spaceId), ...(muted ? [spaceId] : [])] }),
    () => muteSpace(who, spaceId, muted, knownZone()),
  );
}

/** What is known right now, without React (what the hook returns). */
export const noticesSnapshot = () => snapshot;

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

/**
 * The settings of this person while this browser gets notifications (`on`). They are read again when a screen that
 * shows them opens or is in front again (`focused`), which also takes away an old error, and when the app comes back.
 */
export function useNotices(userId: string, on: boolean, focused: boolean): Notices {
  const snap = useSyncExternalStore(subscribe, noticesSnapshot, noticesSnapshot);
  useEffect(() => {
    if (!on || !userId || !focused) return;
    if (error) {
      error = null;
      emit();
    }
    const again = () => void refreshNotices(userId);
    again();
    const app = AppState.addEventListener("change", (s) => s === "active" && again());
    const web = typeof window !== "undefined" && typeof window.addEventListener === "function";
    if (web) window.addEventListener("online", again);
    return () => {
      app.remove();
      if (web) window.removeEventListener("online", again);
    };
  }, [userId, on, focused]);
  return on && owner === userId ? snap : NONE;
}
