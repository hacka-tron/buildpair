import { emptySpace, newId } from "@buildpair/domain";
import { Command, PROTOCOL_VERSION } from "@buildpair/protocol";
import { describe, expect, it, vi } from "vitest";
import { MemoryStorage, SpaceSync } from "../src";
import { FakeRoom, FakeTransport, settle } from "./fake-server";

function device(room: FakeRoom, userId: string, storage = new MemoryStorage()) {
  const transport = new FakeTransport(room, userId);
  const sync = new SpaceSync("space-1", userId, storage, transport);
  return { sync, transport, storage };
}

const texts = (s: SpaceSync) => s.getSnapshot().view.messages.map((m) => m.body);

describe("SpaceSync", () => {
  it("shows a message at once, then confirms it and delivers it to the other member", async () => {
    const room = new FakeRoom(["maya", "jordan"]);
    const maya = device(room, "maya");
    const jordan = device(room, "jordan");
    await maya.sync.start();
    await jordan.sync.start();
    await settle();

    const r = maya.sync.dispatch({
      type: "message.send",
      payload: { messageId: newId(), body: "Flights booked!" },
    });
    expect(r.ok).toBe(true);
    expect(texts(maya.sync)).toEqual(["Flights booked!"]);
    expect(maya.sync.getSnapshot().pendingIds.size).toBe(1);

    await settle();
    expect(maya.sync.getSnapshot().pendingIds.size).toBe(0);
    expect(texts(jordan.sync)).toEqual(["Flights booked!"]);
    expect(maya.sync.getSnapshot().view.seq).toBe(room.state.seq);
  });

  it("names a waiting line by the line's own id, until it went through", async () => {
    const room = new FakeRoom(["maya"]);
    const maya = device(room, "maya");
    await maya.sync.start();
    await settle();
    maya.transport.goOffline();
    const messageId = newId();
    const reflectionId = newId();
    maya.sync.dispatch({ type: "message.send", payload: { messageId, body: "hi" } });
    maya.sync.dispatch({
      type: "reflection.post",
      payload: { messageId: reflectionId, wins: "shipped", blockers: "", next: "" },
    });
    // A change to a line that exists doesn't make that line look unsent.
    const reaction = maya.sync.dispatch({ type: "reaction.toggle", payload: { messageId, emoji: "🔥" } });
    expect(reaction.ok).toBe(true);
    const waiting = maya.sync.getSnapshot().pendingIds;
    expect([...waiting]).toEqual([messageId, reflectionId, reaction.ok ? reaction.id : ""]);
    for (const m of maya.sync.getSnapshot().view.messages) expect(waiting.has(m.id)).toBe(true);
    maya.transport.goOnline();
    await settle();
    expect(maya.sync.getSnapshot().pendingIds.size).toBe(0);
  });

  it("stops naming a waiting line the server turns down", async () => {
    const room = new FakeRoom(["maya", "jordan"]);
    const maya = device(room, "maya");
    await maya.sync.start();
    await settle();
    maya.transport.goOffline();
    const messageId = newId();
    maya.sync.dispatch({ type: "nudge.send", payload: { messageId, targetId: "jordan" } });
    expect(maya.sync.getSnapshot().pendingIds.has(messageId)).toBe(true);
    // Jordan leaves meanwhile, so the nudge can't go out any more.
    room.commit([
      {
        type: "member.removed",
        actorId: "jordan",
        commandId: null,
        at: "2026-10-10T10:00:00.000Z",
        payload: { userId: "jordan" },
      },
    ]);
    maya.transport.goOnline();
    await settle();
    expect(maya.sync.getSnapshot().error).not.toBeNull();
    expect(maya.sync.getSnapshot().pendingIds.size).toBe(0);
    expect(maya.sync.getSnapshot().view.messages.some((m) => m.id === messageId)).toBe(false);
  });

  it("queues changes while offline and sends them once, in order, after reconnecting", async () => {
    const room = new FakeRoom(["maya", "jordan"]);
    const maya = device(room, "maya");
    const jordan = device(room, "jordan");
    await maya.sync.start();
    await jordan.sync.start();
    await settle();

    maya.transport.goOffline();
    for (const body of ["one", "two", "three"]) {
      maya.sync.dispatch({ type: "message.send", payload: { messageId: newId(), body } });
    }
    await settle();
    expect(texts(jordan.sync)).toEqual([]);
    expect(texts(maya.sync)).toEqual(["one", "two", "three"]);

    maya.transport.goOnline();
    await settle();
    expect(texts(jordan.sync)).toEqual(["one", "two", "three"]);
    expect(room.state.messages).toHaveLength(3);
    expect(maya.sync.getSnapshot().pendingIds.size).toBe(0);
  });

  it("keeps unsent changes across an app restart", async () => {
    const room = new FakeRoom(["maya"]);
    const storage = new MemoryStorage();
    const first = device(room, "maya", storage);
    await first.sync.start();
    await settle();
    first.transport.goOffline();
    first.sync.dispatch({
      type: "message.send",
      payload: { messageId: newId(), body: "written on the subway" },
    });
    await first.sync.flush();
    first.sync.stop();

    const second = device(room, "maya", storage);
    await second.sync.start();
    expect(texts(second.sync)).toEqual(["written on the subway"]);
    await settle();
    expect(room.state.messages.map((m) => m.body)).toEqual(["written on the subway"]);
  });

  it("keeps saved copies and waiting changes per person on a shared device", async () => {
    const room = new FakeRoom(["maya", "jordan"]);
    const storage = new MemoryStorage();
    const maya = device(room, "maya", storage);
    await maya.sync.start();
    await settle();
    maya.sync.dispatch({ type: "message.send", payload: { messageId: newId(), body: "sent" } });
    await settle();
    maya.transport.goOffline();
    maya.sync.dispatch({ type: "message.send", payload: { messageId: newId(), body: "still waiting" } });
    await maya.sync.flush();
    maya.sync.stop();

    const jordan = device(room, "jordan", storage);
    await jordan.sync.start();
    expect(texts(jordan.sync)).toEqual([]);
    expect(jordan.sync.getSnapshot().pendingIds.size).toBe(0);
    await settle();
    expect(texts(jordan.sync)).toEqual(["sent"]);
    await jordan.sync.flush();
    jordan.sync.stop();

    const again = device(room, "maya", storage);
    await again.sync.start();
    await settle();
    expect(room.state.messages.map((m) => [m.authorId, m.body])).toEqual([
      ["maya", "sent"],
      ["maya", "still waiting"],
    ]);
  });

  it("catches up after a dropped batch instead of showing a gap", async () => {
    const room = new FakeRoom(["maya", "jordan"]);
    const maya = device(room, "maya");
    const jordan = device(room, "jordan");
    await maya.sync.start();
    await jordan.sync.start();
    await settle();

    jordan.transport.socket!.dropNext = 1;
    maya.sync.dispatch({ type: "message.send", payload: { messageId: newId(), body: "first" } });
    await settle();
    expect(texts(jordan.sync)).toEqual([]);
    maya.sync.dispatch({ type: "message.send", payload: { messageId: newId(), body: "second" } });
    await settle();
    expect(texts(jordan.sync)).toEqual(["first", "second"]);
  });

  it("catches up on newer inbox pokes or reconnects, skipping old pokes and offline requests", async () => {
    const room = new FakeRoom(["maya", "jordan"]);
    const maya = device(room, "maya");
    const jordan = device(room, "jordan");
    await maya.sync.start();
    await jordan.sync.start();
    await settle();
    const cursor = room.state.seq;
    const send = vi.spyOn(jordan.transport.socket!, "send");
    jordan.sync.catchUp(cursor - 1);
    jordan.sync.catchUp(cursor);
    expect(send).not.toHaveBeenCalled();
    jordan.transport.socket!.dropNext = 1;
    maya.sync.dispatch({ type: "message.send", payload: { messageId: newId(), body: "missed" } });
    await settle();
    expect(texts(jordan.sync)).toEqual([]);
    jordan.sync.catchUp(room.state.seq);
    expect(send).toHaveBeenLastCalledWith({ t: "hello", v: PROTOCOL_VERSION, afterSeq: cursor });
    await settle();
    expect(texts(jordan.sync)).toEqual(["missed"]);
    jordan.sync.catchUp();
    expect(send).toHaveBeenLastCalledWith({ t: "hello", v: PROTOCOL_VERSION, afterSeq: room.state.seq });
    await settle();
    jordan.transport.goOffline();
    send.mockClear();
    jordan.sync.catchUp(room.state.seq + 1);
    jordan.sync.catchUp();
    expect(send).not.toHaveBeenCalled();
  });

  it("doesn't connect if stopped while its saved space is loading", async () => {
    const room = new FakeRoom(["maya"]);
    const maya = device(room, "maya");
    const start = maya.sync.start();
    maya.sync.stop();
    await start;
    expect(maya.transport.socket).toBeNull();
  });

  it("refuses changes the rules forbid before they reach the server", async () => {
    const room = new FakeRoom(["maya", "jordan"]);
    const maya = device(room, "maya");
    const jordan = device(room, "jordan");
    await maya.sync.start();
    await jordan.sync.start();
    await settle();

    const itemId = newId();
    maya.sync.dispatch({ type: "item.create", payload: { itemId, kind: "todo", title: "Dentist" } });
    await settle();
    const r = jordan.sync.dispatch({ type: "item.complete", payload: { itemId, on: "2026-10-10" } });
    expect(r).toEqual({ ok: false, reason: "Only the person who added this item can change it." });
  });

  it("rolls back a change the server rejects and shows the reason", async () => {
    const room = new FakeRoom(["maya"]);
    const maya = device(room, "maya");
    await maya.sync.start();
    await settle();
    const itemId = newId();
    maya.sync.dispatch({ type: "item.create", payload: { itemId, kind: "todo", title: "Dentist" } });
    await settle();
    // The server closes the item behind this device's back (say, from another device of Maya's).
    room.commit([
      {
        type: "item.wont",
        actorId: "maya",
        commandId: null,
        at: "2026-10-10T10:00:00.000Z",
        payload: { itemId },
      },
    ]);
    maya.transport.goOffline();
    maya.sync.dispatch({ type: "item.complete", payload: { itemId, on: "2026-10-10" } });
    expect(maya.sync.getSnapshot().view.items[itemId]?.status).toBe("done");
    maya.transport.goOnline();
    await settle();
    expect(maya.sync.getSnapshot().view.items[itemId]?.status).toBe("wont");
    expect(maya.sync.getSnapshot().pendingIds.size).toBe(0);
    expect(maya.sync.getSnapshot().error?.reason).toBe("This item is already closed.");
  });

  it("never shows another member's private items", async () => {
    const room = new FakeRoom(["maya", "jordan"]);
    const maya = device(room, "maya");
    const jordan = device(room, "jordan");
    await maya.sync.start();
    await jordan.sync.start();
    await settle();

    maya.sync.dispatch({
      type: "item.create",
      payload: { itemId: newId(), kind: "todo", title: "Renew passport", visibility: "owner" },
    });
    maya.sync.dispatch({
      type: "item.create",
      payload: { itemId: newId(), kind: "todo", title: "Pick up kids" },
    });
    await settle();
    const titles = (s: SpaceSync) =>
      Object.values(s.getSnapshot().view.items)
        .map((i) => i.title)
        .sort();
    expect(titles(maya.sync)).toEqual(["Pick up kids", "Renew passport"]);
    expect(titles(jordan.sync)).toEqual(["Pick up kids"]);
    expect(jordan.sync.getSnapshot().view.seq).toBe(room.state.seq);
  });

  it("drops an item from other devices, saved copy included, when its owner makes it private", async () => {
    const room = new FakeRoom(["maya", "jordan"]);
    const maya = device(room, "maya");
    const jordan = device(room, "jordan");
    await maya.sync.start();
    await jordan.sync.start();
    await settle();

    const itemId = newId();
    maya.sync.dispatch({ type: "item.create", payload: { itemId, kind: "todo", title: "Therapy" } });
    await settle();
    expect(jordan.sync.getSnapshot().view.items[itemId]).toBeDefined();

    maya.sync.dispatch({ type: "item.visibility", payload: { itemId, visibility: "owner" } });
    await settle();
    await jordan.sync.flush();
    expect(maya.sync.getSnapshot().view.items[itemId]?.visibility).toBe("owner");
    expect(jordan.sync.getSnapshot().view.items[itemId]).toBeUndefined();
    expect(JSON.stringify(await jordan.storage.load("jordan", "space-1"))).not.toContain("Therapy");

    maya.sync.dispatch({ type: "item.visibility", payload: { itemId, visibility: "space" } });
    await settle();
    expect(jordan.sync.getSnapshot().view.items[itemId]).toMatchObject({ title: "Therapy" });
  });

  it("keeps a change the server is too busy for and sends it again later", async () => {
    const room = new FakeRoom(["maya", "jordan"]);
    const maya = device(room, "maya");
    await maya.sync.start();
    await settle();
    const before = SpaceSync.retryMs;
    SpaceSync.retryMs = 300;
    try {
      room.busyFor = 1;
      maya.sync.dispatch({ type: "message.send", payload: { messageId: newId(), body: "later" } });
      await settle();
      expect(maya.sync.getSnapshot().pendingIds.size).toBe(1);
      expect(maya.sync.getSnapshot().error?.reason).toContain("Wait");
      // A change made meanwhile waits too, so it can't overtake the first.
      maya.sync.dispatch({ type: "message.send", payload: { messageId: newId(), body: "after" } });
      await settle();
      expect(room.state.messages).toEqual([]);
      expect(texts(maya.sync)).toEqual(["later", "after"]);
      await new Promise((r) => setTimeout(r, 400));
      await settle();
      expect(maya.sync.getSnapshot().pendingIds.size).toBe(0);
      expect(room.state.messages.map((m) => m.body)).toEqual(["later", "after"]);
      // Once it lands, the notice goes.
      expect(maya.sync.getSnapshot().error).toBeNull();
    } finally {
      SpaceSync.retryMs = before;
    }
  });

  it("shows who's typing, and stops once their message arrives or they go quiet", async () => {
    const room = new FakeRoom(["maya", "jordan"]);
    const maya = device(room, "maya");
    const jordan = device(room, "jordan");
    await maya.sync.start();
    await jordan.sync.start();
    await settle();
    const before = SpaceSync.typingMs;
    SpaceSync.typingMs = 200;
    try {
      // Never yourself.
      maya.transport.socket?.deliver({ t: "typing", userId: "jordan" });
      maya.transport.socket?.deliver({ t: "typing", userId: "maya" });
      await settle();
      expect(maya.sync.getSnapshot().typing).toEqual(["jordan"]);
      // Their message arriving clears it.
      jordan.sync.dispatch({ type: "message.send", payload: { messageId: newId(), body: "hey" } });
      await settle();
      expect(maya.sync.getSnapshot().typing).toEqual([]);
      // Going quiet clears it, and another notice keeps it up.
      maya.transport.socket?.deliver({ t: "typing", userId: "jordan" });
      await new Promise((r) => setTimeout(r, 120));
      maya.transport.socket?.deliver({ t: "typing", userId: "jordan" });
      await new Promise((r) => setTimeout(r, 120));
      expect(maya.sync.getSnapshot().typing).toEqual(["jordan"]);
      await new Promise((r) => setTimeout(r, 150));
      expect(maya.sync.getSnapshot().typing).toEqual([]);
      // Stopping the sync drops the timer too.
      maya.transport.socket?.deliver({ t: "typing", userId: "jordan" });
      await settle();
      let changes = 0;
      maya.sync.subscribe(() => changes++);
      maya.sync.stop();
      changes = 0;
      await new Promise((r) => setTimeout(r, 250));
      expect(changes).toBe(0);
    } finally {
      SpaceSync.typingMs = before;
    }
  });
});

describe("a copy saved by another protocol version", () => {
  const minimal = (name: string, seq: number) => ({ ...emptySpace(), name, seq });

  it("is dropped and loaded again from the log, keeping what was waiting to be sent, once", async () => {
    const room = new FakeRoom(["maya"]);
    const storage = new MemoryStorage();
    // An old app moved its cursor past an event it did not know, so the copy is at the room's seq but wrong.
    const waiting = Command.parse({
      id: newId(),
      at: new Date().toISOString(),
      type: "message.send",
      payload: { messageId: newId(), body: "still waiting" },
    });
    await storage.save("maya", "space-1", {
      confirmed: minimal("Stale", room.state.seq),
      pending: [waiting],
    });
    const maya = device(room, "maya", storage);
    await maya.sync.start();
    await settle();
    expect(maya.sync.getSnapshot().view.name).toBe("Life");
    expect(room.state.messages.filter((m) => m.body === "still waiting")).toHaveLength(1);
    expect(maya.sync.getSnapshot().pendingIds.size).toBe(0);
    expect((await storage.load("maya", "space-1"))?.v).toBe(PROTOCOL_VERSION);
  });

  it("is trusted when it was saved by this version", async () => {
    const room = new FakeRoom(["maya"]);
    const storage = new MemoryStorage();
    await storage.save("maya", "space-1", {
      confirmed: minimal("Kept", room.state.seq),
      pending: [],
      v: PROTOCOL_VERSION,
    });
    const maya = device(room, "maya", storage);
    await maya.sync.start();
    await settle();
    expect(maya.sync.getSnapshot().view.name).toBe("Kept");
  });

  it("counts only confirmed events as its position, never the changes still waiting", async () => {
    const room = new FakeRoom(["maya", "jordan"]);
    const maya = device(room, "maya");
    const jordan = device(room, "jordan");
    await maya.sync.start();
    await jordan.sync.start();
    await settle();
    const noteId = newId();
    maya.sync.dispatch({ type: "message.send", payload: { messageId: noteId, body: "hi" } });
    await settle();
    const confirmed = maya.sync.getSnapshot().confirmedSeq;
    expect(confirmed).toBe(room.state.seq);

    // Offline, Maya's own changes make her view run ahead of what the room has confirmed.
    maya.transport.goOffline();
    maya.sync.dispatch({ type: "message.send", payload: { messageId: newId(), body: "one" } });
    maya.sync.dispatch({ type: "message.send", payload: { messageId: newId(), body: "two" } });
    expect(maya.sync.getSnapshot().view.seq).toBe(confirmed + 2);
    expect(maya.sync.getSnapshot().confirmedSeq).toBe(confirmed);
    // Jordan's reaction gets the number in that gap.
    jordan.sync.dispatch({ type: "reaction.toggle", payload: { messageId: noteId, emoji: "🔥" } });
    await settle();
    expect(room.state.reactedSeq[noteId]?.jordan).toBe(confirmed + 1);
    maya.transport.goOnline();
    await settle();
    expect(maya.sync.getSnapshot().view.reactedSeq[noteId]?.jordan).toBe(confirmed + 1);
    expect(maya.sync.getSnapshot().confirmedSeq).toBe(room.state.seq);
    expect(maya.sync.getSnapshot().pendingIds.size).toBe(0);
  });

  it("is caught up only once the room has answered, and not while more is coming or when offline", async () => {
    const room = new FakeRoom(["maya"]);
    const maya = device(room, "maya");
    // A saved copy from an old session is not caught up until the room says so.
    maya.transport.goOffline();
    await maya.sync.start();
    await settle();
    expect(maya.sync.getSnapshot().caughtUp).toBe(false);
    maya.transport.goOnline();
    await settle();
    expect(maya.sync.getSnapshot().caughtUp).toBe(true);
    maya.transport.goOffline();
    expect(maya.sync.getSnapshot().caughtUp).toBe(false);
    // A batch that says more is coming doesn't count; the last one does.
    maya.transport.goOnline();
    const last = room.log.at(-1)!.seq;
    maya.transport.socket!.deliver({ t: "events", after: last, upTo: last, events: [], more: true });
    expect(maya.sync.getSnapshot().caughtUp).toBe(false);
    await settle();
    expect(maya.sync.getSnapshot().caughtUp).toBe(true);
  });
});
