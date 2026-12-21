import { env, runInDurableObject } from "cloudflare:test";
import { applyEvents, emptySpace, newId, type SpaceState } from "@buildpair/domain";
import {
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  type SpaceEvent,
  type SpaceSymbol,
  symbolFromText,
} from "@buildpair/protocol";
import { describe, expect, it, vi } from "vitest";
import type { SpaceRoom } from "../src/space-room";
import { type Client, command, join, openSocket, signIn } from "./helpers";

type Inside = { state: SpaceState | null; load(): SpaceState };
type Listed = { id: string; name: string; symbol: SpaceSymbol | null; color: string | null };
const icon = { kind: "icon", name: "boat" } as const;
const emoji = { kind: "emoji", value: "💪🏽" } as const;

async function makeSpace(name = "Life") {
  const maya = await signIn(`maya-${newId()}@example.com`);
  const res = await maya.post("/spaces", { name, purpose: "Family, health and the house" });
  const { id } = (await res.json()) as { id: string };
  return { maya, spaceId: id };
}
const edit = async (c: Client, spaceId: string, payload: Record<string, unknown>) => {
  const res = await c.post(`/spaces/${spaceId}/commands`, {
    commands: [command({ type: "space.edit", payload } as never)],
  });
  return ((await res.json()) as { results: { ok: boolean }[] }).results[0]?.ok;
};
const mine = async (c: Client) => ((await (await c.get("/spaces")).json()) as { spaces: Listed[] }).spaces;

describe("a space's symbol", () => {
  it("is picked by the owner, seen by the list, by a member's socket and after the room wakes", async () => {
    const { maya, spaceId } = await makeSpace();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await join(maya, jordan, spaceId);
    expect((await mine(jordan))[0]?.symbol).toBeNull();
    const watcher = await openSocket(jordan, spaceId);
    watcher.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: 0 });
    await watcher.waitFor((m) => m.t === "events");
    expect(await edit(maya, spaceId, { symbol: icon })).toBe(true);
    await watcher.waitFor(
      (m) =>
        m.t === "events" &&
        m.events.some((e) => e.type === "space.edited" && JSON.stringify(e.payload).includes('"boat"')),
    );
    expect((await mine(maya))[0]?.symbol).toEqual(icon);
    expect((await mine(jordan))[0]?.symbol).toEqual(icon);
    expect(await edit(maya, spaceId, { symbol: emoji })).toBe(true);
    expect((await mine(jordan))[0]).toMatchObject({ symbol: emoji, color: null, name: "Life" });
    // Back to automatic.
    expect(await edit(maya, spaceId, { symbol: null })).toBe(true);
    expect((await mine(jordan))[0]?.symbol).toBeNull();
    expect(await edit(maya, spaceId, { symbol: emoji })).toBe(true);
    const stub = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));
    const woken = await runInDurableObject(stub, async (room: SpaceRoom) => {
      const inside = room as unknown as Inside;
      inside.state = null;
      return inside.load();
    });
    expect(woken.symbol).toEqual(emoji);
    watcher.ws.close();
  });

  it("is refused for a supporter, a stranger and anything that is not a symbol", async () => {
    const { maya, spaceId } = await makeSpace();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const sam = await signIn(`sam-${newId()}@example.com`);
    await join(maya, jordan, spaceId);
    expect(await edit(jordan, spaceId, { symbol: icon })).toBe(false);
    expect((await sam.post(`/spaces/${spaceId}/commands`, { commands: [] })).status).toBeGreaterThanOrEqual(
      400,
    );
    for (const symbol of [
      { kind: "icon", name: "rocket" },
      { kind: "emoji", value: "ab" },
      { kind: "emoji", value: "😀😀" },
      { kind: "emoji", value: "7" },
      { kind: "emoji", value: "" },
      { kind: "emoji", value: "😀\u200b" },
      "🏠",
    ]) {
      const res = await maya.post(`/spaces/${spaceId}/commands`, {
        commands: [{ id: newId(), at: new Date().toISOString(), type: "space.edit", payload: { symbol } }],
      });
      expect(res.ok && ((await res.json()) as { results?: { ok: boolean }[] }).results?.[0]?.ok).not.toBe(
        true,
      );
    }
    expect((await mine(maya))[0]?.symbol).toBeNull();
    const log = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as {
      events: SpaceEvent[];
    };
    expect(JSON.stringify(log)).not.toContain("rocket");
  });

  it("keeps old spaces and logs loading, with no symbol", async () => {
    const { maya, spaceId } = await makeSpace();
    expect(await edit(maya, spaceId, { color: "teal" })).toBe(true);
    const list = await mine(maya);
    expect(list[0]).toMatchObject({ color: "teal", symbol: null });
    const log = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as {
      events: SpaceEvent[];
    };
    expect(applyEvents(emptySpace(), log.events).symbol).toBeNull();
  });

  it("reads a row from before the column existed as no symbol, and a damaged one as none", () => {
    expect(symbolFromText(null)).toBeNull();
    expect(symbolFromText("emoji:not an emoji")).toBeNull();
  });

  it("shows on Discover only for a listed space, with the same symbol, and follows changes", async () => {
    const { maya, spaceId } = await makeSpace(`Ledgerly ${newId().slice(-6)}`);
    expect(await edit(maya, spaceId, { symbol: emoji })).toBe(true);
    expect((await maya.post(`/spaces/${spaceId}/listing`, { on: true })).status).toBe(200);
    const sam = await signIn(`sam-${newId()}@example.com`);
    const find = async () =>
      (
        (await (await sam.get("/discover")).json()) as {
          listings: { spaceId: string; symbol: SpaceSymbol | null }[];
        }
      ).listings.find((l) => l.spaceId === spaceId);
    await vi.waitFor(async () => expect((await find())?.symbol).toEqual(emoji));
    expect(await edit(maya, spaceId, { symbol: icon })).toBe(true);
    await vi.waitFor(async () => expect((await find())?.symbol).toEqual(icon));
    // Turned off: nothing about it is left for strangers.
    expect((await maya.post(`/spaces/${spaceId}/listing`, { on: false })).status).toBe(200);
    await vi.waitFor(async () => expect(await find()).toBeUndefined());
  });

  it("is never sent to someone outside the space: invites, their own list and a refused read", async () => {
    const { maya, spaceId } = await makeSpace();
    expect(await edit(maya, spaceId, { symbol: icon })).toBe(true);
    const sam = await signIn(`sam-${newId()}@example.com`);
    expect(JSON.stringify(await mine(sam))).not.toContain("boat");
    const res = await sam.get(`/spaces/${spaceId}/events?after=0`);
    expect(res.ok).toBe(false);
    expect(await res.text()).not.toContain("boat");
    const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
    const asked = await (await sam.post(`/invites/${token}/accept`)).text();
    expect(asked).not.toContain("boat");
  });

  it("raised the protocol so older apps are told to update, and saved copies from before are ignored", async () => {
    expect(MIN_PROTOCOL_VERSION).toBe(PROTOCOL_VERSION);
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(14);
    const { maya, spaceId } = await makeSpace();
    for (let i = 0; i < 4; i++)
      await maya.post(`/spaces/${spaceId}/commands`, {
        commands: [command({ type: "message.send", payload: { messageId: newId(), body: "hi" } })],
      });
    expect(await edit(maya, spaceId, { symbol: icon })).toBe(true);
    const stub = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));
    const woken = await runInDurableObject(stub, async (room: SpaceRoom, state) => {
      const rows = state.storage.sql.exec<{ v: number }>("SELECT v FROM snapshot").toArray();
      // A copy saved by the version before this one (13), without a symbol, claiming to be newer than the log.
      state.storage.sql.exec(
        "INSERT OR REPLACE INTO snapshot (id, seq, v, data) VALUES (1, 99999, ?, ?)",
        (PROTOCOL_VERSION - 1) * 100 + 4,
        JSON.stringify({ ...emptySpace(), seq: 99999, name: "Old copy" }),
      );
      const inside = room as unknown as Inside;
      inside.state = null;
      return { state: inside.load(), rows };
    });
    expect(woken.state.name).toBe("Life");
    expect(woken.state.symbol).toEqual(icon);
  });

  it("reads a current-version copy that has no symbol field", async () => {
    const { maya, spaceId } = await makeSpace();
    for (let i = 0; i < 4; i++)
      await maya.post(`/spaces/${spaceId}/commands`, {
        commands: [command({ type: "message.send", payload: { messageId: newId(), body: "hi" } })],
      });
    const stub = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));
    const state = await runInDurableObject(stub, async (room: SpaceRoom, storage) => {
      const row = storage.storage.sql
        .exec<{ data: string; seq: number }>("SELECT data, seq FROM snapshot WHERE id = 1")
        .toArray()[0];
      if (!row) throw new Error("no copy was saved");
      const { symbol: _, ...old } = JSON.parse(row.data) as SpaceState;
      storage.storage.sql.exec("UPDATE snapshot SET data = ? WHERE id = 1", JSON.stringify(old));
      const inside = room as unknown as Inside;
      inside.state = null;
      return inside.load();
    });
    expect(state.symbol).toBeNull();
    expect(state.name).toBe("Life");
  });
});
