import type { SpaceState } from "@buildpair/domain";
import type { InboxClientMessage, ReadPositions } from "@buildpair/protocol";
import { useEffect, useMemo, useReducer, useRef, useSyncExternalStore } from "react";
import { kvStorage } from "./storage";

/**
 * spaceId -> the last message position this person has seen. Saved on the device, and shared with their
 * other devices through the inbox socket (their UserHub keeps the furthest position for each space).
 */
let read: Record<string, number> = {};
let owner = "";
/** Saved positions have loaded for `owner`; until then nothing starts counting. */
let ready = false;
/** The server's positions have arrived, so a space with none there really is new to this person. */
let synced = false;
/** Positions read here that the server hasn't been told about yet. Saved too, so a restart keeps them. */
let unsent: ReadPositions = {};
/** The hub takes this many positions per message. */
const CHUNK = 200;
/** Positions are gathered for this long and sent together, so scrolling a busy chat sends about one a second. */
const SEND_AFTER_MS = 1000;
let timer: ReturnType<typeof setTimeout> | null = null;
type ReadMessage = Extract<InboxClientMessage, { t: "read" }>;
let sender: ((msg: ReadMessage) => boolean) | null = null;
const listeners = new Set<() => void>();
const key = (userId: string) => `read:${userId}`;
const unsentKey = (userId: string) => `read-unsent:${userId}`;

function emit() {
  read = { ...read };
  for (const l of listeners) l();
}

async function load(userId: string) {
  if (owner === userId) return;
  owner = userId;
  ready = false;
  synced = false;
  read = {};
  unsent = {};
  sender = null;
  stopTimer();
  // What was saved wins over anything marked while it loaded, unless the mark is newer.
  const restore = async (k: string, into: Record<string, number>) => {
    try {
      const saved = await kvStorage.get(k);
      if (!saved || owner !== userId) return;
      for (const [id, seq] of Object.entries(JSON.parse(saved) as Record<string, number>))
        into[id] = Math.max(seq, into[id] ?? -1);
    } catch {
      // A damaged value: start fresh.
    }
  };
  await restore(key(userId), read);
  await restore(unsentKey(userId), unsent);
  if (owner !== userId) return;
  ready = true;
  // Keep anything that arrived while loading, and send what an earlier run couldn't.
  save();
  flush();
  emit();
}

/** Nothing is written until the saved copy has loaded, so a half-empty copy can't replace it. */
function save() {
  if (!owner || !ready) return;
  void kvStorage.set(key(owner), JSON.stringify(read));
  void kvStorage.set(unsentKey(owner), JSON.stringify(unsent));
}

/** The newest message position in a space that someone else wrote (blocked people don't count). */
export function latestFromOthers(
  view: SpaceState | undefined,
  userId: string,
  blocked: ReadonlySet<string>,
): number {
  if (!view) return 0;
  for (let i = view.messages.length - 1; i >= 0; i--) {
    const m = view.messages[i]!;
    if (m.authorId !== userId && !blocked.has(m.authorId)) return m.seq;
  }
  return 0;
}

/**
 * Whether a space has something new. A space this device has never read starts as read up to now, so
 * old history doesn't light up every space at once.
 */
export function isUnread(
  lastRead: number | undefined,
  view: SpaceState | undefined,
  userId: string,
  blocked: ReadonlySet<string>,
): boolean {
  if (lastRead === undefined) return false;
  return latestFromOthers(view, userId, blocked) > lastRead;
}

/** Remember that this person has seen a space up to `seq`, here and on their other devices. */
export function markRead(spaceId: string, seq: number) {
  if ((read[spaceId] ?? -1) >= seq) return;
  read[spaceId] = seq;
  unsent[spaceId] = seq;
  emit();
  save();
  // The first position starts the clock; later ones join the same send, so the last one always goes.
  timer ??= setTimeout(() => flush(), SEND_AFTER_MS);
}

function stopTimer() {
  if (timer) clearTimeout(timer);
  timer = null;
}

/** Send what's waiting, a chunk at a time. Whatever doesn't go waits for the next open. */
function flush(all = false) {
  stopTimer();
  const before = Object.keys(unsent).length;
  while (sender) {
    const batch = Object.entries(unsent).slice(0, CHUNK);
    if (batch.length === 0 && !all) break;
    if (!sender({ t: "read", reads: Object.fromEntries(batch), ...(all ? { all } : {}) })) break;
    for (const [id, seq] of batch) if (unsent[id] === seq) delete unsent[id];
    all = false;
  }
  if (Object.keys(unsent).length !== before) save();
}

/**
 * The inbox socket opened: send what was read while it was closed, and ask for every saved position.
 * Only positions this person actually read are sent, never the "start from now" ones below, so a new
 * device can't clear a dot another device still shows.
 */
export function connectReads(userId: string, send: (msg: ReadMessage) => boolean) {
  void load(userId);
  sender = send;
  flush(true);
}

/** Positions from the server (all of them, or what another device just read). The furthest wins. */
export function mergeReads(userId: string, reads: ReadPositions, all = false) {
  void load(userId);
  let changed = false;
  for (const [id, seq] of Object.entries(reads))
    if ((read[id] ?? -1) < seq) {
      read[id] = seq;
      changed = true;
    }
  if (all) synced = true;
  if (changed) save();
  emit();
}

/** Start counting from now for spaces this person hasn't read anywhere yet. */
export function startReading(spaceId: string, seq: number) {
  if (read[spaceId] !== undefined || !owner || !ready || !synced) return;
  read[spaceId] = seq;
  emit();
  save();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useReadPositions(userId: string): Record<string, number> {
  useEffect(() => {
    if (userId) void load(userId);
    else stopTimer();
  }, [userId]);
  return useSyncExternalStore(
    subscribe,
    () => read,
    () => read,
  );
}

/** Which of these spaces have something new. Spaces seen for the first time start as read. */
export function useUnread(
  ids: readonly string[],
  views: Record<string, SpaceState | undefined>,
  userId: string,
  blocked: ReadonlySet<string>,
  /** False while we don't know who is blocked: nothing counts as new, and no space is marked as read from now. */
  known = true,
): ReadonlySet<string> {
  const positions = useReadPositions(userId);
  useEffect(() => {
    if (!known || owner !== userId || !ready || !synced) return;
    for (const id of ids) {
      const v = views[id];
      if (v && v.seq > 0 && positions[id] === undefined)
        startReading(id, latestFromOthers(v, userId, blocked));
    }
  }, [ids, views, userId, blocked, positions, known]);
  if (!known) return new Set();
  return new Set(ids.filter((id) => isUnread(positions[id], views[id], userId, blocked)));
}

/** The read position a space had when it was opened, whether it has been taken yet, and when that was. */
export type OpenedAt = { spaceId: string; settled: boolean; at: number | undefined; since: number };

/**
 * Take the saved position once, the first moment the space has loaded and the saved positions have too.
 * Marking the space read afterwards doesn't change it, so the "new messages" line holds its place while the
 * chat is open. A different space starts again.
 */
export function captureOpenedAt(
  prev: OpenedAt | undefined,
  spaceId: string,
  ready: boolean,
  position: number | undefined,
  now = Date.now(),
): OpenedAt {
  const cur = prev?.spaceId === spaceId ? prev : { spaceId, settled: false, at: undefined, since: now };
  if (cur.settled || !ready) return cur;
  return { ...cur, settled: true, at: position };
}

/**
 * Back in view after time away (another tab, a hidden window, the phone app in the background), with lines from
 * others that came meanwhile and were not read: the new-messages line goes before them, as if the space was opened
 * now. Nothing new: it stays where it was.
 */
export function cameBack(
  prev: OpenedAt,
  position: number | undefined,
  newest: number,
  now = Date.now(),
): OpenedAt {
  if (!prev.settled || (position ?? -1) >= newest) return prev;
  return { spaceId: prev.spaceId, settled: true, at: position, since: now };
}

/**
 * Whether an open space may be marked read now: only while the person can see it, not while lines missed while away
 * may still be arriving (`returning`), and once the position at opening and who is blocked are known (the lines of
 * people not yet known to be blocked would be marked as read too).
 */
export function mayMarkRead(o: {
  inView: boolean;
  returning?: boolean;
  loaded: boolean;
  settled: boolean;
  blocksKnown: boolean;
}) {
  return o.inView && !o.returning && o.loaded && o.settled && o.blocksKnown;
}

/**
 * How far an open chat in view has been seen: everything the device has from the room, so a reaction that came after
 * the last line counts as seen too and is not told on the person's other devices. The last line is kept when it is
 * newer (one of their own, not sent yet). Only lines from others feed the dots, so they show the same.
 */
export function chatReadTo(lastLine: number, confirmed: number): number {
  return Math.max(lastLine, confirmed);
}

/**
 * After coming back, lines that arrive this long, or until the space has caught up after being behind, came while
 * away. On a phone they arrive a moment after the app is in front, when the socket finds it was cut.
 */
export const RETURN_MS = 2000;

/** An open space as it is followed: the position at opening, whether it is out of view, and a return under way. */
export type Reading = {
  opened: OpenedAt;
  away: boolean;
  /** Back in view since `at`. `behind`: the space said it was not caught up since. `newest`: looked at up to.
   * `over`: the wait was timed and is over, whatever the clock says. */
  back?: { at: number; behind: boolean; newest: number; over?: boolean };
};

/**
 * One step of following an open space. Out of view, it is away. Back in view, lines from others that arrive while it
 * catches up (until it is caught up after being behind, or `RETURN_MS` when it never was) get the new-messages line
 * before them, and nothing is marked read meanwhile. Lines that arrive after that, while the person looks, don't.
 */
export function follow(
  prev: Reading | undefined,
  i: {
    spaceId: string;
    ready: boolean;
    position: number | undefined;
    inView: boolean;
    newest: number;
    caughtUp: boolean;
    now: number;
  },
): Reading {
  const same = prev?.opened.spaceId === i.spaceId ? prev : undefined;
  const opened = captureOpenedAt(same?.opened, i.spaceId, i.ready, i.position, i.now);
  if (!i.inView) return { opened, away: true };
  let back = same?.away ? { at: i.now, behind: false, newest: -1 } : same?.back;
  if (!back) return { opened, away: false };
  let next = opened;
  if (i.newest > back.newest) {
    next = cameBack(opened, i.position, i.newest, i.now);
    back = { ...back, newest: i.newest };
  }
  back = { ...back, behind: back.behind || !i.caughtUp };
  const done = i.caughtUp && (back.behind || back.over || i.now - back.at >= RETURN_MS);
  return { opened: next, away: false, ...(done ? {} : { back }) };
}

/**
 * Where this person had read to when they opened the space (`at`, undefined for a space they never read),
 * and whether that is known yet (`settled`). Mark the space read only once it is, and not while `returning`.
 * `inView` (seen and in front), `newest` (the newest line from others) and `caughtUp` (the space has all the room
 * has): coming back to the space after time away moves the position to what was read then (`follow`).
 */
export function useReadAtOpen(
  spaceId: string,
  userId: string,
  loaded: boolean,
  inView = true,
  newest = 0,
  caughtUp = true,
) {
  const positions = useReadPositions(userId);
  const state = useRef<Reading | undefined>(undefined);
  const [, again] = useReducer((n: number) => n + 1, 0);
  state.current = follow(state.current, {
    spaceId,
    ready: loaded && owner === userId && ready,
    position: positions[spaceId],
    inView,
    newest,
    caughtUp,
    now: Date.now(),
  });
  const { opened, back } = state.current;
  // The timer itself ends the wait after coming back. The clock may have been set back, or the timer be a little early.
  const waiting = back && caughtUp && !back.behind ? back.at : undefined;
  useEffect(() => {
    if (waiting === undefined) return;
    const t = setTimeout(() => {
      const cur = state.current;
      if (cur?.back) state.current = { ...cur, back: { ...cur.back, over: true } };
      again();
    }, RETURN_MS);
    return () => clearTimeout(t);
  }, [waiting]);
  const returning = back !== undefined;
  return useMemo(() => ({ ...opened, returning }), [opened, returning]);
}
