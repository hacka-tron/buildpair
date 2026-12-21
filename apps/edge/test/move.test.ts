import { env, runInDurableObject } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { PROTOCOL_VERSION, type SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { MOVE_MAX_TRIES, moveRetryDelay, type SpaceRoom } from "../src/space-room";
import { type Client, command, join, openSocket, signIn } from "./helpers";

type Batch = { after: number; upTo: number; events: SpaceEvent[] };

async function spaceOf(owner: Client, name: string) {
  const { id } = (await (await owner.post("/spaces", { name, purpose: "Testing" })).json()) as { id: string };
  return id;
}
const run = (who: Client, spaceId: string, ...cmds: ReturnType<typeof command>[]) =>
  who.post(`/spaces/${spaceId}/commands`, { commands: cmds });
const log = async (who: Client, spaceId: string) =>
  (await (await who.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch;
const move = (who: Client, from: string, itemId: string, toSpaceId: string, moveId = newId()) =>
  who.post(`/spaces/${from}/items/${itemId}/move`, { moveId, toSpaceId });

/** Maya has two spaces. Jordan is in the first, Sam in the second. */
async function setup() {
  const maya = await signIn(`maya-${newId()}@example.com`);
  const jordan = await signIn(`jordan-${newId()}@example.com`);
  const sam = await signIn(`sam-${newId()}@example.com`);
  const home = await spaceOf(maya, "Home");
  const work = await spaceOf(maya, "Work");
  await join(maya, jordan, home);
  await join(maya, sam, work);
  return { maya, jordan, sam, home, work };
}

describe("moving an item to another space", () => {
  it("moves a goal with its steps and history, keeping the chat lines behind", async () => {
    const { maya, jordan, sam, home, work } = await setup();
    const goalId = newId();
    const stepId = newId();
    await run(
      maya,
      home,
      command({ type: "item.create", payload: { itemId: goalId, kind: "goal", title: "Launch v1" } }),
      command({
        type: "item.create",
        payload: { itemId: stepId, kind: "todo", title: "Write docs", parentId: goalId },
      }),
      command({ type: "item.complete", payload: { itemId: stepId, on: "2026-10-16" } }),
    );
    const watcher = await openSocket(jordan, home);
    watcher.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: 0 });
    await watcher.waitFor((m) => m.t === "events");

    const moveId = newId();
    expect((await move(maya, home, goalId, work, moveId)).status).toBe(200);
    await watcher.waitFor((m) => m.t === "events" && m.events.some((e) => e.type === "item.moved"));

    const there = await log(sam, work);
    const arrived = there.events.find((e) => e.type === "item.arrived");
    expect(arrived?.type === "item.arrived" && arrived.payload.items).toEqual([
      expect.objectContaining({ id: goalId, title: "Launch v1" }),
      expect.objectContaining({ id: stepId, status: "done", doneOn: ["2026-10-16"] }),
    ]);
    const here = await log(jordan, home);
    expect(here.events.some((e) => e.type === "item.created")).toBe(false);
    expect(
      here.events.some((e) => e.type === "message.posted" && e.payload.message.kind === "completion"),
    ).toBe(true);

    // Sending it again finishes nothing new and doesn't duplicate it.
    expect((await move(maya, home, goalId, work, moveId)).status).toBe(200);
    expect((await log(sam, work)).events.filter((e) => e.type === "item.arrived")).toHaveLength(1);
    // It can move back.
    expect((await move(maya, work, goalId, home)).status).toBe(200);
    const goalThere = (await log(sam, work)).events.some(
      (e) => e.type === "item.arrived" && e.payload.items.some((i) => i.id === goalId),
    );
    expect(goalThere).toBe(false);
    expect((await log(jordan, home)).events.filter((e) => e.type === "item.arrived")).toHaveLength(1);
    watcher.ws.close();
  });

  it("never shows a private item to anyone else, in either space", async () => {
    const { maya, jordan, sam, home, work } = await setup();
    const itemId = newId();
    await run(
      maya,
      home,
      command({ type: "item.create", payload: { itemId, kind: "todo", title: "See therapist" } }),
      command({ type: "item.complete", payload: { itemId, on: "2026-10-15" } }),
      command({ type: "item.visibility", payload: { itemId, visibility: "owner" } }),
    );
    const watcher = await openSocket(jordan, home);
    watcher.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: 0 });
    await watcher.waitFor((m) => m.t === "events");
    expect((await move(maya, home, itemId, work)).status).toBe(200);

    // The completion line from when it was shared goes too, and so does the item's history.
    const here = JSON.stringify(await log(jordan, home));
    expect(here).not.toContain("See therapist");
    expect(here).not.toContain("item.moved");
    expect(JSON.stringify(await log(sam, work))).not.toContain("See therapist");
    expect(JSON.stringify(await log(maya, work))).toContain("See therapist");
    expect(JSON.stringify(watcher.received)).not.toContain("item.moved");
    watcher.ws.close();
  });

  it("refuses moves that don't fit", async () => {
    const { maya, jordan, home, work } = await setup();
    const goalId = newId();
    const stepId = newId();
    await run(
      maya,
      home,
      command({ type: "item.create", payload: { itemId: goalId, kind: "goal", title: "Launch" } }),
      command({
        type: "item.create",
        payload: { itemId: stepId, kind: "todo", title: "Docs", parentId: goalId },
      }),
    );
    const elsewhere = await spaceOf(jordan, "Jordan's");
    expect((await move(jordan, home, goalId, elsewhere)).status).toBe(409);
    expect((await move(maya, home, stepId, work)).status).toBe(409);
    expect((await move(maya, home, goalId, elsewhere)).status).toBe(404);
    expect((await move(maya, home, goalId, home)).status).toBe(400);
    expect((await maya.post(`/spaces/${home}/items/${goalId}/move`, { toSpaceId: work })).status).toBe(400);
    expect((await log(maya, home)).events.filter((e) => e.type === "item.created")).toHaveLength(2);
  });

  it("never loses an item to a reused move ID", async () => {
    const { maya, sam, home, work } = await setup();
    const one = newId();
    const two = newId();
    await run(
      maya,
      home,
      command({ type: "item.create", payload: { itemId: one, kind: "todo", title: "First" } }),
      command({ type: "item.create", payload: { itemId: two, kind: "todo", title: "Second" } }),
    );
    const moveId = newId();
    expect((await move(maya, home, one, work, moveId)).status).toBe(200);
    // The same ID for another item is refused, and that item stays put.
    expect((await move(maya, home, two, work, moveId)).status).toBe(409);
    const titles = (b: Batch) =>
      b.events.flatMap((e) =>
        e.type === "item.created"
          ? [e.payload.item.title]
          : e.type === "item.arrived"
            ? e.payload.items.map((i) => i.title)
            : [],
      );
    expect(titles(await log(maya, home))).toEqual(["Second"]);
    // An ID that already brought something else into the other space: refused there, so it comes back.
    const third = await spaceOf(maya, "Third");
    const other = newId();
    await run(
      maya,
      third,
      command({ type: "item.create", payload: { itemId: other, kind: "todo", title: "Other" } }),
    );
    const taken = newId();
    expect((await move(maya, third, other, work, taken)).status).toBe(200);
    expect((await move(maya, home, two, work, taken)).status).toBe(409);
    expect(titles(await log(maya, home))).toEqual(["Second"]);
    expect(titles(await log(sam, work))).toEqual(["First", "Other"]);
  });

  it("answers a resent move the same way and doesn't move it twice", async () => {
    const { maya, sam, home, work } = await setup();
    const itemId = newId();
    await run(maya, home, command({ type: "item.create", payload: { itemId, kind: "todo", title: "Once" } }));
    const moveId = newId();
    expect((await move(maya, home, itemId, work, moveId)).status).toBe(200);
    const again = await move(maya, home, itemId, work, moveId);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ok: true, delivered: true });
    expect((await log(sam, work)).events.filter((e) => e.type === "item.arrived")).toHaveLength(1);
  });

  it("brings the item back when the other space refuses it", async () => {
    const { maya, home, work } = await setup();
    const itemId = newId();
    await run(
      maya,
      home,
      command({ type: "item.create", payload: { itemId, kind: "todo", title: "Boomerang" } }),
    );
    // The other space already used this move ID for something else.
    const third = await spaceOf(maya, "Third");
    const other = newId();
    await run(
      maya,
      third,
      command({ type: "item.create", payload: { itemId: other, kind: "todo", title: "Other" } }),
    );
    const moveId = newId();
    expect((await move(maya, third, other, work, moveId)).status).toBe(200);
    const refused = await move(maya, home, itemId, work, moveId);
    // It says so, and the item is already back.
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      error: "The other space didn't take it, so it's back here.",
    });
    const back = (await log(maya, home)).events.filter((e) => e.type === "item.arrived");
    expect(back).toHaveLength(1);
    expect(JSON.stringify(await log(maya, work))).not.toContain("Boomerang");
    // A fresh try with a new ID goes through.
    expect((await move(maya, home, itemId, work)).status).toBe(200);
    expect(JSON.stringify(await log(maya, work))).toContain("Boomerang");
  });

  it("tries an unreachable space more slowly each time, then brings the item back", async () => {
    const { maya, home, work } = await setup();
    const itemId = newId();
    await run(maya, home, command({ type: "item.create", payload: { itemId, kind: "todo", title: "Far" } }));
    const mayaId = ((await (await maya.get("/me")).json()) as { id: string }).id;
    const stub = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(home));
    const tries = await runInDurableObject(stub, async (room: SpaceRoom, state) => {
      // Every other space is out of reach.
      const unreachable = {
        idFromName: () => ({}),
        get: () => ({
          receiveItems: () => Promise.reject(new Error("unreachable")),
        }),
      };
      Object.defineProperty(room, "env", { value: { ...env, SPACE_ROOM: unreachable } });
      const sql = state.storage.sql;
      const triesNow = () => sql.exec<{ tries: number }>("SELECT tries FROM outbox").toArray()[0]?.tries;
      const seen: (number | undefined)[] = [];
      expect(await room.moveOut(newId(), itemId, work, mayaId)).toEqual({ ok: true, delivered: false });
      seen.push(triesNow());
      const before = Date.now();
      sql.exec("UPDATE outbox SET retry_at = ?", before);
      await room.alarm();
      seen.push(triesNow());
      const wait = (await state.storage.getAlarm())! - before;
      expect(wait).toBeGreaterThanOrEqual(55_000);
      expect(wait).toBeLessThanOrEqual(65_000);
      sql.exec("UPDATE outbox SET tries = ?", MOVE_MAX_TRIES - 1);
      sql.exec("UPDATE outbox SET retry_at = ?", Date.now());
      await room.alarm();
      seen.push(triesNow());
      return seen;
    });
    expect(tries).toEqual([0, 1, undefined]);
    const titles = (await log(maya, home)).events.flatMap((e) =>
      e.type === "item.arrived" ? e.payload.items.map((i) => i.title) : [],
    );
    expect(titles).toEqual(["Far"]);
    expect(JSON.stringify(await log(maya, work))).not.toContain("Far");
  });

  it("waits 30 seconds, then doubles, up to an hour", () => {
    expect([1, 2, 3, 7, 8, 30].map(moveRetryDelay)).toEqual([
      30_000, 60_000, 120_000, 1_920_000, 3_600_000, 3_600_000,
    ]);
  });
});

// --- #127: rare failures ---

const roomOf = (spaceId: string) => env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));
const meId = async (who: Client) => ((await (await who.get("/me")).json()) as { id: string }).id;

/** A world where every other space answers `receive` and `cancel` the way the test says. */
const fakeSpaces = (
  receive: (name: string, args: unknown[]) => Promise<unknown>,
  cancel?: (name: string, args: unknown[]) => Promise<unknown>,
) => ({
  ...env,
  SPACE_ROOM: {
    idFromName: (n: string) => n,
    get: (n: string) => ({
      receiveItems: (...a: unknown[]) => receive(n, a),
      cancelMove: (...a: unknown[]) => (cancel ?? (() => Promise.reject(new Error("unreachable"))))(n, a),
    }),
  },
});
const realReceive = (n: string, a: unknown[]) =>
  (roomOf(n).receiveItems as (...x: unknown[]) => Promise<unknown>)(...a);
const realCancel = (n: string, a: unknown[]) =>
  (roomOf(n).cancelMove as (...x: unknown[]) => Promise<unknown>)(...a);
const titlesIn = (b: Batch) =>
  b.events.flatMap((e) =>
    e.type === "item.created"
      ? [e.payload.item.title]
      : e.type === "item.arrived"
        ? e.payload.items.map((i) => i.title)
        : [],
  );

describe("moving an item: rare failures", () => {
  it("brings a private item's chat lines back when the other space refuses, for its owner only", async () => {
    const { maya, jordan, home, work } = await setup();
    const itemId = newId();
    await run(
      maya,
      home,
      command({ type: "item.create", payload: { itemId, kind: "todo", title: "Quiet plan" } }),
      command({ type: "item.update", payload: { itemId, body: "secret progress note" } }),
    );
    const line = (await log(maya, home)).events.find((e) => e.type === "message.posted");
    if (line?.type !== "message.posted") throw new Error("no line");
    await run(
      maya,
      home,
      command({ type: "reaction.toggle", payload: { messageId: line.payload.message.id, emoji: "👍" } }),
      command({ type: "item.visibility", payload: { itemId, visibility: "owner" } }),
    );
    // Another move already used this ID in the other space, so it refuses.
    const third = await spaceOf(maya, "Third");
    const other = newId();
    await run(
      maya,
      third,
      command({ type: "item.create", payload: { itemId: other, kind: "todo", title: "O" } }),
    );
    const taken = newId();
    expect((await move(maya, third, other, work, taken)).status).toBe(200);
    expect((await move(maya, home, itemId, work, taken)).status).toBe(409);

    const mine = await log(maya, home);
    const lines = mine.events.filter(
      (e) => e.type === "message.posted" && e.payload.message.itemId === itemId,
    );
    expect(lines).toHaveLength(1);
    expect(
      mine.events.some(
        (e) => e.type === "reaction.toggled" && e.payload.messageId === line.payload.message.id,
      ),
    ).toBe(true);
    // Nobody else gets the lines, the item or the reaction.
    const theirs = JSON.stringify(await log(jordan, home));
    expect(theirs).not.toContain("secret progress note");
    expect(theirs).not.toContain("Quiet plan");
    expect(theirs).not.toContain(line.payload.message.id);
    // The other space never saw them.
    expect(JSON.stringify(await log(maya, work))).not.toContain("secret progress note");
  });

  it("keeps a private item's lines gone once the move lands", async () => {
    const { maya, home, work } = await setup();
    const itemId = newId();
    await run(
      maya,
      home,
      command({ type: "item.create", payload: { itemId, kind: "todo", title: "Gone" } }),
      command({ type: "item.update", payload: { itemId, body: "note that goes" } }),
      command({ type: "item.visibility", payload: { itemId, visibility: "owner" } }),
    );
    expect((await move(maya, home, itemId, work)).status).toBe(200);
    expect(JSON.stringify(await log(maya, home))).not.toContain("note that goes");
  });

  it("does not put the item in both spaces when the last answer is lost", async () => {
    const { maya, sam, home, work } = await setup();
    const itemId = newId();
    await run(maya, home, command({ type: "item.create", payload: { itemId, kind: "todo", title: "Echo" } }));
    const mayaId = await meId(maya);
    const lost = fakeSpaces(async (n, a) => {
      await realReceive(n, a);
      throw new Error("the answer was lost");
    });
    await runInDurableObject(roomOf(home), async (room: SpaceRoom, state) => {
      const real = (room as unknown as { env: unknown }).env;
      Object.defineProperty(room, "env", { value: lost, configurable: true });
      expect(await room.moveOut(newId(), itemId, work, mayaId)).toEqual({ ok: true, delivered: false });
      Object.defineProperty(room, "env", { value: real, configurable: true });
      state.storage.sql.exec("UPDATE outbox SET retry_at = ?", Date.now());
      await room.alarm();
      expect(state.storage.sql.exec("SELECT 1 FROM outbox").toArray()).toHaveLength(0);
    });
    expect(titlesIn(await log(maya, home))).toEqual([]);
    expect(titlesIn(await log(sam, work))).toEqual(["Echo"]);
  });

  it("does not take the item back on giving up when the other space already has it", async () => {
    const { maya, sam, home, work } = await setup();
    const itemId = newId();
    await run(maya, home, command({ type: "item.create", payload: { itemId, kind: "todo", title: "Kept" } }));
    const mayaId = await meId(maya);
    const lost = fakeSpaces(async (n, a) => {
      await realReceive(n, a);
      throw new Error("the answer was lost");
    }, realCancel);
    await runInDurableObject(roomOf(home), async (room: SpaceRoom, state) => {
      Object.defineProperty(room, "env", { value: lost, configurable: true });
      await room.moveOut(newId(), itemId, work, mayaId);
      state.storage.sql.exec("UPDATE outbox SET tries = ?, retry_at = ?", MOVE_MAX_TRIES - 1, Date.now());
      await room.alarm();
    });
    expect(titlesIn(await log(maya, home))).toEqual([]);
    expect(titlesIn(await log(sam, work))).toEqual(["Kept"]);
  });

  it("refuses a late delivery of a move that was given up on", async () => {
    const { maya, home, work } = await setup();
    const itemId = newId();
    await run(maya, home, command({ type: "item.create", payload: { itemId, kind: "todo", title: "Late" } }));
    const mayaId = await meId(maya);
    const unreachable = fakeSpaces(() => Promise.reject(new Error("unreachable")), realCancel);
    const moveId = newId();
    await runInDurableObject(roomOf(home), async (room: SpaceRoom, state) => {
      Object.defineProperty(room, "env", { value: unreachable, configurable: true });
      await room.moveOut(moveId, itemId, work, mayaId);
      state.storage.sql.exec("UPDATE outbox SET tries = ?, retry_at = ?", MOVE_MAX_TRIES - 1, Date.now());
      await room.alarm();
    });
    expect(titlesIn(await log(maya, home))).toEqual(["Late"]);
    // A copy of the delivery that was stuck somewhere now arrives.
    const items = (await log(maya, home)).events.flatMap((e) =>
      e.type === "item.arrived" ? e.payload.items : [],
    );
    const late = await roomOf(work).receiveItems(moveId, home, items, mayaId);
    expect(late.ok).toBe(false);
    expect(JSON.stringify(await log(maya, work))).not.toContain("Late");
  });

  it("tells a refusal from the other space apart from an unreachable one in the log, without item text", async () => {
    const { maya, home, work } = await setup();
    const itemId = newId();
    await run(
      maya,
      home,
      command({ type: "item.create", payload: { itemId, kind: "todo", title: "Very Private Title" } }),
    );
    const mayaId = await meId(maya);
    const seen: string[] = [];
    const spy = (...args: unknown[]) => void seen.push(JSON.stringify(args));
    const original = [console.error, console.warn, console.log] as const;
    console.error = console.warn = console.log = spy;
    try {
      const answered = Object.assign(new Error("boom Very Private Title maya@example.com"), { remote: true });
      const kinds = [answered, new Error("Network connection lost")];
      for (const err of kinds) {
        await runInDurableObject(roomOf(home), async (room: SpaceRoom, state) => {
          Object.defineProperty(room, "env", {
            value: fakeSpaces(() => Promise.reject(err)),
            configurable: true,
          });
          const id = newId();
          await room.moveOut(id, itemId, work, mayaId);
          state.storage.sql.exec("UPDATE outbox SET retry_at = ?", Date.now());
          await room.alarm();
          // Take it back for the next round.
          state.storage.sql.exec("UPDATE outbox SET tries = ?, retry_at = ?", MOVE_MAX_TRIES - 1, Date.now());
          await room.alarm();
        });
      }
    } finally {
      [console.error, console.warn, console.log] = [...original];
    }
    const all = seen.join("\n");
    expect(all).toContain("other_space_error");
    expect(all).toContain("unreachable");
    expect(all).not.toContain("Very Private Title");
    expect(all).not.toContain("maya@example.com");
  });

  it("does not treat a resent move ID as a new move after a refusal", async () => {
    const { maya, home, work } = await setup();
    const itemId = newId();
    await run(maya, home, command({ type: "item.create", payload: { itemId, kind: "todo", title: "Stay" } }));
    const third = await spaceOf(maya, "Third");
    const other = newId();
    await run(
      maya,
      third,
      command({ type: "item.create", payload: { itemId: other, kind: "todo", title: "O" } }),
    );
    const taken = newId();
    await move(maya, third, other, work, taken);
    const first = await move(maya, home, itemId, work, taken);
    expect(first.status).toBe(409);
    // The same ID again: the same clear answer, and the item stays where it is.
    const again = await move(maya, home, itemId, work, taken);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual(await first.json());
    expect(titlesIn(await log(maya, home))).toEqual(["Stay"]);
    expect(JSON.stringify(await log(maya, work))).not.toContain("Stay");
    // Another item with that ID is still refused.
    expect((await move(maya, home, newId(), work, taken)).status).toBe(409);
  });

  it("answers a resent move ID with the refusal again, even when the other space would take it now", async () => {
    const { maya, jordan, home, work } = await setup();
    await join(maya, jordan, work);
    const itemId = newId();
    await run(
      jordan,
      home,
      command({ type: "item.create", payload: { itemId, kind: "todo", title: "Again" } }),
    );
    const jordanId = await meId(jordan);
    const moveId = newId();
    await runInDurableObject(roomOf(home), async (room: SpaceRoom, state) => {
      const real = (room as unknown as { env: unknown }).env;
      Object.defineProperty(room, "env", {
        value: fakeSpaces(() => Promise.reject(new Error("unreachable"))),
        configurable: true,
      });
      await room.moveOut(moveId, itemId, work, jordanId);
      expect((await jordan.post(`/spaces/${work}/members/${jordanId}/remove`)).status).toBe(200);
      Object.defineProperty(room, "env", { value: real, configurable: true });
      state.storage.sql.exec("UPDATE outbox SET retry_at = ?", Date.now());
      await room.alarm();
    });
    await join(maya, jordan, work);
    // The phone resends the move it never heard the end of.
    const again = await move(jordan, home, itemId, work, moveId);
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: "The other space didn't take it, so it's back here." });
    expect(titlesIn(await log(jordan, home))).toEqual(["Again"]);
    expect(JSON.stringify(await log(maya, work))).not.toContain("Again");
    // A new ID is a new move.
    expect((await move(jordan, home, itemId, work)).status).toBe(200);
  });

  it("gives an item back to someone who left while it was on its way", async () => {
    const { maya, jordan, home, work } = await setup();
    await join(maya, jordan, work);
    const itemId = newId();
    await run(
      jordan,
      home,
      command({ type: "item.create", payload: { itemId, kind: "todo", title: "Mine" } }),
    );
    const jordanId = await meId(jordan);
    await runInDurableObject(roomOf(home), async (room: SpaceRoom, state) => {
      Object.defineProperty(room, "env", {
        value: fakeSpaces(() => Promise.reject(new Error("unreachable"))),
        configurable: true,
      });
      await room.moveOut(newId(), itemId, work, jordanId);
      expect((await jordan.post(`/spaces/${home}/members/${jordanId}/remove`)).status).toBe(200);
      Object.defineProperty(room, "env", {
        value: fakeSpaces(async () => ({ ok: false, reason: "no" })),
        configurable: true,
      });
      state.storage.sql.exec("UPDATE outbox SET retry_at = ?", Date.now());
      await room.alarm();
      // Still in the space, owned by them, as with anything else a person leaves behind.
      expect(
        (room as unknown as { load(): { items: Record<string, unknown> } }).load().items[itemId],
      ).toBeTruthy();
    });
  });

  it("brings the item back when the person left the other space meanwhile", async () => {
    const { maya, jordan, home, work } = await setup();
    await join(maya, jordan, work);
    const itemId = newId();
    await run(
      jordan,
      home,
      command({ type: "item.create", payload: { itemId, kind: "todo", title: "Back" } }),
    );
    const jordanId = await meId(jordan);
    await runInDurableObject(roomOf(home), async (room: SpaceRoom, state) => {
      const real = (room as unknown as { env: unknown }).env;
      Object.defineProperty(room, "env", {
        value: fakeSpaces(() => Promise.reject(new Error("unreachable"))),
        configurable: true,
      });
      await room.moveOut(newId(), itemId, work, jordanId);
      expect((await jordan.post(`/spaces/${work}/members/${jordanId}/remove`)).status).toBe(200);
      Object.defineProperty(room, "env", { value: real, configurable: true });
      state.storage.sql.exec("UPDATE outbox SET retry_at = ?", Date.now());
      await room.alarm();
    });
    expect(titlesIn(await log(jordan, home))).toEqual(["Back"]);
    expect(JSON.stringify(await log(maya, work))).not.toContain("Back");
  });

  it("lets only one of two moves of the same item through", async () => {
    const { maya, sam, home, work } = await setup();
    const third = await spaceOf(maya, "Third");
    const itemId = newId();
    await run(
      maya,
      home,
      command({ type: "item.create", payload: { itemId, kind: "todo", title: "Twice" } }),
    );
    const [a, b] = await Promise.all([move(maya, home, itemId, work), move(maya, home, itemId, third)]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const inWork = titlesIn(await log(sam, work)).length;
    const inThird = titlesIn(await log(maya, third)).length;
    expect(inWork + inThird).toBe(1);
    expect(titlesIn(await log(maya, home))).toEqual([]);
  });

  it("refuses edits and ticks to an item that is on its way", async () => {
    const { maya, home, work } = await setup();
    const itemId = newId();
    await run(
      maya,
      home,
      command({ type: "item.create", payload: { itemId, kind: "todo", title: "Fixed" } }),
    );
    const mayaId = await meId(maya);
    await runInDurableObject(roomOf(home), async (room: SpaceRoom) => {
      Object.defineProperty(room, "env", {
        value: fakeSpaces(() => Promise.reject(new Error("unreachable"))),
        configurable: true,
      });
      await room.moveOut(newId(), itemId, work, mayaId);
    });
    const edit = await run(maya, home, command({ type: "item.edit", payload: { itemId, title: "Changed" } }));
    const tick = await run(
      maya,
      home,
      command({ type: "item.complete", payload: { itemId, on: "2026-10-16" } }),
    );
    const body = JSON.stringify([await edit.json(), await tick.json()]);
    expect(body).not.toContain('"ok":true');
    expect(JSON.stringify(await log(maya, home))).not.toContain("Changed");
  });

  /** Maya's private item with a line Jordan reacted to, waiting to move while the other space is out of reach. */
  async function waitingWithReaction() {
    const { maya, jordan, home, work } = await setup();
    const itemId = newId();
    await run(
      maya,
      home,
      command({ type: "item.create", payload: { itemId, kind: "todo", title: "Plan" } }),
      command({ type: "item.update", payload: { itemId, body: "progress" } }),
    );
    const line = (await log(maya, home)).events.find((e) => e.type === "message.posted");
    if (line?.type !== "message.posted") throw new Error("no line");
    await run(
      jordan,
      home,
      command({ type: "reaction.toggle", payload: { messageId: line.payload.message.id, emoji: "👍" } }),
    );
    await run(maya, home, command({ type: "item.visibility", payload: { itemId, visibility: "owner" } }));
    return { maya, jordan, home, work, itemId, mayaId: await meId(maya), jordanId: await meId(jordan) };
  }
  const reactionsBy = async (who: Client, spaceId: string, userId: string) =>
    (await log(who, spaceId)).events.filter(
      (e) => e.type === "reaction.toggled" && e.payload.userId === userId,
    );
  const unreachable = () => fakeSpaces(() => Promise.reject(new Error("unreachable")));
  const refusing = () => fakeSpaces(async () => ({ ok: false, reason: "no" }));
  const useEnv = (room: SpaceRoom, value: unknown) =>
    Object.defineProperty(room, "env", { value, configurable: true });

  it("does not bring back a deleted person's reaction when a refused move returns the lines", async () => {
    const { maya, home, work, itemId, mayaId, jordanId } = await waitingWithReaction();
    await runInDurableObject(roomOf(home), async (room: SpaceRoom, state) => {
      useEnv(room, unreachable());
      await room.moveOut(newId(), itemId, work, mayaId);
      await room.eraseMember(jordanId);
      useEnv(room, refusing());
      state.storage.sql.exec("UPDATE outbox SET retry_at = ?", Date.now());
      await room.alarm();
      const st = (room as unknown as { load(): { reactions: Record<string, unknown> } }).load();
      expect(JSON.stringify(st.reactions)).not.toContain(jordanId);
    });
    expect(await reactionsBy(maya, home, jordanId)).toEqual([]);
    expect(JSON.stringify(await log(maya, home))).toContain("progress");
  });

  it("does not replay a deleted person's reaction when they are erased while the answer is awaited", async () => {
    const { maya, home, work, itemId, mayaId, jordanId } = await waitingWithReaction();
    await runInDurableObject(roomOf(home), async (room: SpaceRoom) => {
      let release!: () => void;
      let started!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const begun = new Promise<void>((r) => (started = r));
      useEnv(
        room,
        fakeSpaces(async () => {
          started();
          await gate;
          return { ok: false, reason: "no" };
        }),
      );
      const moving = room.moveOut(newId(), itemId, work, mayaId);
      await begun;
      await room.eraseMember(jordanId);
      release();
      expect((await moving).ok).toBe(false);
    });
    expect(await reactionsBy(maya, home, jordanId)).toEqual([]);
  });

  it("forgets a deleted person's moves", async () => {
    const { maya, jordan, home, work } = await setup();
    await join(maya, jordan, work);
    const itemId = newId();
    await run(jordan, home, command({ type: "item.create", payload: { itemId, kind: "todo", title: "J" } }));
    const jordanId = await meId(jordan);
    await runInDurableObject(roomOf(home), async (room: SpaceRoom, state) => {
      useEnv(room, unreachable());
      await room.moveOut(newId(), itemId, work, jordanId);
      await room.eraseMember(jordanId);
      const count = (t: string) =>
        state.storage.sql.exec(`SELECT 1 FROM ${t} WHERE actor_id = ?`, jordanId).toArray().length;
      expect(count("moves")).toBe(0);
      expect(count("outbox")).toBe(0);
    });
  });

  it("answers every resend of a move that was refused meanwhile with the refusal", async () => {
    const { maya, home, work, itemId, mayaId } = await waitingWithReaction();
    await runInDurableObject(roomOf(home), async (room: SpaceRoom) => {
      const moveId = newId();
      useEnv(room, unreachable());
      await room.moveOut(moveId, itemId, work, mayaId);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      useEnv(
        room,
        fakeSpaces(async () => {
          await gate;
          return { ok: false, reason: "no" };
        }),
      );
      const both = Promise.all([
        room.moveOut(moveId, itemId, work, mayaId),
        room.moveOut(moveId, itemId, work, mayaId),
      ]);
      await new Promise((r) => setTimeout(r, 20));
      release();
      const [a, b] = await both;
      expect(a.ok).toBe(false);
      expect(b.ok).toBe(false);
    });
    void maya;
  });

  it("refuses a new item with the ID of one that is on its way", async () => {
    const { maya, jordan, home, work, itemId, mayaId } = await waitingWithReaction();
    await runInDurableObject(roomOf(home), async (room: SpaceRoom) => {
      useEnv(room, unreachable());
      await room.moveOut(newId(), itemId, work, mayaId);
    });
    const res = await run(
      jordan,
      home,
      command({ type: "item.create", payload: { itemId, kind: "todo", title: "Squatter" } }),
    );
    expect(JSON.stringify(await res.json())).not.toContain('"ok":true');
    // The item still comes back whole when refused.
    await runInDurableObject(roomOf(home), async (room: SpaceRoom, state) => {
      useEnv(room, refusing());
      state.storage.sql.exec("UPDATE outbox SET retry_at = ?", Date.now());
      await room.alarm();
    });
    expect(JSON.stringify(await log(maya, home))).toContain("Plan");
    expect(JSON.stringify(await log(maya, home))).not.toContain("Squatter");
  });

  it("never lets a very long private history stop the move, and keeps the newest lines", async () => {
    const { maya, home, work } = await setup();
    const mayaId = await meId(maya);
    const itemId = newId();
    await run(
      maya,
      home,
      command({ type: "item.create", payload: { itemId, kind: "todo", title: "Long", visibility: "owner" } }),
    );
    const warnings: string[] = [];
    const orig = console.warn;
    console.warn = (...a: unknown[]) => void warnings.push(JSON.stringify(a));
    try {
      await runInDurableObject(roomOf(home), async (room: SpaceRoom, state) => {
        const sql = state.storage.sql;
        let seq = sql.exec<{ m: number }>("SELECT MAX(seq) AS m FROM events").one().m;
        const body = "x".repeat(4000);
        for (let i = 0; i < 700; i++) {
          const message = {
            id: newId(),
            seq: 0,
            authorId: mayaId,
            kind: "update",
            body: `${i}:${body}`,
            itemId,
            createdAt: new Date().toISOString(),
          };
          sql.exec(
            "INSERT INTO events (seq, type, actor_id, command_id, at, payload) VALUES (?, 'message.posted', ?, NULL, ?, ?)",
            ++seq,
            mayaId,
            message.createdAt,
            JSON.stringify({ message }),
          );
        }
        (room as unknown as { dropSnapshot(): void; state: unknown }).dropSnapshot();
        (room as unknown as { state: unknown }).state = null;
        useEnv(room, unreachable());
        expect(await room.moveOut(newId(), itemId, work, mayaId)).toEqual({ ok: true, delivered: false });
        const size = sql.exec<{ n: number }>("SELECT LENGTH(lines) AS n FROM outbox").one().n;
        expect(size).toBeLessThan(1_000_000);
        useEnv(room, refusing());
        sql.exec("UPDATE outbox SET retry_at = ?", Date.now());
        await room.alarm();
      });
    } finally {
      console.warn = orig;
    }
    const lines = (await log(maya, home)).events.filter((e) => e.type === "message.posted");
    expect(lines.length).toBeGreaterThan(100);
    expect(lines.length).toBeLessThan(700);
    expect(JSON.stringify(lines.at(-1))).toContain("699:");
    expect(warnings.join("")).toMatch(/lines_left_behind/);
    expect(warnings.join("")).not.toContain("xxxx");
  });
});
