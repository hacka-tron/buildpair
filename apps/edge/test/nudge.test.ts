import { env } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import type { SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { type Client, command, join, signIn } from "./helpers";

type Batch = { events: SpaceEvent[] };

const run = (who: Client, spaceId: string, ...cmds: ReturnType<typeof command>[]) =>
  who.post(`/spaces/${spaceId}/commands`, { commands: cmds });
const log = async (who: Client, spaceId: string) =>
  JSON.stringify(((await (await who.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch).events);

async function setup() {
  const jordan = await signIn(`jordan-${newId()}@example.com`);
  const maya = await signIn(`maya-${newId()}@example.com`);
  const sam = await signIn(`sam-${newId()}@example.com`);
  const { id } = (await (await jordan.post("/spaces", { name: "Nudges", purpose: "Testing" })).json()) as {
    id: string;
  };
  await join(jordan, maya, id);
  await join(jordan, sam, id);
  const ids = async (c: Client) => ((await (await c.get("/me")).json()) as { id: string }).id;
  return { jordan, maya, sam, id, mayaId: await ids(maya), jordanId: await ids(jordan) };
}

describe("nudges in a space", () => {
  it("reach every member, and the server enforces the rules", async () => {
    const { jordan, maya, sam, id, mayaId, jordanId } = await setup();
    const line = newId();
    const ok = await run(
      jordan,
      id,
      command({ type: "nudge.send", payload: { messageId: line, targetId: mayaId } }),
    );
    expect(ok.status).toBe(200);
    for (const who of [jordan, maya, sam]) expect(await log(who, id)).toContain(line);
    // Not yourself, and not again within the wait.
    const self = await run(
      jordan,
      id,
      command({ type: "nudge.send", payload: { messageId: newId(), targetId: jordanId } }),
    );
    expect(JSON.stringify(await self.json())).toContain("yourself");
    const again = await run(
      jordan,
      id,
      command({ type: "nudge.send", payload: { messageId: newId(), targetId: mayaId } }),
    );
    expect(JSON.stringify(await again.json())).toContain("a few minutes");
    // Only the sender can take it back.
    const other = await run(sam, id, command({ type: "nudge.undo", payload: { messageId: line } }));
    expect(JSON.stringify(await other.json())).toContain("Only the person");
    await run(jordan, id, command({ type: "nudge.undo", payload: { messageId: line } }));
    expect(await log(maya, id)).toContain("nudge.undone");
  });

  it("a stranger can't nudge, set an ending, or read them", async () => {
    const { id, mayaId } = await setup();
    const stranger = await signIn(`stranger-${newId()}@example.com`);
    const sent = await run(
      stranger,
      id,
      command({ type: "nudge.send", payload: { messageId: newId(), targetId: mayaId } }),
    );
    expect(JSON.stringify(await sent.json())).toContain("not a member");
    const set = await run(stranger, id, command({ type: "nudge.ending", payload: { text: "hi" } }));
    expect(JSON.stringify(await set.json())).toContain("not a member");
    expect((await stranger.get(`/spaces/${id}/events?after=0`)).status).toBe(404);
  });
});

describe("time on nudges", () => {
  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  const forged = (c: ReturnType<typeof command>, ms: number) => ({ ...c, at: at(ms) });

  it("is the server's, so forged times don't get past the limits", async () => {
    const { jordan, id } = await setup();
    // Six people to nudge, each send claiming to be an hour apart.
    const targets: string[] = [];
    for (let i = 0; i < 6; i++) {
      const guest = await signIn(`guest${i}-${newId()}@example.com`);
      await join(jordan, guest, id);
      targets.push(((await (await guest.get("/me")).json()) as { id: string }).id);
    }
    const results: string[] = [];
    for (const [i, targetId] of targets.entries()) {
      const c = command({ type: "nudge.send", payload: { messageId: newId(), targetId } });
      const res = await run(jordan, id, forged(c, (i % 2 ? 1 : -1) * (i + 1) * 3_600_000));
      results.push(JSON.stringify(await res.json()));
    }
    expect(results.filter((r) => r.includes("a lot of nudges"))).toHaveLength(1);
    // The stored lines carry the server's time.
    const events = ((await (await jordan.get(`/spaces/${id}/events?after=0`)).json()) as Batch).events;
    for (const e of events)
      if (e.type === "message.posted" && e.payload.message.kind === "nudge")
        expect(Math.abs(Date.parse(e.payload.message.createdAt) - Date.now())).toBeLessThan(30_000);
  });

  it("is the server's for undo too, so a forged time can't undo a nudge late or early", async () => {
    const { jordan, id, mayaId } = await setup();
    const line = newId();
    await run(
      jordan,
      id,
      forged(command({ type: "nudge.send", payload: { messageId: line, targetId: mayaId } }), -86_400_000),
    );
    // Claiming a time a day later than the line would fail on the client's clock. The server uses its own.
    const res = await run(
      jordan,
      id,
      forged(command({ type: "nudge.undo", payload: { messageId: line } }), 86_400_000),
    );
    expect(await log(jordan, id)).toContain("nudge.undone");
    expect(JSON.stringify(await res.json())).not.toContain("too late");
  });
});

describe("reports of a person", () => {
  it("include their current ending", async () => {
    const { jordan, maya, id, mayaId } = await setup();
    await run(maya, id, command({ type: "nudge.ending", payload: { text: "ENDINGINREPORT" } }));
    const res = await jordan.post("/reports", { spaceId: id, userId: mayaId, reason: "other" });
    expect(res.status).toBe(201);
    const row = await env.DB.prepare("SELECT body FROM reports WHERE target_id = ?")
      .bind(mayaId)
      .first<{ body: string }>();
    expect(row?.body).toContain("ENDINGINREPORT");
  });
});

describe("nudges and endings when someone goes", () => {
  it("deleting an account removes their ending, their nudges and nudges naming them", async () => {
    const { jordan, maya, sam, id, mayaId } = await setup();
    const jordanId = ((await (await jordan.get("/me")).json()) as { id: string }).id;
    await run(maya, id, command({ type: "nudge.ending", payload: { text: "MAYAENDING" } }));
    await run(maya, id, command({ type: "nudge.send", payload: { messageId: newId(), targetId: jordanId } }));
    await run(jordan, id, command({ type: "nudge.send", payload: { messageId: newId(), targetId: mayaId } }));
    await run(sam, id, command({ type: "nudge.send", payload: { messageId: newId(), targetId: jordanId } }));
    expect(await log(jordan, id)).toContain("MAYAENDING");

    await env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(id)).eraseMember(mayaId);

    const after = await log(jordan, id);
    expect(after).not.toContain("MAYAENDING");
    expect(after).not.toContain(`"targetId":"${mayaId}"`);
    expect(after).not.toContain(`"authorId":"${mayaId}"`);
    // Sam's nudge to Jordan has nothing to do with Maya and stays.
    expect(after.match(/"kind":"nudge"/g)).toHaveLength(1);
  });

  it("leaving drops their ending and nudges naming them from what everyone loads", async () => {
    const { jordan, maya, id, mayaId } = await setup();
    await run(maya, id, command({ type: "nudge.ending", payload: { text: "MAYAENDING" } }));
    await run(jordan, id, command({ type: "nudge.send", payload: { messageId: newId(), targetId: mayaId } }));
    const room = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(id));
    expect(await room.removeMember(mayaId, mayaId)).toMatchObject({ ok: true, removed: true });
    // A device builds the space from the log, so it is the removal that has to take them out.
    const events = ((await (await jordan.get(`/spaces/${id}/events?after=0`)).json()) as Batch).events;
    const { applyEvents, emptySpace } = await import("@buildpair/domain");
    const state = applyEvents(emptySpace(), events);
    expect(state.endings).toEqual({});
    expect(state.messages.filter((m) => m.kind === "nudge")).toHaveLength(0);
  });
});
