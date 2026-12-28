import {
  type Command,
  type Item,
  isStickerId,
  type Message,
  type Repeat,
  SpaceSymbol,
  type UnsequencedEvent,
  type UserId,
} from "@buildpair/protocol";
import { habitSkips } from "./habits";
import { isTimeZone } from "./reminders";
import { type SpaceState, sameSymbol } from "./state";

export type Decision = { ok: true; events: UnsequencedEvent[] } | { ok: false; reason: string };

/** How long a nudge can be taken back. The app's Undo notice stays as long. */
export const NUDGE_UNDO_MS = 5000;
/**
 * Extra time on top of that, for a slow network. The room judges an undo by its own clock, so a tap at 4.9 s
 * that arrives at 6 s still works.
 */
export const NUDGE_UNDO_GRACE_MS = 3000;
/** The same person can be nudged again after this long. */
export const NUDGE_SAME_PERSON_MS = 10 * 60_000;
/** Nobody sends more than this many nudges in an hour. Ones they took back still count, so nudge and undo in a loop stops too. */
export const NUDGES_PER_HOUR = 5;

/** Why a change to an archived space is turned down. */
export const ARCHIVED = "This space is archived, so it can't be changed. Its owner can bring it back.";

const reject = (reason: string): Decision => ({ ok: false, reason });

/**
 * What still works in an archived space: bringing it back, and the two changes that protect a person,
 * deleting their own item and making it private. Named one by one, so a new command is refused until added.
 */
const worksArchived = (command: Command) =>
  command.type === "space.archive" ||
  command.type === "item.delete" ||
  (command.type === "item.visibility" && command.payload.visibility === "owner");

/** A monthly repeat remembers its day of the month, so a short month doesn't move it for good. */
const withDay = (repeat: Repeat | null, dueOn: string | null | undefined): Repeat | null =>
  repeat?.kind === "month" && !repeat.day && dueOn ? { ...repeat, day: Number(dueOn.slice(8, 10)) } : repeat;

/**
 * Turn a command into the events it produces, or a reason it can't happen.
 * The same function runs on the device (to update the screen at once) and in the space's
 * room on the server (for real), so the two can't disagree about the rules.
 */
export function decide(state: SpaceState, command: Command, actorId: UserId): Decision {
  if (!state.members[actorId]) return reject("You're not a member of this space.");
  if (state.archived && !worksArchived(command)) return reject(ARCHIVED);
  const base = { actorId, commandId: command.id, at: command.at };
  const chat = (
    kind: Message["kind"],
    body: string,
    itemId: string | null,
    messageId = command.id,
    targetId?: UserId,
  ) => ({
    ...base,
    type: "message.posted" as const,
    payload: {
      message: {
        id: messageId,
        seq: 0,
        authorId: actorId,
        kind,
        body,
        itemId,
        ...(targetId ? { targetId } : {}),
        createdAt: command.at,
      },
    },
  });
  const ownItem = (itemId: string): Item | string => {
    const item = state.items[itemId];
    if (!item) return "That item no longer exists.";
    if (item.ownerId !== actorId) return "Only the person who added this item can change it.";
    return item;
  };
  // Items marked "only visible to me" never post to the chat.
  const shared = (item: Item) => item.visibility === "space";

  switch (command.type) {
    case "item.create": {
      const p = command.payload;
      if (state.items[p.itemId]) return reject("An item with this ID already exists.");
      const parent = p.parentId ? state.items[p.parentId] : undefined;
      if (p.parentId) {
        // Steps go one level deep, under your own goal, so a goal and its steps change together.
        if (parent?.kind !== "goal" || parent.parentId || p.kind === "goal")
          return reject("Steps can only be added under a goal.");
        if (parent.ownerId !== actorId)
          return reject("Only the person who added this goal can add steps to it.");
      }
      if (p.kind === "habit" && !p.timesPerWeek) return reject("A habit needs a number of times per week.");
      if (p.dueTime && (p.kind === "habit" || !p.dueOn)) return reject("A time needs a day to go with it.");
      if (p.repeat && p.kind !== "todo")
        return reject("Only to-dos repeat on days. Habits count times a week.");
      if (p.repeat && !p.dueOn) return reject("A repeating to-do needs a first date.");
      const item: Item = {
        id: p.itemId,
        kind: p.kind,
        title: p.title,
        ownerId: actorId,
        parentId: p.parentId,
        // Steps follow their goal, so a private goal never has a shared step.
        visibility: parent?.visibility ?? p.visibility,
        status: "open",
        dueOn: p.kind === "habit" ? null : p.dueOn,
        dueTime: p.kind === "habit" ? null : p.dueTime,
        timesPerWeek: p.kind === "habit" ? p.timesPerWeek : null,
        doneOn: [],
        skippedOn: [],
        notes: p.notes,
        repeat: withDay(p.repeat, p.dueOn),
        createdAt: command.at,
      };
      return { ok: true, events: [{ ...base, type: "item.created", payload: { item } }] };
    }
    case "space.edit": {
      if (state.members[actorId]?.role !== "owner")
        return reject("Only the space's owner can change its details.");
      const asked = command.payload;
      const changes: typeof asked = {};
      if (asked.name !== undefined && asked.name !== state.name) changes.name = asked.name;
      if (asked.purpose !== undefined && asked.purpose !== state.purpose) changes.purpose = asked.purpose;
      if (asked.color !== undefined && asked.color !== state.color) changes.color = asked.color;
      if (asked.symbol !== undefined) {
        // Checked again here, not only by the schema, so no way of sending a command can store anything else.
        // Only the checked fields are copied, so nothing extra is stored.
        let symbol: SpaceSymbol | null = null;
        if (asked.symbol !== null) {
          const checked = SpaceSymbol.safeParse(asked.symbol);
          if (!checked.success) return reject("Pick one of the symbols, or a single emoji.");
          symbol = checked.data;
        }
        if (!sameSymbol(symbol, state.symbol)) changes.symbol = symbol;
      }
      if (Object.keys(changes).length === 0) return { ok: true, events: [] };
      return { ok: true, events: [{ ...base, type: "space.edited", payload: { changes } }] };
    }
    case "space.archive": {
      if (state.members[actorId]?.role !== "owner")
        return reject("Only the space's owner can archive it or bring it back.");
      const { archived } = command.payload;
      if (archived === state.archived) return { ok: true, events: [] };
      return { ok: true, events: [{ ...base, type: "space.archived", payload: { archived } }] };
    }
    case "item.edit": {
      const item = ownItem(command.payload.itemId);
      if (typeof item === "string") return reject(item);
      if (item.status !== "open")
        return reject(
          "This item is finished or marked won't do, so it can't be changed. Add a new one instead.",
        );
      const { itemId: _, ...asked } = command.payload;
      const changes: typeof asked = {};
      if (asked.title !== undefined && asked.title !== item.title) changes.title = asked.title;
      if (asked.notes !== undefined && asked.notes !== item.notes) changes.notes = asked.notes;
      if (asked.repeat !== undefined && JSON.stringify(asked.repeat) !== JSON.stringify(item.repeat)) {
        if (item.kind !== "todo") return reject("Only to-dos repeat on days. Habits count times a week.");
        changes.repeat = withDay(asked.repeat, asked.dueOn ?? item.dueOn);
      }
      if (item.kind === "habit") {
        if (asked.dueOn || asked.dueTime) return reject("Habits repeat, so they don't take a date.");
        if (asked.timesPerWeek !== undefined && asked.timesPerWeek !== item.timesPerWeek)
          changes.timesPerWeek = asked.timesPerWeek;
      } else {
        if (asked.timesPerWeek !== undefined) return reject("Only habits have times per week.");
        if (asked.dueOn !== undefined && asked.dueOn !== item.dueOn) changes.dueOn = asked.dueOn;
        if (asked.dueTime !== undefined && asked.dueTime !== item.dueTime) changes.dueTime = asked.dueTime;
        // Clearing the day clears its time too.
        if (asked.dueOn === null && item.dueTime) changes.dueTime = null;
        const day = changes.dueOn !== undefined ? changes.dueOn : item.dueOn;
        const time = changes.dueTime !== undefined ? changes.dueTime : item.dueTime;
        if (time && !day) return reject("A time needs a day to go with it.");
        const repeat = changes.repeat !== undefined ? changes.repeat : item.repeat;
        if (repeat && !day) return reject("A repeating to-do needs a date.");
        // A new date moves a monthly repeat to that day of the month.
        if (repeat?.kind === "month" && changes.dueOn) {
          const moved = { ...repeat, day: Number(changes.dueOn.slice(8, 10)) };
          if (JSON.stringify(moved) !== JSON.stringify(item.repeat)) changes.repeat = moved;
          else delete changes.repeat;
        }
      }
      if (Object.keys(changes).length === 0) return { ok: true, events: [] };
      return { ok: true, events: [{ ...base, type: "item.edited", payload: { itemId: item.id, changes } }] };
    }
    case "item.visibility": {
      const item = ownItem(command.payload.itemId);
      if (typeof item === "string") return reject(item);
      if (item.parentId) return reject("Steps follow their goal. Change who can see the goal instead.");
      const visibility = command.payload.visibility;
      // Only your own steps: older data may hold someone else's step under your goal.
      const family = [
        item,
        ...Object.values(state.items).filter((i) => i.parentId === item.id && i.ownerId === actorId),
      ];
      const changing = family.filter((i) => i.visibility !== visibility);
      if (changing.length === 0) return { ok: true, events: [] };
      const itemIds = changing.map((i) => i.id);
      const payload = { itemIds, visibility, items: [] as Item[], messages: [] as Message[], reactions: {} };
      if (visibility === "space") {
        // The others never received these items, so the event carries them whole.
        const ids = new Set(itemIds);
        payload.items = changing.map((i) => ({ ...i, visibility }));
        payload.messages = state.messages.filter((m) => m.itemId && ids.has(m.itemId));
        payload.reactions = Object.fromEntries(
          payload.messages.flatMap((m) => (state.reactions[m.id] ? [[m.id, state.reactions[m.id]]] : [])),
        );
      }
      return { ok: true, events: [{ ...base, type: "item.visibility", payload }] };
    }
    case "item.complete": {
      const item = ownItem(command.payload.itemId);
      if (typeof item === "string") return reject(item);
      if (item.kind !== "habit" && item.status !== "open") return reject("This item is already closed.");
      // Habits and repeating to-dos take one tick a day.
      if ((item.kind === "habit" || item.repeat) && item.doneOn.includes(command.payload.on))
        return { ok: true, events: [] };
      const events: UnsequencedEvent[] = [
        { ...base, type: "item.completed", payload: { itemId: item.id, on: command.payload.on } },
      ];
      if (shared(item)) events.push(chat("completion", item.title, item.id));
      return { ok: true, events };
    }
    case "item.reopen": {
      const item = ownItem(command.payload.itemId);
      if (typeof item === "string") return reject(item);
      const { on } = command.payload;
      const wont = item.status === "wont";
      const daily = item.kind === "habit" || Boolean(item.repeat);
      const ticked = wont || (daily ? item.doneOn.includes(on) : item.status === "done");
      if (!ticked) return { ok: true, events: [] };
      // Exactly the line that tick (or "won't do") posted, if it's still in the chat.
      const lineId = state.tickLines[item.id]?.[wont ? "wont" : daily ? on : (item.doneOn[0] ?? on)];
      const line = lineId ? state.messages.find((m) => m.id === lineId && m.authorId === actorId) : undefined;
      // A repeating to-do goes back to the date it had before that tick, from the room's own record.
      const dueOn =
        !wont && item.kind !== "habit" && item.repeat
          ? { dueOn: state.rolledFrom[item.id]?.[on] ?? null }
          : {};
      return {
        ok: true,
        events: [
          {
            ...base,
            type: "item.reopened",
            payload: { itemId: item.id, on, messageId: line?.id ?? null, ...dueOn },
          },
        ],
      };
    }
    case "item.delete": {
      const item = ownItem(command.payload.itemId);
      if (typeof item === "string") return reject(item);
      // Only your own steps: older data may hold someone else's step under your goal.
      const itemIds = [
        item.id,
        ...Object.values(state.items)
          .filter((i) => i.parentId === item.id && i.ownerId === actorId)
          .map((i) => i.id),
      ];
      return {
        ok: true,
        events: [{ ...base, type: "item.deleted", payload: { itemIds, visibility: item.visibility } }],
      };
    }
    case "item.skip": {
      const item = ownItem(command.payload.itemId);
      if (typeof item === "string") return reject(item);
      if (item.kind === "goal") return reject("Goals can't be skipped; skip one of their steps instead.");
      if (item.skippedOn.includes(command.payload.on)) return { ok: true, events: [] };
      // A repeating to-do skips only the one that's due, and not one already done that day.
      if (item.repeat && item.doneOn.includes(command.payload.on))
        return reject("This one is already done today.");
      if (item.repeat && item.dueOn && item.dueOn > command.payload.on)
        return reject("This one isn't due yet, so there's nothing to skip.");
      const events: UnsequencedEvent[] = [
        { ...base, type: "item.skipped", payload: { itemId: item.id, on: command.payload.on } },
      ];
      if (shared(item)) events.push(chat("skip", command.payload.reason ?? "", item.id));
      return { ok: true, events };
    }
    case "item.unskip": {
      const item = ownItem(command.payload.itemId);
      if (typeof item === "string") return reject(item);
      const { on } = command.payload;
      // Tapped twice, or undone on another device: nothing left to do.
      if (!item.skippedOn.includes(on)) return { ok: true, events: [] };
      if (item.kind === "habit") {
        // Habits have no due date to restore. The zone is only needed to identify today's line.
        const { zone } = command.payload;
        if (!zone || !isTimeZone(zone) || item.status !== "open")
          return reject("That skip can't be taken back.");
        const clock = new Intl.DateTimeFormat("sv-SE", { timeZone: zone });
        const localDay = (at: string) => clock.format(new Date(at));
        if (localDay(command.at) !== on) return reject("Only today's skip can be taken back.");
        const skip = habitSkips(item, state.messages, on.slice(0, 7), localDay).find((s) => s.day === on);
        return {
          ok: true,
          events: [
            {
              ...base,
              type: "item.unskipped",
              payload: { itemId: item.id, on, dueOn: item.dueOn, messageId: skip?.line?.id ?? null },
            },
          ],
        };
      }
      // The old date comes from what the room saw when it applied the skip, never from the command.
      const record = state.skippedFrom[item.id]?.[on];
      if (!record) return reject("That skip is too old to take back.");
      // Only while the item is as the skip left it; otherwise the old date could undo someone's later change.
      if (item.status !== "open" || item.dueOn !== record.to)
        return reject("This to-do has changed since you skipped it, so the skip can't be taken back.");
      const line = state.messages.find(
        (m) => m.id === record.line && m.kind === "skip" && m.authorId === actorId && m.itemId === item.id,
      );
      return {
        ok: true,
        events: [
          {
            ...base,
            type: "item.unskipped",
            payload: { itemId: item.id, on, dueOn: record.from, messageId: line?.id ?? null },
          },
        ],
      };
    }
    case "item.wont": {
      const item = ownItem(command.payload.itemId);
      if (typeof item === "string") return reject(item);
      if (item.status !== "open") return reject("This item is already closed.");
      const events: UnsequencedEvent[] = [{ ...base, type: "item.wont", payload: { itemId: item.id } }];
      if (shared(item)) events.push(chat("skip", command.payload.reason ?? "", item.id));
      return { ok: true, events };
    }
    case "item.update": {
      const item = ownItem(command.payload.itemId);
      if (typeof item === "string") return reject(item);
      if (!shared(item)) return reject("Updates on private items aren't shared; edit the item instead.");
      return { ok: true, events: [chat("update", command.payload.body, item.id)] };
    }
    case "message.send":
      if (state.messages.some((m) => m.id === command.payload.messageId)) return { ok: true, events: [] };
      return { ok: true, events: [chat("text", command.payload.body, null, command.payload.messageId)] };
    case "sticker.send": {
      const { messageId, sticker } = command.payload;
      if (state.messages.some((m) => m.id === messageId)) return { ok: true, events: [] };
      // The command schema already limits this; the rule is kept here because clients and the room both run decide.
      if (!isStickerId(sticker))
        return reject("That sticker isn't one this version knows. Update the app and try again.");
      return { ok: true, events: [chat("sticker", sticker, null, messageId)] };
    }
    case "reflection.post": {
      const { messageId } = command.payload;
      if (state.messages.some((m) => m.id === messageId)) return { ok: true, events: [] };
      const [wins, blockers, next] = [
        command.payload.wins,
        command.payload.blockers,
        command.payload.next,
      ].map((t) => t.trim());
      if (!wins && !blockers && !next) return reject("Write at least one part of your reflection.");
      const body = JSON.stringify({ wins, blockers, next });
      // A chat message holds 4000 characters; quotes and line breaks take more room once saved.
      if (body.length > 4000) return reject("That reflection is a bit long. Shorten it a little so it fits.");
      return { ok: true, events: [chat("reflection", body, null, messageId)] };
    }
    case "nudge.send": {
      const { messageId, targetId } = command.payload;
      if (state.messages.some((m) => m.id === messageId)) return { ok: true, events: [] };
      if (targetId === actorId) return reject("You can't nudge yourself.");
      if (!state.members[targetId]) return reject("That person isn't in this space.");
      // The limits read the chat itself, so they hold on the device and in the room alike.
      const now = Date.parse(command.at);
      const mine = state.messages.filter((m) => m.kind === "nudge" && m.authorId === actorId);
      if (mine.some((m) => m.targetId === targetId && now - Date.parse(m.createdAt) < NUDGE_SAME_PERSON_MS))
        return reject("You nudged them a moment ago. Give it a few minutes.");
      const recent =
        mine.filter((m) => now - Date.parse(m.createdAt) < 3_600_000).length +
        (state.undone[actorId] ?? []).filter((t) => now - Date.parse(t) < 3_600_000).length;
      if (recent >= NUDGES_PER_HOUR) return reject("That's a lot of nudges. Try again in a little while.");
      return { ok: true, events: [chat("nudge", "", null, messageId, targetId)] };
    }
    case "nudge.undo": {
      const line = state.messages.find((m) => m.id === command.payload.messageId && m.kind === "nudge");
      // Already gone (undone on another device): nothing left to do.
      if (!line) return { ok: true, events: [] };
      if (line.authorId !== actorId) return reject("Only the person who sent a nudge can take it back.");
      if (Date.parse(command.at) - Date.parse(line.createdAt) > NUDGE_UNDO_MS + NUDGE_UNDO_GRACE_MS)
        return reject("It's too late to take that nudge back.");
      return { ok: true, events: [{ ...base, type: "nudge.undone", payload: { messageId: line.id } }] };
    }
    case "nudge.ending": {
      const { text } = command.payload;
      if (text === (state.endings[actorId] ?? "")) return { ok: true, events: [] };
      return { ok: true, events: [{ ...base, type: "nudge.ending", payload: { text } }] };
    }
    case "reaction.toggle": {
      const { messageId, emoji } = command.payload;
      const message = state.messages.find((m) => m.id === messageId);
      const about = message?.itemId ? state.items[message.itemId] : undefined;
      if (message?.kind === "nudge") return reject("A nudge is just a wave, so there's nothing to react to.");
      // A line about someone else's private item is hidden from this person, so it doesn't exist for them.
      if (!message || (about && about.visibility === "owner" && about.ownerId !== actorId))
        return reject("That message no longer exists.");
      const on = !(state.reactions[messageId]?.[emoji] ?? []).includes(actorId);
      return {
        ok: true,
        events: [{ ...base, type: "reaction.toggled", payload: { messageId, emoji, userId: actorId, on } }],
      };
    }
  }
}
