import type { SpaceState } from "@buildpair/domain";
import type { InboxClientMessage, InboxMessage, ReadPositions } from "@buildpair/protocol";
import { useEffect, useSyncExternalStore } from "react";
import { isNewInvitation } from "./add-people";
import type { SpaceSummary } from "./api";
import { seenKey, seenUnsentKey } from "./seen-key";
import { kvStorage } from "./storage";
import { type ActivityEntry, activity } from "./supporting";

/**
 * How far this person has looked at Activity: per space the last event number they had seen there, and the time (the
 * server's clock) of the newest join request they had seen. Kept on the device, and shared with their other devices
 * through the inbox socket, where their UserHub keeps the furthest of each. Copied from the read positions in
 * `unread.ts`, down to what is saved and what is sent.
 */
export interface Seen {
  spaces: ReadPositions;
  requests: number | undefined;
}
export interface SeenSnapshot extends Seen {
  /** Saved positions have loaded for this person: until then nothing starts counting. */
  ready: boolean;
  /** The server's positions have arrived, so a space with none there really is new to this person. */
  synced: boolean;
}

type Message = Extract<InboxClientMessage, { t: "seen" }>;
let owner = "";
let ready = false;
let synced = false;
let spaces: ReadPositions = {};
let requests: number | undefined;
/** Seen here that the server hasn't been told about yet. Saved too, so a restart keeps it. */
let unsent: Seen = { spaces: {}, requests: undefined };
let sender: ((msg: Message) => boolean) | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let snapshot: SeenSnapshot = { spaces: {}, requests: undefined, ready: false, synced: false };
const listeners = new Set<() => void>();
/** The hub takes this many spaces per message. */
const CHUNK = 200;
/** What is seen is gathered for this long and sent together, so a busy space doesn't send a message per event. */
const SEND_AFTER_MS = 1000;

function emit() {
  snapshot = { spaces: { ...spaces }, requests, ready, synced };
  for (const l of listeners) l();
}

const encode = (s: Seen) =>
  JSON.stringify({ spaces: s.spaces, ...(s.requests === undefined ? {} : { requests: s.requests }) });

function decode(text: string): Seen {
  const v = JSON.parse(text) as { spaces?: ReadPositions; requests?: number };
  return { spaces: v.spaces ?? {}, requests: typeof v.requests === "number" ? v.requests : undefined };
}

async function load(userId: string) {
  if (owner === userId) return;
  owner = userId;
  ready = false;
  synced = false;
  spaces = {};
  requests = undefined;
  unsent = { spaces: {}, requests: undefined };
  sender = null;
  stopTimer();
  const restore = async (k: string, into: Seen) => {
    try {
      const saved = await kvStorage.get(k);
      if (!saved || owner !== userId) return;
      const got = decode(saved);
      for (const [id, seq] of Object.entries(got.spaces))
        into.spaces[id] = Math.max(seq, into.spaces[id] ?? -1);
      if (got.requests !== undefined) into.requests = Math.max(got.requests, into.requests ?? -1);
    } catch {
      // A damaged value: start fresh.
    }
  };
  const mine: Seen = { spaces, requests: undefined };
  await restore(seenKey(userId), mine);
  const waiting: Seen = { spaces: unsent.spaces, requests: undefined };
  await restore(seenUnsentKey(userId), waiting);
  if (owner !== userId) return;
  // Anything that arrived while loading stays, unless what was saved is further on.
  spaces = mine.spaces;
  requests = mine.requests === undefined ? requests : Math.max(mine.requests, requests ?? -1);
  unsent = {
    spaces: waiting.spaces,
    requests:
      waiting.requests === undefined ? unsent.requests : Math.max(waiting.requests, unsent.requests ?? -1),
  };
  ready = true;
  save();
  flush();
  emit();
}

/** Nothing is written until the saved copy has loaded, so a half-empty copy can't replace it. */
function save() {
  if (!owner || !ready) return;
  void kvStorage.set(seenKey(owner), encode({ spaces, requests }));
  void kvStorage.set(seenUnsentKey(owner), encode(unsent));
}

function stopTimer() {
  if (timer) clearTimeout(timer);
  timer = null;
}

/** Send what's waiting, a chunk at a time. Whatever doesn't go waits for the next open. */
function flush(all = false) {
  stopTimer();
  const before = Object.keys(unsent.spaces).length + (unsent.requests === undefined ? 0 : 1);
  while (sender) {
    const batch = Object.entries(unsent.spaces).slice(0, CHUNK);
    const withRequests = unsent.requests;
    if (batch.length === 0 && withRequests === undefined && !all) break;
    const msg: Message = {
      t: "seen",
      spaces: Object.fromEntries(batch),
      ...(withRequests === undefined ? {} : { requests: withRequests }),
      ...(all ? { all } : {}),
    };
    if (!sender(msg)) break;
    for (const [id, seq] of batch) if (unsent.spaces[id] === seq) delete unsent.spaces[id];
    if (unsent.requests === withRequests) unsent.requests = undefined;
    all = false;
  }
  const after = Object.keys(unsent.spaces).length + (unsent.requests === undefined ? 0 : 1);
  if (after !== before) save();
}

/**
 * The inbox socket opened: send what was seen while it was closed, and ask for everything saved. Only what this
 * person actually saw is sent, never the "start from now" positions below, so a new device can't clear a dot
 * another device still shows.
 */
export function connectSeen(userId: string, send: (msg: Message) => boolean) {
  void load(userId);
  sender = send;
  flush(true);
}

/** Positions from the server (all of them, or what another device just saw). The furthest wins. */
export function mergeSeen(userId: string, msg: Extract<InboxMessage, { t: "seen" }>) {
  void load(userId);
  let changed = false;
  for (const [id, seq] of Object.entries(msg.spaces))
    if ((spaces[id] ?? -1) < seq) {
      spaces[id] = seq;
      changed = true;
    }
  if (msg.requests !== undefined && (requests ?? -1) < msg.requests) {
    requests = msg.requests;
    changed = true;
  }
  if (msg.all) synced = true;
  if (changed) save();
  emit();
}

/** Sign-out, or someone else is here now: forget everything in memory. What was saved is cleared by `clearCopies`. */
export function resetSeen() {
  owner = "";
  ready = false;
  synced = false;
  spaces = {};
  requests = undefined;
  unsent = { spaces: {}, requests: undefined };
  sender = null;
  stopTimer();
  emit();
}

/** Remember that this person has seen these spaces up to these positions (and join requests up to `at`), here and elsewhere. */
export function markSeen(positions: ReadPositions, at: number | undefined) {
  if (!owner || !ready) return;
  let changed = false;
  for (const [id, seq] of Object.entries(positions))
    if ((spaces[id] ?? -1) < seq) {
      spaces[id] = seq;
      unsent.spaces[id] = seq;
      changed = true;
    }
  if (at !== undefined && (requests ?? -1) < at) {
    requests = at;
    unsent.requests = at;
    changed = true;
  }
  if (!changed) return;
  emit();
  save();
  // The first change starts the clock; later ones join the same send, so the last one always goes.
  timer ??= setTimeout(() => flush(), SEND_AFTER_MS);
}

/** Start counting from now for what this person has seen nowhere yet. Not sent: it isn't something they saw. */
function startFromNow(positions: ReadPositions, at: number | undefined) {
  if (!owner || !ready || !synced) return;
  let changed = false;
  for (const [id, seq] of Object.entries(positions))
    if (spaces[id] === undefined) {
      spaces[id] = seq;
      changed = true;
    }
  if (at !== undefined && requests === undefined) {
    requests = at;
    changed = true;
  }
  if (!changed) return;
  emit();
  save();
}

const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};
const current = () => snapshot;

export function useSeen(userId: string): SeenSnapshot {
  useEffect(() => {
    if (userId) void load(userId);
  }, [userId]);
  const s = useSyncExternalStore(subscribe, current, current);
  return owner === userId ? s : { spaces: {}, requests: undefined, ready: false, synced: false };
}

/**
 * The newest join request waiting in a space of yours, in server milliseconds (0 when none), and the last event
 * number the room has confirmed in each space that has caught up (`confirmed`, from `useConfirmedSeqs`). Never a
 * number from the view on screen: it counts this device's own waiting changes, which the room may number
 * differently, so a reaction it gives one of those numbers would be taken as seen.
 */
export function positionsNow(
  list: readonly SpaceSummary[],
  confirmed: Record<string, number>,
): { positions: ReadPositions; requestsAt: number } {
  const positions: ReadPositions = {};
  for (const s of list) if ((confirmed[s.id] ?? 0) > 0) positions[s.id] = confirmed[s.id]!;
  let requestsAt = 0;
  for (const s of list)
    if (s.role === "owner" && (s.requests ?? 0) > 0)
      requestsAt = Math.max(requestsAt, s.newestRequestAt ?? 0);
  return { positions, requestsAt };
}

/** Whether an entry came after this person last looked. With nothing known to compare against, it did not. */
export function isNewEntry(e: ActivityEntry, seen: Seen): boolean {
  if (e.kind === "requests") return seen.requests !== undefined && e.newestAt > seen.requests;
  const at = seen.spaces[e.spaceId];
  return at !== undefined && e.newestSeq > at;
}

/**
 * Whether anything in Activity is new: the dot on the bell. Spaces and join requests seen nowhere yet start as
 * seen, so an old account isn't greeted by a wall of "New". `known` is false while we don't know who is blocked:
 * nothing counts, and nothing starts counting.
 */
export function useNewActivity(
  list: readonly SpaceSummary[] | null,
  views: Record<string, SpaceState | undefined>,
  confirmed: Record<string, number>,
  userId: string,
  blocked: ReadonlySet<string>,
  known = true,
  /** When the newest invitation waiting for this person was sent (0 with none). It counts as a join request does. */
  invitedAt = 0,
): boolean {
  const seen = useSeen(userId);
  useEffect(() => {
    if (!known || !list || !seen.ready || !seen.synced) return;
    const { positions, requestsAt } = positionsNow(list, confirmed);
    startFromNow(positions, requestsAt);
  }, [known, list, confirmed, seen.ready, seen.synced]);
  if (!known || !list || !seen.ready || !seen.synced) return false;
  // Invitations are never counted as seen from the start: one still waiting for an answer shows until looked at.
  return (
    isNewInvitation(invitedAt, seen.requests) ||
    activity(list, views, userId, blocked).some((e) => isNewEntry(e, seen))
  );
}
