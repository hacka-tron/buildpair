import type { Item, Member, Message, SpaceColor, SpaceEvent, UserId } from "@buildpair/protocol";
import { nextRepeat } from "./habits";

export interface SpaceState {
  /** Sequence number of the last event applied. */
  seq: number;
  name: string;
  purpose: string;
  /** Picked by the owner; null means the automatic color. */
  color: SpaceColor | null;
  members: Record<UserId, Member>;
  /** userId -> the name of someone who left or was removed, so their old messages still say who wrote them. */
  former: Record<UserId, string>;
  items: Record<string, Item>;
  /** Chat log in sequence order. */
  messages: Message[];
  /** messageId -> emoji -> user IDs who reacted. */
  reactions: Record<string, Record<string, UserId[]>>;
  /**
   * itemId -> the day ticked (or "wont") -> the chat line that tick posted (its command ID), so taking the
   * tick back removes exactly that line.
   */
  tickLines: Record<string, Record<string, string>>;
  /** itemId -> the day a repeating to-do was ticked -> the date it had before, so Undo can put it back. */
  rolledFrom: Record<string, Record<string, string>>;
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
    members: {},
    former: {},
    items: {},
    messages: [],
    reactions: {},
    tickLines: {},
    rolledFrom: {},
    endings: {},
    undone: {},
  };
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
      const { name, purpose, color } = event.payload.changes;
      if (name !== undefined) next.name = name;
      if (purpose !== undefined) next.purpose = purpose;
      if (color !== undefined) next.color = color;
      break;
    }
    case "member.joined":
      next.members = { ...state.members, [event.payload.member.userId]: event.payload.member };
      next.former = withoutKey(state.former, event.payload.member.userId);
      break;
    case "member.removed": {
      const { [event.payload.userId]: _, ...members } = state.members;
      next.members = members;
      const left = state.members[event.payload.userId];
      if (left) next.former = { ...state.former, [left.userId]: left.name };
      // Their ending goes with them, and so do nudges to them, which would have no name to show.
      next.endings = withoutKey(state.endings, event.payload.userId);
      next.messages = withoutNudgesTo(state.messages, event.payload.userId);
      break;
    }
    case "member.erased": {
      const gone = event.payload.userId;
      const { [gone]: _, ...members } = state.members;
      next.members = members;
      next.former = withoutKey(state.former, gone);
      next.endings = withoutKey(state.endings, gone);
      next.undone = Object.fromEntries(Object.entries(state.undone).filter(([k]) => k !== gone));
      next.items = Object.fromEntries(Object.entries(state.items).filter(([, i]) => i.ownerId !== gone));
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
      break;
    }
    case "item.created":
      next.items = { ...state.items, [event.payload.item.id]: normalizeItem(event.payload.item) };
      break;
    case "item.edited": {
      const item = state.items[event.payload.itemId];
      if (item) next.items = { ...state.items, [item.id]: { ...item, ...event.payload.changes } };
      break;
    }
    case "item.visibility": {
      const { itemIds, visibility, items, messages, reactions } = event.payload;
      const nextItems = { ...state.items };
      for (const id of itemIds) {
        const item = nextItems[id];
        if (item) nextItems[id] = { ...item, visibility };
      }
      // Going shared: members who never had these items get them, with their chat lines and reactions.
      for (const item of items) nextItems[item.id] = normalizeItem(item);
      next.items = nextItems;
      const known = new Set(state.messages.map((m) => m.id));
      const added = messages.filter((m) => !known.has(m.id));
      if (added.length) next.messages = [...state.messages, ...added].sort((a, b) => a.seq - b.seq);
      if (Object.keys(reactions).length) next.reactions = { ...state.reactions, ...reactions };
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
      // A private item's lines leave with it, as they do from the log.
      if (event.payload.visibility === "owner") {
        next.messages = state.messages.filter((m) => !m.itemId || !gone.has(m.itemId));
        const kept = new Set(next.messages.map((m) => m.id));
        next.reactions = Object.fromEntries(Object.entries(state.reactions).filter(([id]) => kept.has(id)));
      }
      break;
    }
    case "item.arrived": {
      const items = { ...state.items };
      for (const item of event.payload.items) items[item.id] = normalizeItem(item);
      next.items = items;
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
        const from = item.dueOn > on ? item.dueOn : on;
        updated = { ...item, doneOn: ticks, dueOn: nextRepeat(item.repeat, from, item.dueOn) };
        next.rolledFrom = {
          ...state.rolledFrom,
          [item.id]: { ...state.rolledFrom[item.id], [on]: item.dueOn },
        };
      } else updated = { ...item, status: "done", doneOn: [on] };
      next.items = { ...state.items, [item.id]: updated };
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
        next.items = { ...state.items, [item.id]: skipped };
      }
      break;
    }
    case "item.wont": {
      const item = state.items[event.payload.itemId];
      if (item) next.items = { ...state.items, [item.id]: { ...item, status: "wont" } };
      if (item && event.commandId) next.tickLines = withLine(state, item.id, "wont", event.commandId);
      break;
    }
    case "item.reopened": {
      const item = state.items[event.payload.itemId];
      if (item) {
        // "Won't do" opens again (a habit keeps its ticks); otherwise the tick for that day goes.
        const wont = item.status === "wont";
        const on = event.payload.on;
        // A repeating to-do goes back to the date it had before that tick.
        const back = state.rolledFrom[item.id]?.[on];
        const reopened: Item = wont
          ? { ...item, status: "open" }
          : item.kind === "habit"
            ? { ...item, doneOn: item.doneOn.filter((d) => d !== on) }
            : item.repeat
              ? { ...item, doneOn: item.doneOn.filter((d) => d !== on), dueOn: back ?? item.dueOn }
              : { ...item, status: "open", doneOn: [] };
        next.items = { ...state.items, [item.id]: reopened };
        const { [wont ? "wont" : event.payload.on]: _, ...rest } = state.tickLines[item.id] ?? {};
        next.tickLines = { ...state.tickLines, [item.id]: rest };
      }
      const line = event.payload.messageId;
      if (line) {
        next.messages = state.messages.filter((m) => m.id !== line);
        const { [line]: _, ...reactions } = state.reactions;
        next.reactions = reactions;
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
      // A private item's lines go with it, as they do from the log.
      if (event.payload.visibility === "owner") {
        next.messages = state.messages.filter((m) => !m.itemId || !gone.has(m.itemId));
        const kept = new Set(next.messages.map((m) => m.id));
        next.reactions = Object.fromEntries(Object.entries(state.reactions).filter(([id]) => kept.has(id)));
      }
      break;
    }
    case "message.posted":
      next.messages = [...state.messages, { ...event.payload.message, seq: event.seq }];
      break;
    case "nudge.undone": {
      next.messages = state.messages.filter((m) => m.id !== event.payload.messageId);
      const hourAgo = Date.parse(event.at) - 3_600_000;
      const kept = (state.undone[event.actorId] ?? []).filter((t) => Date.parse(t) > hourAgo);
      next.undone = { ...state.undone, [event.actorId]: [...kept, event.at] };
      const { [event.payload.messageId]: _, ...reactions } = state.reactions;
      next.reactions = reactions;
      break;
    }
    case "nudge.ending": {
      const { text } = event.payload;
      next.endings = text
        ? { ...state.endings, [event.actorId]: text }
        : withoutKey(state.endings, event.actorId);
      break;
    }
    case "reaction.toggled": {
      const { messageId, emoji, userId, on } = event.payload;
      const forMessage = { ...(state.reactions[messageId] ?? {}) };
      const users = (forMessage[emoji] ?? []).filter((u) => u !== userId);
      if (on) users.push(userId);
      if (users.length) forMessage[emoji] = users;
      else delete forMessage[emoji];
      next.reactions = { ...state.reactions, [messageId]: forMessage };
      break;
    }
  }
  return next;
}

const withoutKey = (record: Record<string, string>, key: string) =>
  Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

const withoutNudgesTo = (messages: Message[], userId: UserId) =>
  messages.filter((m) => !(m.kind === "nudge" && m.targetId === userId));

function withLine(state: SpaceState, itemId: string, day: string, line: string) {
  return { ...state.tickLines, [itemId]: { ...state.tickLines[itemId], [day]: line } };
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

/** The same, for a whole saved space. */
export function normalizeSpace(state: SpaceState): SpaceState {
  return {
    ...state,
    color: state.color ?? null,
    former: state.former ?? {},
    tickLines: state.tickLines ?? {},
    rolledFrom: state.rolledFrom ?? {},
    endings: state.endings ?? {},
    undone: state.undone ?? {},
    items: Object.fromEntries(Object.entries(state.items).map(([k, i]) => [k, normalizeItem(i)])),
  };
}

export function applyEvents(state: SpaceState, events: readonly SpaceEvent[]): SpaceState {
  return events.reduce(applyEvent, state);
}

/** Number events in order, continuing from `afterSeq`. Only the space's room calls this for real. */
export function sequence(
  events: readonly import("@buildpair/protocol").UnsequencedEvent[],
  afterSeq: number,
): SpaceEvent[] {
  return events.map((e, i) => ({ ...e, seq: afterSeq + i + 1 }) as SpaceEvent);
}
