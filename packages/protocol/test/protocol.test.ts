import { describe, expect, it } from "vitest";
import { ClientMessage, Command, type Item, type Message, parseServerMessage, SpaceEvent } from "../src";

const id = "01JZ8Q2V9W3X4Y5Z6A7B8C9D0E";

describe("protocol", () => {
  it("fills command defaults so clients can send minimal payloads", () => {
    const c = Command.parse({
      id,
      type: "item.create",
      at: "2026-10-10T09:00:00.000Z",
      payload: { itemId: id, kind: "todo", title: "  Pay rent  " },
    });
    expect(c.payload).toMatchObject({ title: "Pay rent", visibility: "space", parentId: null, dueOn: null });
  });

  it("rejects unknown message types and malformed IDs", () => {
    expect(ClientMessage.safeParse({ t: "nope" }).success).toBe(false);
    expect(
      Command.safeParse({
        id: "not-a-ulid",
        type: "message.send",
        at: "2026-10-10T09:00:00.000Z",
        payload: {},
      }).success,
    ).toBe(false);
  });
});

describe("reading server messages", () => {
  it("stores and reads back every event type", () => {
    const at = "2026-10-15T09:00:00.000Z";
    const on = "2026-10-15";
    const item: Item = {
      id,
      kind: "todo",
      title: "Pay rent",
      ownerId: "maya",
      parentId: null,
      visibility: "space",
      status: "open",
      dueOn: on,
      dueTime: null,
      timesPerWeek: null,
      doneOn: [],
      skippedOn: [],
      notes: "",
      repeat: null,
      createdAt: at,
    };
    const message: Message = {
      id,
      seq: 1,
      authorId: "maya",
      kind: "text",
      body: "Hello",
      itemId: null,
      createdAt: at,
    };
    const payloads = {
      "space.created": { name: "Life", purpose: "Family" },
      "space.edited": { changes: { color: "teal" } },
      "space.archived": { archived: true },
      "member.joined": { member: { userId: "maya", role: "owner", name: "Maya" } },
      "member.erased": { userId: "maya" },
      "member.removed": { userId: "maya" },
      "item.created": { item },
      "item.edited": { itemId: id, changes: { title: "Rent" } },
      "item.visibility": {
        itemIds: [id],
        visibility: "space",
        items: [item],
        messages: [message],
        reactions: {},
      },
      "item.moved": { itemIds: [id], visibility: "space" },
      "item.arrived": { items: [item] },
      "item.completed": { itemId: id, on },
      "item.skipped": { itemId: id, on },
      "item.unskipped": { itemId: id, on, dueOn: on, messageId: id },
      "item.wont": { itemId: id },
      "item.reopened": { itemId: id, on, messageId: id, dueOn: on },
      "item.deleted": { itemIds: [id], visibility: "space" },
      "message.posted": { message },
      "reaction.toggled": { messageId: id, emoji: "👍", userId: "maya", on: true },
      "nudge.undone": { messageId: id },
      "nudge.ending": { text: "and owes them a coffee" },
    } satisfies { [T in SpaceEvent["type"]]: Extract<SpaceEvent, { type: T }>["payload"] };
    const events = Object.entries(payloads).map(([type, payload], i) => ({
      seq: i + 1,
      type,
      actorId: "maya",
      commandId: id,
      at,
      payload,
    }));
    for (const event of events) expect(SpaceEvent.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);
    const batch = { t: "events", after: 0, upTo: events.length, events };
    expect(parseServerMessage(JSON.parse(JSON.stringify(batch)))).toEqual(batch);
  });

  it("skips one unknown event instead of dropping the batch", () => {
    const known = {
      seq: 2,
      type: "member.joined",
      actorId: "maya",
      commandId: null,
      at: "2026-10-15T09:00:00.000Z",
      payload: { member: { userId: "jordan", role: "supporter", name: "Jordan" } },
    };
    const future = { ...known, seq: 3, type: "space.archived", payload: {} };
    const msg = parseServerMessage({ t: "events", after: 1, upTo: 3, events: [known, future] });
    expect(msg).toMatchObject({ t: "events", after: 1, upTo: 3 });
    expect(msg?.t === "events" && msg.events.map((e) => e.seq)).toEqual([2]);
  });

  it("reads an untick with a date, with none, and from before the date existed", () => {
    const e = (payload: object) => ({
      seq: 2,
      type: "item.reopened",
      actorId: "maya",
      commandId: null,
      at: "2026-10-15T09:00:00.000Z",
      payload,
    });
    const base = { itemId: "01HZZZZZZZZZZZZZZZZZZZZZZZ", on: "2026-10-15", messageId: null };
    for (const dueOn of ["2026-10-14", null, undefined]) {
      const m = parseServerMessage({ t: "events", after: 1, upTo: 2, events: [e({ ...base, dueOn })] });
      expect(m?.t === "events" && m.events).toHaveLength(1);
    }
  });

  it("returns null for something that isn't a message", () => {
    expect(parseServerMessage({ t: "nope" })).toBeNull();
  });
});
