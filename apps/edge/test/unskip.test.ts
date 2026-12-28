import { SELF } from "cloudflare:test";
import { applyEvents, emptySpace, newId } from "@buildpair/domain";
import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, type SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { type Client, command, join, openSocket, signIn } from "./helpers";

type Batch = { events: SpaceEvent[] };
type Results = { results: { ok: boolean; reason?: string }[] };

const run = async (who: Client, spaceId: string, ...cmds: ReturnType<typeof command>[]) =>
  (await (await who.post(`/spaces/${spaceId}/commands`, { commands: cmds })).json()) as Results;
const events = async (who: Client, spaceId: string) =>
  ((await (await who.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch).events;

async function setup() {
  const maya = await signIn(`maya-${newId()}@example.com`);
  const jordan = await signIn(`jordan-${newId()}@example.com`);
  const { id } = (await (await maya.post("/spaces", { name: "Life", purpose: "Me" })).json()) as {
    id: string;
  };
  await join(maya, jordan, id);
  return { maya, jordan, id };
}

const bins = (itemId: string, title = "Bins", visibility: "space" | "owner" = "space") =>
  command({
    type: "item.create",
    payload: {
      itemId,
      kind: "todo",
      title,
      visibility,
      dueOn: "2026-10-12",
      repeat: { kind: "days", every: 1 },
    },
  });

describe("undoing a skip in a space", () => {
  it("takes the line away for everyone, and the room works out the old date and refuses the rest", async () => {
    const { maya, jordan, id } = await setup();
    const itemId = newId();
    await run(
      maya,
      id,
      bins(itemId),
      command({ type: "item.skip", payload: { itemId, on: "2026-10-12", reason: "busy" } }),
    );
    const lines = (await events(jordan, id)).filter((e) => e.type === "message.posted");
    expect(lines.some((e) => e.type === "message.posted" && e.payload.message.kind === "skip")).toBe(true);
    // Someone else can't, and a made-up day does nothing.
    const other = await run(
      jordan,
      id,
      command({ type: "item.unskip", payload: { itemId, on: "2026-10-12" } }),
    );
    expect(other.results[0]?.ok).toBe(false);
    const forged = await run(
      maya,
      id,
      command({ type: "item.unskip", payload: { itemId, on: "2020-01-01" } }),
    );
    expect(forged.results[0]?.ok).toBe(true);
    expect((await events(maya, id)).some((e) => e.type === "item.unskipped")).toBe(false);
    // Undo, twice (a double tap): one event.
    const undo = await run(
      maya,
      id,
      command({ type: "item.unskip", payload: { itemId, on: "2026-10-12" } }),
      command({ type: "item.unskip", payload: { itemId, on: "2026-10-12" } }),
    );
    expect(undo.results.map((r) => r.ok)).toEqual([true, true]);
    for (const who of [maya, jordan]) {
      const log = await events(who, id);
      expect(log.filter((e) => e.type === "item.unskipped")).toHaveLength(1);
    }
    // Skipped then ticked meanwhile (a tick on the next day, from another device): the undo is refused.
    await run(
      maya,
      id,
      command({ type: "item.skip", payload: { itemId, on: "2026-10-12", reason: null } }),
      command({ type: "item.complete", payload: { itemId, on: "2026-10-13" } }),
    );
    const late = await run(maya, id, command({ type: "item.unskip", payload: { itemId, on: "2026-10-12" } }));
    expect(late.results[0]?.ok).toBe(false);
  });

  it("undoes a habit's skip for everyone, once, when two devices ask, and never for someone else", async () => {
    const { maya, jordan, id } = await setup();
    const itemId = newId();
    const undo = () => command({ type: "item.unskip", payload: { itemId, on: "2026-10-12" } });
    await run(
      maya,
      id,
      command({
        type: "item.create",
        payload: { itemId, kind: "habit", title: "Run", timesPerWeek: 3 },
      }),
      command({ type: "item.skip", payload: { itemId, on: "2026-10-11", reason: "rain" } }),
      command({ type: "item.skip", payload: { itemId, on: "2026-10-12", reason: "tired" } }),
    );
    expect((await run(jordan, id, undo())).results[0]?.ok).toBe(false);
    const both = await Promise.all([run(maya, id, undo()), run(maya, id, undo())]);
    expect(both.map((r) => r.results[0]?.ok)).toEqual([true, true]);
    for (const who of [maya, jordan]) {
      const log = await events(who, id);
      expect(log.filter((e) => e.type === "item.unskipped")).toHaveLength(1);
      const s = applyEvents(emptySpace(), log);
      expect(s.items[itemId]?.skippedOn).toEqual(["2026-10-11"]);
      expect(s.messages.filter((m) => m.kind === "skip").map((m) => m.body)).toEqual(["rain"]);
    }
  });

  it("never sends a private item's skip or undo to anyone else, live or after the fact", async () => {
    const { maya, jordan, id } = await setup();
    const itemId = newId();
    const socket = await openSocket(jordan, id);
    socket.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: 0 });
    await socket.waitFor((m) => m.t === "events");
    await run(
      maya,
      id,
      bins(itemId, "Therapy", "owner"),
      command({ type: "item.skip", payload: { itemId, on: "2026-10-12", reason: "tired" } }),
      command({ type: "item.unskip", payload: { itemId, on: "2026-10-12" } }),
    );
    // Something public afterwards, so we know the room has sent everything it was going to.
    await run(maya, id, command({ type: "message.send", payload: { messageId: newId(), body: "hello" } }));
    await socket.waitFor((m) => m.t === "events" && JSON.stringify(m).includes("hello"));
    const live = JSON.stringify(socket.received);
    expect(live).not.toContain(itemId);
    expect(live).not.toContain("item.unskipped");
    expect(live).not.toContain("Therapy");
    const later = JSON.stringify(await events(jordan, id));
    expect(later).not.toContain(itemId);
    expect(later).not.toContain("item.unskipped");
    // The owner has all of it.
    const mine = (await events(maya, id)).map((e) => e.type);
    expect(mine).toContain("item.skipped");
    expect(mine).toContain("item.unskipped");
    socket.ws.close();
  });
});

describe("clients too old to read this version", () => {
  it("are refused on the HTTPS catch-up too, with the same words as the socket", async () => {
    const { maya, id } = await setup();
    // An app from before the check sends no version at all (the test client adds one, so ask directly).
    const none = await SELF.fetch(`http://localhost:8787/spaces/${id}/events?after=0`, {
      headers: { cookie: maya.cookie, origin: "http://localhost:8081" },
    });
    expect(none.status).toBe(426);
    for (const query of [`&v=${MIN_PROTOCOL_VERSION - 1}`, "&v=abc", `&v=${PROTOCOL_VERSION + 1}`]) {
      const res = await maya.get(`/spaces/${id}/events?after=0${query}`);
      expect(res.status).toBe(426);
      expect(((await res.json()) as { error: string }).error).toBe(
        "Please update Buildpair to keep syncing.",
      );
    }
    const ok = await maya.get(`/spaces/${id}/events?after=0&v=${PROTOCOL_VERSION}`);
    expect(ok.status).toBe(200);
  });

  it("get no live events on a socket whose hello was refused", async () => {
    const { maya, jordan, id } = await setup();
    const old = await openSocket(jordan, id);
    old.send({ t: "hello", v: MIN_PROTOCOL_VERSION - 1, afterSeq: 0 });
    await old.waitFor((m) => m.t === "error");
    const fine = await openSocket(maya, id);
    fine.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: 0 });
    await fine.waitFor((m) => m.t === "events");
    await run(
      maya,
      id,
      command({ type: "message.send", payload: { messageId: newId(), body: "live news" } }),
    );
    await fine.waitFor((m) => m.t === "events" && JSON.stringify(m).includes("live news"));
    expect(JSON.stringify(old.received)).not.toContain("live news");
    old.ws.close();
    fine.ws.close();
  });
});
