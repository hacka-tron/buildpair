import {
  type Item,
  type Member,
  type Message,
  type SpaceColor,
  type SpaceEvent,
  SpaceSymbol,
  type UserId,
} from "@buildpair/protocol";
import { nextRepeat } from "./habits";

export interface SpaceState {
  /** Sequence number of the last event applied. */
  seq: number;
  name: string;
  purpose: string;
  /** Picked by the owner; null means the automatic color. */
  color: SpaceColor | null;
  /** Picked by the owner; null means the automatic symbol, worked out from the space's ID. */
  symbol: SpaceSymbol | null;
  /** The owner closed it: it can be read, but takes no changes or new people until they bring it back. */
  archived: boolean;
  members: Record<UserId, Member>;
  /** userId -> the name of someone who left or was removed, so their old messages still say who wrote them. */
  former: Record<UserId, string>;
  items: Record<string, Item>;
  /** Chat log in sequence order. */
  messages: Message[];
  /** messageId -> emoji -> user IDs who reacted. */
  reactions: Record<string, Record<string, UserId[]>>;
  /**
   * messageId -> userId -> the sequence number of that person's latest reaction on the message (taking one back
   * after the last was put on removes the entry). Reactions carry no time, so this is what tells a device whether
   * one came after the last time its owner looked at Activity. It follows `reactions` everywhere: it is dropped
   * with the message, with the person, and when the item goes private. A copy saved before it existed has none, and
   * a reaction with no entry counts as already seen.
   */
  reactedSeq: Record<string, Record<UserId, number>>;
  /**
   * itemId -> the day ticked (or "wont") -> the chat line that tick posted (its command ID), so taking the
   * tick back removes exactly that line.
   */
  tickLines: Record<string, Record<string, string>>;
  /** itemId -> the day a repeating to-do was ticked -> the date it had before, so Undo can put it back. */
  rolledFrom: Record<string, Record<string, string>>;
  /**
   * itemId -> the day skipped -> what Undo needs: the due date before the skip and after it (Undo only works
   * while the item still has the later one) and the chat line the skip posted (its command ID).
   */
  skippedFrom: Record<
    string,
    Record<string, { from: string | null; to: string | null; line: string | null }>
  >;
  /** userId -> the ending they set for nudges to them in this space (no entry: none). */
  endings: Record<UserId, string>;
  /**
   * userId -> when they took back a nudge in the last hour. Only so that nudge and undo in a loop still hits
   * the hourly limit. Older entries are dropped as new ones arrive.
   */
  undone: Record<UserId, string[]>;
}

export function emptySpace(): SpaceState {
  return {
    seq: 0,
    name: "",
    purpose: "",
    color: null,
    symbol: null,
    archived: false,
    members: {},
    former: {},
    items: {},
    messages: [],
    reactions: {},
    reactedSeq: {},
    tickLines: {},
    rolledFrom: {},
    skippedFrom: {},
    endings: {},
    undone: {},
  };
}

/**
 * The collections the running `applyEvents` has made itself. Only these may be changed in place: nobody else
 * can hold them yet, because every state in between is thrown away. Outside `applyEvents` it is unset and the
 * helpers below always copy, so `applyEvent` alone never changes anything it is given.
 */
let mine: WeakSet<object> | undefined;

const own = <T extends object>(x: T): T => {
  mine?.add(x);
  return x;
};

/** `{ ...rec, [key]: value }`, but in place when the collection is ours. */
function setKey<T>(rec: Record<string, T> | undefined, key: string, value: T): Record<string, T> {
  if (rec && mine?.has(rec)) {
    rec[key] = value;
    return rec;
  }
  return own({ ...rec, [key]: value });
}

/** `[...list, item]`, but in place when the list is ours. */
function append<T>(list: T[], item: T): T[] {
  if (mine?.has(list)) {
    list.push(item);
    return list;
  }
  return own([...list, item]);
}

/** The record without `key` (the same record when it has none), changed in place when it is ours. */
function dropKey<T>(rec: Record<string, T>, key: string): Record<string, T> {
  if (!(key in rec)) return rec;
  if (mine?.has(rec)) {
    delete rec[key];
    return rec;
  }
  const { [key]: _, ...rest } = rec;
  return own(rest);
}

/** The list without the entries with this ID (the same list when none has it). */
function dropLine(list: Message[], id: string): Message[] {
  const at = list.findIndex((m) => m.id === id);
  if (at < 0) return list;
  if (mine?.has(list)) {
    let w = at;
    for (let i = at + 1; i < list.length; i++) if (list[i]!.id !== id) list[w++] = list[i]!;
    list.length = w;
    return list;
  }
  return own(list.filter((m) => m.id !== id));
}

/**
 * Apply one numbered event. Pure: returns a new state and never mutates the input.
 * Events must arrive in sequence order; anything at or below the current seq is ignored,
 * which makes replays after a reconnect harmless.
 */
export function applyEvent(state: SpaceState, event: SpaceEvent): SpaceState {
  if (event.seq <= state.seq) return state;
  const next: SpaceState = { ...state, seq: event.seq };
  switch (event.type) {
    case "space.created":
      next.name = event.payload.name;
      next.purpose = event.payload.purpose;
      break;
    case "space.edited": {
      const { name, purpose, color, symbol } = event.payload.changes;
      if (name !== undefined) next.name = name;
      if (purpose !== undefined) next.purpose = purpose;
      if (color !== undefined) next.color = color;
      // The room reads its log as stored, so an unknown symbol becomes automatic here, as in a saved copy.
      if (symbol !== undefined) next.symbol = readSymbol(symbol);
      break;
    }
    case "space.archived":
      next.archived = event.payload.archived;
      break;
    case "member.joined":
      next.members = setKey(state.members, event.payload.member.userId, event.payload.member);
      next.former = dropKey(state.former, event.payload.member.userId);
      break;
    case "member.removed": {
      const { [event.payload.userId]: _, ...members } = state.members;
      next.members = members;
      const left = state.members[event.payload.userId];
      if (left) next.former = setKey(state.former, left.userId, left.name);
      // Their ending goes with them, and so do nudges to them, which would have no name to show.
      next.endings = dropKey(state.endings, event.payload.userId);
      next.messages = withoutNudgesTo(state.messages, event.payload.userId);
      break;
    }
    case "member.erased": {
      const gone = event.payload.userId;
      const { [gone]: _, ...members } = state.members;
      next.members = members;
      next.former = dropKey(state.former, gone);
      next.endings = dropKey(state.endings, gone);
      next.undone = Object.fromEntries(Object.entries(state.undone).filter(([k]) => k !== gone));
      next.items = Object.fromEntries(Object.entries(state.items).filter(([, i]) => i.ownerId !== gone));
      dropRecords(
        next,
        new Set(
          Object.values(state.items)
            .filter((i) => i.ownerId === gone)
            .map((i) => i.id),
        ),
      );
      next.messages = withoutNudgesTo(
        state.messages.filter((m) => m.authorId !== gone),
        gone,
      );
      // Their reactions go, and so do reactions on their messages.
      const kept = new Set(next.messages.map((m) => m.id));
      next.reactions = Object.fromEntries(
        Object.entries(state.reactions)
          .filter(([messageId]) => kept.has(messageId))
          .map(([messageId, byEmoji]) => [
            messageId,
            Object.fromEntries(
              Object.entries(byEmoji)
                .map(([emoji, users]) => [emoji, users.filter((u) => u !== gone)] as const)
                .filter(([, users]) => users.length > 0),
            ),
          ]),
      );
      next.reactedSeq = onlyMessages(withoutPerson(state.reactedSeq, gone), kept);
      break;
    }
    case "item.created":
      next.items = setKey(state.items, event.payload.item.id, normalizeItem(event.payload.item));
      break;
    case "item.edited": {
      const item = state.items[event.payload.itemId];
      if (item) next.items = setKey(state.items, item.id, { ...item, ...event.payload.changes });
      break;
    }
    case "item.visibility": {
      const { itemIds, visibility, items, messages, reactions } = event.payload;
      let nextItems = state.items;
      for (const id of itemIds) {
        const item = nextItems[id];
        if (item) nextItems = setKey(nextItems, id, { ...item, visibility });
      }
      // Going shared: members who never had these items get them, with their chat lines and reactions.
      for (const item of items) nextItems = setKey(nextItems, item.id, normalizeItem(item));
      next.items = nextItems;
      for (const item of items) tidyRepeating(next, item.id, event.at);
      if (messages.length) {
        const known = new Set(state.messages.map((m) => m.id));
        const added = messages.filter((m) => !known.has(m.id));
        if (added.length) next.messages = own([...state.messages, ...added].sort((a, b) => a.seq - b.seq));
      }
      for (const [id, byEmoji] of Object.entries(reactions))
        next.reactions = setKey(next.reactions, id, byEmoji);
      break;
    }
    case "item.moved": {
      const gone = new Set(event.payload.itemIds);
      // Someone else's step under a goal that left (older data) stays here, on its own.
      next.items = Object.fromEntries(
        Object.entries(state.items)
          .filter(([id]) => !gone.has(id))
          .map(([id, i]) => [id, i.parentId && gone.has(i.parentId) ? { ...i, parentId: null } : i]),
      );
      dropRecords(next, gone);
      // A private item's lines leave with it, as they do from the log.
      if (event.payload.visibility === "owner") {
        next.messages = state.messages.filter((m) => !m.itemId || !gone.has(m.itemId));
        const kept = new Set(next.messages.map((m) => m.id));
        next.reactions = Object.fromEntries(Object.entries(state.reactions).filter(([id]) => kept.has(id)));
        next.reactedSeq = onlyMessages(state.reactedSeq, kept);
      }
      break;
    }
    case "item.arrived": {
      let items = state.items;
      for (const item of event.payload.items) items = setKey(items, item.id, normalizeItem(item));
      next.items = items;
      for (const item of event.payload.items) tidyRepeating(next, item.id, event.at);
      break;
    }
    case "item.completed": {
      const item = state.items[event.payload.itemId];
      if (!item) break;
      if (event.commandId) next.tickLines = withLine(state, item.id, event.payload.on, event.commandId);
      const on = event.payload.on;
      const ticks = item.doneOn.includes(on) ? item.doneOn : [...item.doneOn, on].sort();
      let updated: Item;
      if (item.kind === "habit") updated = { ...item, doneOn: ticks };
      else if (item.repeat && item.dueOn) {
        // A repeating to-do moves on to its next date after the later of its due day and the tick.
        const newest = item.doneOn.at(-1);
        if (newest && on < newest && item.dueOn > on) {
          // A tick made earlier and arriving late (a phone that was offline): its day is recorded and its
          // line posted, but a later tick has moved the date on already. Unless the date was set back since, then
          // this tick moves it as usual.
          updated = { ...item, doneOn: ticks };
        } else {
          const from = item.dueOn > on ? item.dueOn : on;
          updated = { ...item, doneOn: ticks, dueOn: nextRepeat(item.repeat, from, item.dueOn) };
          next.rolledFrom = setKey(
            state.rolledFrom,
            item.id,
            setKey(state.rolledFrom[item.id], on, item.dueOn),
          );
        }
      } else updated = { ...item, status: "done", doneOn: [on] };
      next.items = setKey(state.items, item.id, updated);
      tidyRepeating(next, item.id, event.at);
      break;
    }
    case "item.skipped": {
      // The reason lives in the chat; the item remembers the day so it isn't skipped twice.
      const item = state.items[event.payload.itemId];
      if (item && !item.skippedOn.includes(event.payload.on)) {
        const skipped = { ...item, skippedOn: [...item.skippedOn, event.payload.on].sort() };
        // Skipping a repeating to-do moves it on to its next date, like ticking it.
        if (item.repeat && item.dueOn) {
          const from = item.dueOn > event.payload.on ? item.dueOn : event.payload.on;
          skipped.dueOn = nextRepeat(item.repeat, from, item.dueOn);
        }
        next.items = setKey(state.items, item.id, skipped);
        // What Undo needs. A habit has no date, so both dates are null.
        const record = { from: item.dueOn, to: skipped.dueOn, line: event.commandId };
        next.skippedFrom = setKey(
          state.skippedFrom,
          item.id,
          setKey(state.skippedFrom[item.id], event.payload.on, record),
        );
        tidyRepeating(next, item.id, event.at);
      }
      break;
    }
    case "item.unskipped": {
      const item = state.items[event.payload.itemId];
      const { on } = event.payload;
      if (item) {
        // The date is in the event (worked out by the room), so a device without its own record of the skip
        // ends up the same as the room.
        next.items = setKey(state.items, item.id, {
          ...item,
          skippedOn: item.skippedOn.filter((d) => d !== on),
          dueOn: event.payload.dueOn,
        });
        next.skippedFrom = narrow(state.skippedFrom, item.id, (d) => d !== on);
      }
      const line = event.payload.messageId;
      if (line) {
        next.messages = dropLine(state.messages, line);
        next.reactions = dropKey(state.reactions, line);
        next.reactedSeq = dropKey(state.reactedSeq ?? {}, line);
      }
      break;
    }
    case "item.wont": {
      const item = state.items[event.payload.itemId];
      if (item) next.items = setKey(state.items, item.id, { ...item, status: "wont" });
      if (item && event.commandId) next.tickLines = withLine(state, item.id, "wont", event.commandId);
      break;
    }
    case "item.reopened": {
      const item = state.items[event.payload.itemId];
      if (item) {
        // "Won't do" opens again (a habit keeps its ticks); otherwise the tick for that day goes.
        const wont = item.status === "wont";
        const on = event.payload.on;
        // A repeating to-do goes back to the date it had before that tick. The event carries the room's date
        // (null: none to give back); only an old event without it falls back to this device's own record.
        const back =
          event.payload.dueOn !== undefined ? event.payload.dueOn : state.rolledFrom[item.id]?.[on];
        const reopened: Item = wont
          ? { ...item, status: "open" }
          : item.kind === "habit"
            ? { ...item, doneOn: item.doneOn.filter((d) => d !== on) }
            : item.repeat
              ? { ...item, doneOn: item.doneOn.filter((d) => d !== on), dueOn: back ?? item.dueOn }
              : { ...item, status: "open", doneOn: [] };
        next.items = setKey(state.items, item.id, reopened);
        const lines = state.tickLines[item.id];
        next.tickLines = setKey(
          state.tickLines,
          item.id,
          lines ? dropKey(lines, wont ? "wont" : event.payload.on) : own({}),
        );
        // The date it went back from has been used.
        if (!wont) next.rolledFrom = narrow(state.rolledFrom, item.id, (d) => d !== on);
        tidyRepeating(next, item.id, event.at);
      }
      const line = event.payload.messageId;
      if (line) {
        next.messages = dropLine(state.messages, line);
        next.reactions = dropKey(state.reactions, line);
        next.reactedSeq = dropKey(state.reactedSeq ?? {}, line);
      }
      break;
    }
    case "item.deleted": {
      const gone = new Set(event.payload.itemIds);
      // Someone else's step under a deleted goal (older data) stays, on its own.
      next.items = Object.fromEntries(
        Object.entries(state.items)
          .filter(([id]) => !gone.has(id))
          .map(([id, i]) => [id, i.parentId && gone.has(i.parentId) ? { ...i, parentId: null } : i]),
      );
      dropRecords(next, gone);
      // A private item's lines go with it, as they do from the log.
      if (event.payload.visibility === "owner") {
        next.messages = state.messages.filter((m) => !m.itemId || !gone.has(m.itemId));
        const kept = new Set(next.messages.map((m) => m.id));
        next.reactions = Object.fromEntries(Object.entries(state.reactions).filter(([id]) => kept.has(id)));
        next.reactedSeq = onlyMessages(state.reactedSeq, kept);
      }
      break;
    }
    case "message.posted":
      next.messages = append(state.messages, { ...event.payload.message, seq: event.seq });
      break;
    case "nudge.undone": {
      next.messages = dropLine(state.messages, event.payload.messageId);
      const hourAgo = Date.parse(event.at) - 3_600_000;
      const kept = (state.undone[event.actorId] ?? []).filter((t) => Date.parse(t) > hourAgo);
      next.undone = setKey(state.undone, event.actorId, [...kept, event.at]);
      next.reactions = dropKey(state.reactions, event.payload.messageId);
      next.reactedSeq = dropKey(state.reactedSeq ?? {}, event.payload.messageId);
      break;
    }
    case "nudge.ending": {
      const { text } = event.payload;
      next.endings = text
        ? setKey(state.endings, event.actorId, text)
        : dropKey(state.endings, event.actorId);
      break;
    }
    case "reaction.toggled": {
      const { messageId, emoji, userId, on } = event.payload;
      const forMessage = { ...(state.reactions[messageId] ?? {}) };
      const users = (forMessage[emoji] ?? []).filter((u) => u !== userId);
      if (on) users.push(userId);
      if (users.length) forMessage[emoji] = users;
      else delete forMessage[emoji];
      next.reactions = setKey(state.reactions, messageId, forMessage);
      // A reaction put on is newer than any seen position before it. Taking one back leaves the entry only while
      // the person still has another reaction on the message.
      const stillReacting = Object.values(forMessage).some((u) => u.includes(userId));
      const byPerson = state.reactedSeq?.[messageId] ?? {};
      if (on) next.reactedSeq = setKey(state.reactedSeq, messageId, { ...byPerson, [userId]: event.seq });
      else if (!stillReacting && userId in byPerson) {
        const { [userId]: _, ...rest } = byPerson;
        next.reactedSeq = Object.keys(rest).length
          ? setKey(state.reactedSeq, messageId, rest)
          : dropKey(state.reactedSeq ?? {}, messageId);
      }
      break;
    }
  }
  return next;
}

/**
 * How many days a repeating to-do keeps its ticks and skips for, counted back from the event that is applied
 * (so a phone that ticked on Monday while offline keeps Monday however late it syncs, and a device whose clock
 * is ahead can't push today's tick out). The latest two are kept whatever their age.
 */
export const KEPT_DAYS = 7;

function keepFrom(at: string): string {
  const d = new Date(at);
  d.setUTCDate(d.getUTCDate() - (KEPT_DAYS - 1));
  return d.toISOString().slice(0, 10);
}

const narrow = <T>(
  all: Record<string, Record<string, T>>,
  id: string,
  keep: (day: string) => boolean,
): Record<string, Record<string, T>> => {
  const now = all[id];
  if (!now) return all;
  const days = Object.keys(now);
  const kept = days.filter(keep);
  if (kept.length === days.length) return all;
  const rest = dropKey(all, id);
  // The entry moves to the end, as it always has.
  return kept.length ? setKey(rest, id, own(Object.fromEntries(kept.map((d) => [d, now[d]!])))) : rest;
};

/**
 * A repeating to-do is read only for its recent tick and skip days (is it done or skipped today, when did it
 * last finish, Undo of today's tick or skip). Older days go, with the records that belong to them. Habits keep
 * their ticks and skips for the week, the streak and the month, and only what Undo of a skip needs is dropped
 * after the same time. One-off to-dos hold a single tick. Changes `s` in place; it is the
 * fresh copy `applyEvent` is building. `at` is the time of the event being applied.
 */
function tidyRepeating(s: SpaceState, id: string, at: string): void {
  const item = s.items[id];
  if (!item || (item.kind !== "habit" && !item.repeat)) return;
  const from = keepFrom(at);
  const recent = (days: string[]) => days.filter((d, i) => d >= from || i >= days.length - 2);
  const skippedOn = recent(item.skippedOn);
  s.skippedFrom = narrow(s.skippedFrom, id, (d) => skippedOn.includes(d));
  if (item.kind === "habit") return;
  const doneOn = recent(item.doneOn);
  if (doneOn.length !== item.doneOn.length || skippedOn.length !== item.skippedOn.length)
    s.items = setKey(s.items, id, { ...item, doneOn, skippedOn });
  s.rolledFrom = narrow(s.rolledFrom, id, (d) => doneOn.includes(d));
  s.tickLines = narrow(s.tickLines, id, (d) => d === "wont" || doneOn.includes(d));
}

/** Items left the space: nothing reads their records. */
function withoutRecords(
  s: Pick<SpaceState, "rolledFrom" | "tickLines" | "skippedFrom">,
  gone: ReadonlySet<string>,
): Pick<SpaceState, "rolledFrom" | "tickLines" | "skippedFrom"> {
  const without = <T>(all: Record<string, T>) =>
    Object.fromEntries(Object.entries(all).filter(([id]) => !gone.has(id)));
  return {
    rolledFrom: without(s.rolledFrom),
    tickLines: without(s.tickLines),
    skippedFrom: without(s.skippedFrom),
  };
}

const dropRecords = (s: SpaceState, gone: ReadonlySet<string>) => Object.assign(s, withoutRecords(s, gone));

const withoutNudgesTo = (messages: Message[], userId: UserId) =>
  messages.filter((m) => !(m.kind === "nudge" && m.targetId === userId));

function withLine(state: SpaceState, itemId: string, day: string, line: string) {
  return setKey(state.tickLines, itemId, setKey(state.tickLines[itemId], day, line));
}

/**
 * Fill fields added after an item was saved, so older items (in the server's log or a device's copy)
 * read like new ones.
 */
export function normalizeItem(item: Item): Item {
  return {
    ...item,
    dueTime: item.dueTime ?? null,
    skippedOn: item.skippedOn ?? [],
    doneOn: item.doneOn ?? [],
    notes: item.notes ?? "",
    repeat: item.repeat ?? null,
  };
}

/** What a saved space holds as its symbol, or null when it holds none or something that is not one. */
function readSymbol(saved: unknown): SpaceSymbol | null {
  const parsed = SpaceSymbol.safeParse(saved);
  return parsed.success ? parsed.data : null;
}

/** Two symbols are the same pick (or both automatic). */
export function sameSymbol(a: SpaceSymbol | null, b: SpaceSymbol | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return a.kind === "icon"
    ? b.kind === "icon" && a.name === b.name
    : b.kind === "emoji" && a.value === b.value;
}

/** The same, for a whole saved space. */
/** The records without the messages that aren't in `kept`. */
function onlyMessages<T>(rec: Record<string, T> | undefined, kept: ReadonlySet<string>): Record<string, T> {
  return Object.fromEntries(Object.entries(rec ?? {}).filter(([id]) => kept.has(id)));
}

/** Per-message records of who reacted, with one person taken out (and messages left with nobody dropped). */
function withoutPerson(
  rec: Record<string, Record<UserId, number>> | undefined,
  gone: UserId,
): Record<string, Record<UserId, number>> {
  return Object.fromEntries(
    Object.entries(rec ?? {})
      .map(([id, by]) => [id, Object.fromEntries(Object.entries(by).filter(([u]) => u !== gone))] as const)
      .filter(([, by]) => Object.keys(by).length > 0),
  );
}

export function normalizeSpace(state: SpaceState): SpaceState {
  const s: SpaceState = {
    ...state,
    color: state.color ?? null,
    symbol: readSymbol(state.symbol),
    archived: state.archived ?? false,
    former: state.former ?? {},
    tickLines: state.tickLines ?? {},
    rolledFrom: state.rolledFrom ?? {},
    skippedFrom: state.skippedFrom ?? {},
    endings: state.endings ?? {},
    undone: state.undone ?? {},
    reactedSeq: state.reactedSeq ?? {},
    items: Object.fromEntries(Object.entries(state.items).map(([k, i]) => [k, normalizeItem(i)])),
  };
  return s;
}

export function applyEvents(state: SpaceState, events: readonly SpaceEvent[]): SpaceState {
  const outer = mine;
  mine = new WeakSet();
  try {
    let s = state;
    for (const e of events) s = applyEvent(s, e);
    return s;
  } finally {
    mine = outer;
  }
}

/** Number events in order, continuing from `afterSeq`. Only the space's room calls this for real. */
export function sequence(
  events: readonly import("@buildpair/protocol").UnsequencedEvent[],
  afterSeq: number,
): SpaceEvent[] {
  return events.map((e, i) => ({ ...e, seq: afterSeq + i + 1 }) as SpaceEvent);
}
