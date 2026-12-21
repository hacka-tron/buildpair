import { env, runInDurableObject } from "cloudflare:test";
import { applyEvents, emptySpace, newId, type SpaceState, viewFor } from "@buildpair/domain";
import { PROTOCOL_VERSION, type SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import type { SpaceRoom } from "../src/space-room";
import { type Client, command, join, openSocket, signIn } from "./helpers";

type Batch = { after: number; upTo: number; more?: boolean; events: SpaceEvent[] };
type Inside = { load(): SpaceState };

async function setup() {
  const maya = await signIn(`maya-${newId()}@example.com`);
  const { id: spaceId } = (await (
    await maya.post("/spaces", { name: "Life", purpose: "Family" })
  ).json()) as {
    id: string;
  };
  const run = async (...commands: ReturnType<typeof command>[]) => {
    const res = (await (await maya.post(`/spaces/${spaceId}/commands`, { commands })).json()) as {
      results: { ok: boolean; seq: number; reason?: string }[];
    };
    for (const r of res.results) if (!r.ok) throw new Error(r.reason);
    return res.results.at(-1)!.seq;
  };
  return { maya, spaceId, run };
}

const make = (itemId: string, extra: Record<string, unknown> = {}) =>
  command({
    type: "item.create",
    payload: { itemId, kind: "todo", title: "Secret plan", ...extra } as never,
  });
const setVis = (itemId: string, visibility: "owner" | "space") =>
  command({ type: "item.visibility", payload: { itemId, visibility } });

/** What a device with this cursor is sent, paging as the app does. */
async function pull(who: Client, spaceId: string, start: number): Promise<SpaceEvent[]> {
  const out: SpaceEvent[] = [];
  let after = start;
  for (;;) {
    const b = (await (
      await who.get(`/spaces/${spaceId}/events?after=${after}&from=${start}`)
    ).json()) as Batch;
    out.push(...b.events);
    if (!b.more || b.upTo <= after) return out;
    after = b.upTo;
  }
}

const mentions = (events: unknown, ...ids: string[]) => {
  const text = JSON.stringify(events);
  return ids.some((id) => text.includes(id));
};

describe("going private tells nobody who never had the item", () => {
  it("sends someone who joins later nothing about a goal and its steps", async () => {
    const { maya, spaceId, run } = await setup();
    const goal = newId();
    const step = newId();
    await run(make(goal, { kind: "goal", title: "Pivot" }), make(step, { parentId: goal, title: "Call" }));
    await run(setVis(goal, "owner"));
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await join(maya, jordan, spaceId);
    const events = await pull(jordan, spaceId, 0);
    expect(mentions(events, goal, step)).toBe(false);
    const sock = await openSocket(jordan, spaceId);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: 0 });
    await sock.waitFor((m) => m.t === "events");
    expect(mentions(sock.received, goal, step)).toBe(false);
    sock.ws.close();
  });

  it("still tells someone who had the item, however long they were away, even across a re-share", async () => {
    const { maya, spaceId, run } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await join(maya, jordan, spaceId);
    const item = newId();
    const created = await run(make(item));
    const cursorHad = created; // jordan synced right after it was made
    await run(setVis(item, "owner"));
    const cursorGone = await run(make(newId(), { title: "Other" }));
    await run(setVis(item, "space"));
    const cursorHeldAgain = await run(make(newId(), { title: "Other 2" }));
    await run(setVis(item, "owner"));
    const had = await pull(jordan, spaceId, cursorHad);
    expect(
      had.filter((e) => e.type === "item.visibility" && e.payload.visibility === "owner").length,
    ).toBeGreaterThan(0);
    const again = await pull(jordan, spaceId, cursorHeldAgain);
    expect(again.some((e) => e.type === "item.visibility" && mentions(e, item))).toBe(true);
    // Dropped it already at cursorGone and never saw it shared again: nothing to say.
    const gone = await pull(jordan, spaceId, cursorGone);
    expect(mentions(gone, item)).toBe(false);
    // A device starting over knows nothing of it.
    expect(mentions(await pull(jordan, spaceId, 0), item)).toBe(false);
  });

  it("keeps an item made private from the start invisible", async () => {
    const { maya, spaceId, run } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await join(maya, jordan, spaceId);
    const item = newId();
    await run(make(item, { visibility: "owner" }));
    expect(mentions(await pull(jordan, spaceId, 0), item)).toBe(false);
  });

  it("gives the owner's other device the whole story", async () => {
    const { maya, spaceId, run } = await setup();
    const item = newId();
    await run(make(item));
    await run(setVis(item, "owner"));
    const events = await pull(maya, spaceId, 0);
    expect(events.some((e) => e.type === "item.visibility" && mentions(e, item))).toBe(true);
  });

  it("holds when a long catch-up spans several pages", async () => {
    const { maya, spaceId, run } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await join(maya, jordan, spaceId);
    const item = newId();
    const created = await run(make(item));
    const other = newId();
    await run(make(other, { title: "Shared" }));
    const mayaId = ((await (await maya.get("/me")).json()) as { id: string }).id;
    // Fill several pages in one commit.
    await runInDurableObject(env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId)), (room) => {
      const inside = room as unknown as { commit(events: unknown[]): void };
      inside.commit(
        Array.from({ length: 1100 }, (_, i) => ({
          type: "item.edited",
          actorId: mayaId,
          commandId: null,
          at: new Date().toISOString(),
          payload: { itemId: other, changes: { notes: `n${i}` } },
        })),
      );
    });
    await run(setVis(item, "owner"));
    // A new device: no page of it may mention the item.
    expect(mentions(await pull(jordan, spaceId, 0), item)).toBe(false);
    // A device that had it before the long stretch still loses it.
    expect(mentions(await pull(jordan, spaceId, created), item)).toBe(true);
  });
});

describe("devices end up showing what the server says they may see", () => {
  it("matches viewFor for many random logs and cursors", async () => {
    let seed = 1234567;
    const rnd = (n: number) => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return Math.floor((seed / 4294967296) * n);
    };
    for (let round = 0; round < 12; round++) {
      const { maya, spaceId, run: strict } = await setup();
      // Some random changes are refused (the item is finished); that is part of the mix.
      const run = (...c: ReturnType<typeof command>[]) => strict(...c).catch(() => 0);
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      await join(maya, jordan, spaceId);
      const jordanId = ((await (await jordan.get("/me")).json()) as { id: string }).id;
      const tops: string[] = [];
      const stepsOf: Record<string, string> = {};
      const devices = Array.from({ length: 3 }, () => ({
        state: emptySpace() as SpaceState,
        cursor: 0,
        held: new Set<string>(),
      }));
      const sync = async (d: (typeof devices)[number]) => {
        const start = d.cursor;
        for (;;) {
          const b = (await (
            await jordan.get(`/spaces/${spaceId}/events?after=${d.cursor}&from=${start}`)
          ).json()) as Batch;
          for (const e of b.events) {
            if (e.type === "item.visibility" && e.payload.visibility === "owner")
              for (const id of e.payload.itemIds) expect(d.held.has(id)).toBe(true);
            d.state = viewFor(applyEvents(d.state, [e]), jordanId);
            for (const id of Object.keys(d.state.items)) d.held.add(id);
          }
          const done = !b.more || b.upTo <= d.cursor;
          d.cursor = Math.max(d.cursor, b.upTo);
          if (done) return;
        }
      };
      for (let step = 0; step < 40; step++) {
        const pick = rnd(10);
        if (pick < 2 || tops.length === 0) {
          const id = newId();
          const isGoal = rnd(3) === 0;
          const cmds = [
            make(id, { kind: isGoal ? "goal" : "todo", visibility: rnd(4) === 0 ? "owner" : "space" }),
          ];
          if (isGoal) {
            const sid = newId();
            cmds.push(make(sid, { parentId: id, title: "Step" }));
            stepsOf[id] = sid;
          }
          tops.push(id);
          await run(...cmds);
        } else if (pick < 6) {
          const id = tops[rnd(tops.length)]!;
          await run(setVis(id, rnd(2) ? "owner" : "space"));
        } else if (pick < 7) {
          const id = tops[rnd(tops.length)]!;
          await run(command({ type: "item.edit", payload: { itemId: id, notes: `n${step}` } }));
        } else if (pick < 8) {
          const id = tops[rnd(tops.length)]!;
          if (!stepsOf[id])
            await run(command({ type: "item.complete", payload: { itemId: id, on: "2026-12-01" } })).catch(
              () => 0,
            );
        } else {
          const d = devices[rnd(devices.length)]!;
          await sync(d);
        }
      }
      const server = await runInDurableObject(
        env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId)),
        async (room: SpaceRoom) => (room as unknown as Inside).load(),
      );
      const want = viewFor(server, jordanId);
      for (const d of devices) {
        await sync(d);
        expect(Object.keys(d.state.items).sort()).toEqual(Object.keys(want.items).sort());
        expect(d.state.messages.map((m) => m.id).sort()).toEqual(want.messages.map((m) => m.id).sort());
      }
    }
  });
});
