import { env, runInDurableObject } from "cloudflare:test";
import { applyEvents, emptySpace, newId, type SpaceState, viewFor } from "@buildpair/domain";
import { PROTOCOL_VERSION, type SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import type { SpaceRoom } from "../src/space-room";
import { type Client, command, join, openSocket, PASSWORD, signIn } from "./helpers";

type Batch = { after: number; upTo: number; more?: boolean; events: SpaceEvent[] };
type Inside = { load(): SpaceState };

const spaceOf = async (owner: Client, name: string) =>
  ((await (await owner.post("/spaces", { name, purpose: "Testing" })).json()) as { id: string }).id;
const run = async (who: Client, spaceId: string, ...cmds: ReturnType<typeof command>[]) => {
  const res = (await (await who.post(`/spaces/${spaceId}/commands`, { commands: cmds })).json()) as {
    results: { ok: boolean; seq: number; reason?: string }[];
  };
  for (const r of res.results) if (!r.ok) throw new Error(r.reason);
  return res.results.at(-1)!.seq;
};
const make = (itemId: string, extra: Record<string, unknown> = {}) =>
  command({ type: "item.create", payload: { itemId, kind: "todo", title: "Quiet plan", ...extra } as never });
const setVis = (itemId: string, visibility: "owner" | "space") =>
  command({ type: "item.visibility", payload: { itemId, visibility } });
const del = (itemId: string) => command({ type: "item.delete", payload: { itemId } });
const move = (who: Client, from: string, itemId: string, toSpaceId: string, moveId = newId()) =>
  who.post(`/spaces/${from}/items/${itemId}/move`, { moveId, toSpaceId });
const meId = async (who: Client) => ((await (await who.get("/me")).json()) as { id: string }).id;
const mentions = (events: unknown, ...ids: string[]) => ids.some((id) => JSON.stringify(events).includes(id));

/** A person's device: what it holds after a catch-up, over HTTPS or the socket. */
function device(who: Client, spaceId: string, userId: string) {
  const d = { state: emptySpace() as SpaceState, cursor: 0 };
  const apply = (events: SpaceEvent[], upTo: number) => {
    for (const e of events) d.state = viewFor(applyEvents(d.state, [e]), userId);
    d.cursor = Math.max(d.cursor, upTo);
  };
  return {
    d,
    async http() {
      for (;;) {
        const b = (await (await who.get(`/spaces/${spaceId}/events?after=${d.cursor}`)).json()) as Batch;
        apply(b.events, b.upTo);
        if (!b.more || b.upTo <= d.cursor) return;
      }
    },
    async socket() {
      const sock = await openSocket(who, spaceId);
      sock.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: d.cursor });
      await sock.waitFor((m) => m.t === "events");
      await new Promise((r) => setTimeout(r, 40));
      for (const m of sock.received) if (m.t === "events") apply(m.events, m.upTo);
      sock.ws.close();
    },
  };
}

async function setup() {
  const maya = await signIn(`maya-${newId()}@example.com`);
  const jordan = await signIn(`jordan-${newId()}@example.com`);
  const home = await spaceOf(maya, "Home");
  await join(maya, jordan, home);
  return { maya, jordan, home, jordanId: await meId(jordan) };
}

const logOf = async (who: Client, spaceId: string, after = 0) =>
  (await (await who.get(`/spaces/${spaceId}/events?after=${after}`)).json()) as Batch;

describe("an item made private and then deleted or moved away", () => {
  for (const transport of ["http", "socket"] as const) {
    it(`leaves an offline device that held it, over ${transport}: goal and steps`, async () => {
      const { maya, jordan, home, jordanId } = await setup();
      const [goal, step] = [newId(), newId()];
      const other = newId();
      await run(
        maya,
        home,
        make(goal, { kind: "goal" }),
        make(step, { parentId: goal }),
        make(other, { title: "Shared" }),
      );
      const j = device(jordan, home, jordanId);
      await j.http();
      expect(j.d.state.items[goal]).toBeDefined();
      expect(j.d.state.items[step]).toBeDefined();
      await run(maya, home, setVis(goal, "owner"));
      await run(maya, home, del(goal));
      await j[transport]();
      expect(j.d.state.items[goal]).toBeUndefined();
      expect(j.d.state.items[step]).toBeUndefined();
      expect(j.d.state.items[other]).toBeDefined();
      expect(mentions(j.d.state, "Quiet plan")).toBe(false);
    });
  }

  it("removes a goal moved to another space, and a goal whose move was refused then comes back", async () => {
    const { maya, jordan, home, jordanId } = await setup();
    const work = await spaceOf(maya, "Work");
    const [goal, step, back] = [newId(), newId(), newId()];
    await run(
      maya,
      home,
      make(goal, { kind: "goal" }),
      make(step, { parentId: goal }),
      make(back, { title: "Returning plan" }),
    );
    const j = device(jordan, home, jordanId);
    await j.http();
    await run(maya, home, setVis(goal, "owner"), setVis(back, "owner"));
    expect((await move(maya, home, goal, work)).status).toBe(200);
    // A refused move: the other space already used this move ID.
    const third = await spaceOf(maya, "Third");
    const decoy = newId();
    await run(maya, third, make(decoy));
    const taken = newId();
    expect((await move(maya, third, decoy, work, taken)).status).toBe(200);
    expect((await move(maya, home, back, work, taken)).status).toBe(409);
    await j.http();
    expect(j.d.state.items[goal]).toBeUndefined();
    expect(j.d.state.items[step]).toBeUndefined();
    expect(j.d.state.items[back]).toBeUndefined();
    // The returned private item is still its owner's, and deleting it afterwards still tells the device.
    const m = device(maya, home, await meId(maya));
    await m.http();
    expect(m.d.state.items[back]?.visibility).toBe("owner");
    const k = device(jordan, home, jordanId);
    await run(maya, home, setVis(back, "space"));
    await k.http();
    expect(k.d.state.items[back]).toBeDefined();
    await run(maya, home, setVis(back, "owner"));
    await run(maya, home, del(back));
    await k.http();
    expect(k.d.state.items[back]).toBeUndefined();
  });

  it("removes a step deleted alone, with its goal staying private", async () => {
    const { maya, jordan, home, jordanId } = await setup();
    const [goal, step] = [newId(), newId()];
    await run(maya, home, make(goal, { kind: "goal" }), make(step, { parentId: goal }));
    const j = device(jordan, home, jordanId);
    await j.http();
    await run(maya, home, setVis(goal, "owner"));
    await run(maya, home, del(step));
    await j.socket();
    expect(j.d.state.items[step]).toBeUndefined();
    expect(j.d.state.items[goal]).toBeUndefined();
    const m = device(maya, home, await meId(maya));
    await m.http();
    expect(m.d.state.items[goal]?.visibility).toBe("owner");
    expect(m.d.state.items[step]).toBeUndefined();
  });

  it("a returning item shows for everyone whatever order the notice and arrival come in", async () => {
    const { maya, jordan, home, jordanId } = await setup();
    const work = await spaceOf(maya, "Work");
    const item = newId();
    await run(maya, home, make(item));
    const early = device(jordan, home, jordanId);
    await early.http();
    await run(maya, home, setVis(item, "owner"));
    expect((await move(maya, home, item, work)).status).toBe(200);
    expect((await move(maya, work, item, home)).status).toBe(200);
    // Back here as a private item: nobody else sees it. Then shared again.
    await early.http();
    expect(early.d.state.items[item]).toBeUndefined();
    await run(maya, home, setVis(item, "space"));
    await early.http();
    expect(early.d.state.items[item]?.visibility).toBe("space");
    // Cold start and an old device agree.
    const cold = device(jordan, home, jordanId);
    await cold.socket();
    expect(cold.d.state.items[item]?.visibility).toBe("space");
  });

  it("tells people who joined after it went private nothing, however it ends", async () => {
    const { maya, home } = await setup();
    const work = await spaceOf(maya, "Work");
    const [a, b, c] = [newId(), newId(), newId()];
    await run(maya, home, make(a), make(b, { kind: "goal" }), make(c));
    await run(maya, home, setVis(a, "owner"), setVis(b, "owner"), setVis(c, "owner"));
    const late = await signIn(`sam-${newId()}@example.com`);
    await join(maya, late, home);
    await run(maya, home, del(a));
    expect((await move(maya, home, b, work)).status).toBe(200);
    await run(maya, home, make(newId(), { title: "After" }));
    for (const start of [0, 2, 4, 100]) {
      const b1 = await logOf(late, home, start);
      expect(mentions(b1, a, b)).toBe(false);
    }
    const sock = await openSocket(late, home);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: 0 });
    await sock.waitFor((m) => m.t === "events");
    expect(mentions(sock.received, a, b)).toBe(false);
    sock.ws.close();
  });

  it("keeps only IDs of the item in the log", async () => {
    const { maya, home } = await setup();
    const [goal, step] = [newId(), newId()];
    await run(maya, home, make(goal, { kind: "goal", title: "Hidden title", notes: "hidden notes" }));
    await run(maya, home, make(step, { parentId: goal, title: "Hidden step" }));
    await run(maya, home, setVis(goal, "owner"));
    await run(maya, home, del(goal));
    const log = await logOf(maya, home);
    const kept = log.events.filter((e) => e.type === "item.visibility");
    expect(kept).toHaveLength(1);
    expect(kept[0]!.payload).toMatchObject({ visibility: "owner", items: [], messages: [], reactions: {} });
    const text = JSON.stringify(log);
    for (const secret of ["Hidden title", "hidden notes", "Hidden step"]) expect(text).not.toContain(secret);
  });

  it("leaves what it leaves today for an item that was private from the start", async () => {
    const { maya, home } = await setup();
    const item = newId();
    await run(maya, home, make(item, { visibility: "owner" }));
    await run(maya, home, del(item));
    const log = await logOf(maya, home);
    expect(log.events.filter((e) => e.type === "item.visibility")).toEqual([]);
    expect(log.events.filter((e) => e.type === "item.deleted")).toHaveLength(1);
    expect(JSON.stringify(log.events.filter((e) => e.type !== "item.deleted"))).not.toContain(item);
  });

  it("replays the log, and a snapshot, to the same state for the owner, a member and the room", async () => {
    const { maya, jordan, home, jordanId } = await setup();
    const mayaId = await meId(maya);
    const [goal, step] = [newId(), newId()];
    await run(maya, home, make(goal, { kind: "goal" }), make(step, { parentId: goal }));
    await run(maya, home, command({ type: "item.complete", payload: { itemId: step, on: "2026-12-01" } }));
    await run(maya, home, setVis(goal, "owner"));
    await run(maya, home, del(goal));
    const log = (await logOf(maya, home)).events;
    const room = await runInDurableObject(
      env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(home)),
      async (r: SpaceRoom) => (r as unknown as Inside).load(),
    );
    const replay = applyEvents(emptySpace(), log);
    expect(replay).toEqual(room);
    for (const id of [mayaId, jordanId]) expect(viewFor(replay, id)).toEqual(viewFor(room, id));
    for (const rec of [replay.rolledFrom, replay.tickLines, replay.skippedFrom, replay.reactions])
      expect(mentions(rec, goal, step)).toBe(false);
    expect(mentions(replay.items, goal, step)).toBe(false);
    // And a replay through a snapshot taken partway.
    const cut = log.findIndex((e) => e.type === "item.visibility");
    const half = applyEvents(emptySpace(), log.slice(0, cut));
    expect(applyEvents(JSON.parse(JSON.stringify(half)) as SpaceState, log.slice(cut))).toEqual(replay);
    void jordan;
  });

  it("takes the items off a device when the owner deletes their account", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const space = await spaceOf(jordan, "Theirs");
    await join(jordan, maya, space);
    const jordanId = await meId(jordan);
    const [goal, step] = [newId(), newId()];
    await run(maya, space, make(goal, { kind: "goal" }), make(step, { parentId: goal }));
    const j = device(jordan, space, jordanId);
    await j.http();
    await run(maya, space, setVis(goal, "owner"));
    await run(maya, space, del(goal));
    expect((await maya.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    await j.http();
    expect(j.d.state.items[goal]).toBeUndefined();
    expect(j.d.state.items[step]).toBeUndefined();
    expect(mentions(await logOf(jordan, space), goal, step)).toBe(false);
  });
});

describe("devices match viewFor after random private items are deleted or moved", () => {
  it("matches for many random logs", async () => {
    let seed = 987654;
    const rnd = (n: number) => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return Math.floor((seed / 4294967296) * n);
    };
    for (let round = 0; round < 6; round++) {
      const { maya, jordan, home, jordanId } = await setup();
      const work = await spaceOf(maya, "Work");
      const third = await spaceOf(maya, "Third");
      const tops: string[] = [];
      const stepOf: Record<string, string> = {};
      const devices = Array.from({ length: 3 }, () => device(jordan, home, jordanId));
      const safe = (p: Promise<unknown>) => p.catch(() => 0);
      for (let step = 0; step < 30; step++) {
        const pick = rnd(14);
        if (pick < 3 || tops.length === 0) {
          const id = newId();
          const goal = rnd(2) === 0;
          const cmds = [make(id, { kind: goal ? "goal" : "todo" })];
          if (goal) {
            stepOf[id] = newId();
            cmds.push(make(stepOf[id]!, { parentId: id }));
          }
          tops.push(id);
          await safe(run(maya, home, ...cmds));
        } else if (pick < 6) {
          await safe(run(maya, home, setVis(tops[rnd(tops.length)]!, rnd(3) ? "owner" : "space")));
        } else if (pick < 8) {
          const id = tops[rnd(tops.length)]!;
          if (rnd(3)) await safe(run(maya, home, setVis(id, "owner")));
          await safe(run(maya, home, del(rnd(3) === 0 && stepOf[id] ? stepOf[id]! : id)));
        } else if (pick < 9) {
          const id = tops[rnd(tops.length)]!;
          if (rnd(3)) await safe(run(maya, home, setVis(id, "owner")));
          await safe(move(maya, home, id, work));
        } else if (pick < 10) {
          // Moving back from the other space, or a refused move.
          const id = tops[rnd(tops.length)]!;
          await safe(move(maya, work, id, home));
        } else if (pick < 11) {
          const id = tops[rnd(tops.length)]!;
          const taken = newId();
          const decoy = newId();
          await safe(run(maya, third, make(decoy)));
          await safe(move(maya, third, decoy, work, taken));
          await safe(move(maya, home, id, work, taken));
        } else {
          const d = devices[rnd(devices.length)]!;
          await (rnd(2) ? d.http() : d.socket());
        }
      }
      const server = await runInDurableObject(
        env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(home)),
        async (r: SpaceRoom) => (r as unknown as Inside).load(),
      );
      const want = viewFor(server, jordanId);
      for (const d of devices) {
        await d.http();
        expect(Object.keys(d.d.state.items).sort()).toEqual(Object.keys(want.items).sort());
        expect(d.d.state.messages.map((m) => m.id).sort()).toEqual(want.messages.map((m) => m.id).sort());
      }
    }
  }, 120_000);
});
