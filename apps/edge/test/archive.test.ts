import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { ARCHIVED, newId } from "@buildpair/domain";
import { PROTOCOL_VERSION, type SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { type Client, command, join, openSocket, signIn } from "./helpers";

type Payload = Parameters<typeof command>[0];
type Summary = { id: string; archived: boolean; requests?: number; listed?: boolean };

const idOf = async (c: Client) => ((await (await c.get("/me")).json()) as { id: string }).id;
const stubOf = (spaceId: string) => env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));

async function person(name: string) {
  const client = await signIn(`${name}-${newId()}@example.com`);
  return { client, id: await idOf(client) };
}
async function spaceOf(owner: Client, name = "Life") {
  const res = await owner.post("/spaces", { name, purpose: "Testing" });
  return ((await res.json()) as { id: string }).id;
}
async function setup() {
  const maya = await person("maya");
  const jordan = await person("jordan");
  const home = await spaceOf(maya.client);
  await join(maya.client, jordan.client, home);
  return { maya, jordan, home, stub: stubOf(home) };
}
async function send(who: Client, spaceId: string, ...cmds: ReturnType<typeof command>[]) {
  const res = await who.post(`/spaces/${spaceId}/commands`, { commands: cmds });
  return ((await res.json()) as { results: { ok: boolean; reason?: string; seq?: number }[] }).results;
}
const run = async (who: Client, spaceId: string, c: Payload) => (await send(who, spaceId, command(c)))[0]!;
const archive = (who: Client, spaceId: string, archived = true) =>
  run(who, spaceId, { type: "space.archive", payload: { archived } } as Payload);
const todo = (itemId: string, over: object = {}) =>
  ({ type: "item.create", payload: { itemId, kind: "todo", title: "Call the bank", ...over } }) as Payload;
const list = async (who: Client) =>
  ((await (await who.get("/spaces")).json()) as { spaces: Summary[] }).spaces;
const summary = async (who: Client, id: string) => (await list(who)).find((s) => s.id === id);
const log = async (who: Client, spaceId: string) =>
  ((await (await who.get(`/spaces/${spaceId}/events?after=0`)).json()) as { events: SpaceEvent[] }).events;
const invite = async (who: Client, spaceId: string) =>
  ((await (await who.post(`/spaces/${spaceId}/invites`)).json()) as { token: string }).token;
const discoverIds = async (who: Client) =>
  ((await (await who.get("/discover")).json()) as { listings: { spaceId: string }[] }).listings.map(
    (l) => l.spaceId,
  );
const listingRows = async (spaceId: string) =>
  (await env.DB.prepare("SELECT 1 FROM listings WHERE space_id = ?").bind(spaceId).all()).results.length;

describe("archiving a space", () => {
  it("is for the owner, reaches members, and shows in everyone's list until it is brought back", async () => {
    const { maya, jordan, home } = await setup();
    expect(await summary(maya.client, home)).toMatchObject({ archived: false });
    expect(await archive(jordan.client, home)).toMatchObject({ ok: false });
    const stranger = await person("sam");
    expect(await archive(stranger.client, home)).toMatchObject({ ok: false });

    const watcher = await openSocket(jordan.client, home);
    watcher.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: 0 });
    await watcher.waitFor((m) => m.t === "events");
    const done = await archive(maya.client, home);
    expect(done).toMatchObject({ ok: true });
    await watcher.waitFor((m) => m.t === "events" && m.events.some((e) => e.type === "space.archived"));
    watcher.ws.close();
    for (const who of [maya, jordan])
      expect(await summary(who.client, home)).toMatchObject({ archived: true });
    // Already so: no second event.
    expect(await archive(maya.client, home)).toEqual({ ok: true, seq: done.seq });
    expect((await log(jordan.client, home)).filter((e) => e.type === "space.archived")).toHaveLength(1);

    expect(await archive(jordan.client, home, false)).toMatchObject({ ok: false });
    expect(await archive(maya.client, home, false)).toMatchObject({ ok: true });
    for (const who of [maya, jordan])
      expect(await summary(who.client, home)).toMatchObject({ archived: false });
  });

  it("takes no changes but the two that protect a person, and a retried one gets its first answer", async () => {
    const { maya, jordan, home } = await setup();
    const hide = newId();
    const drop = newId();
    await run(jordan.client, home, todo(hide, { title: "See therapist" }));
    await run(jordan.client, home, todo(drop, { title: "Old plan" }));
    const before = command({ type: "message.send", payload: { messageId: newId(), body: "hi" } });
    const [first] = await send(jordan.client, home, before);
    await archive(maya.client, home);

    expect(await send(jordan.client, home, before)).toEqual([first]);
    for (const who of [maya, jordan]) {
      expect(
        await run(who.client, home, { type: "message.send", payload: { messageId: newId(), body: "x" } }),
      ).toEqual({ ok: false, reason: ARCHIVED });
      expect(await run(who.client, home, todo(newId()))).toEqual({ ok: false, reason: ARCHIVED });
    }
    expect(
      await run(jordan.client, home, {
        type: "item.visibility",
        payload: { itemId: hide, visibility: "owner" },
      }),
    ).toMatchObject({ ok: true });
    expect(await run(jordan.client, home, { type: "item.delete", payload: { itemId: drop } })).toMatchObject({
      ok: true,
    });
    const seen = JSON.stringify((await log(maya.client, home)).filter((e) => e.type !== "item.visibility"));
    expect(seen).not.toContain("Old plan");
    expect(
      await run(jordan.client, home, {
        type: "item.visibility",
        payload: { itemId: hide, visibility: "space" },
      }),
    ).toEqual({ ok: false, reason: ARCHIVED });
  });

  it("still lets people be blocked, reported, leave, be removed and delete their account", async () => {
    const { maya, jordan, home } = await setup();
    const sam = await person("sam");
    await join(maya.client, sam.client, home);
    await archive(maya.client, home);
    expect(
      (await jordan.client.post("/reports", { spaceId: home, userId: maya.id, reason: "spam" })).status,
    ).toBe(201);
    expect((await jordan.client.post("/me/blocks", { userId: maya.id })).status).toBe(200);
    expect((await maya.client.post(`/spaces/${home}/members/${sam.id}/remove`)).status).toBe(200);
    expect((await jordan.client.post(`/spaces/${home}/members/${jordan.id}/remove`)).status).toBe(200);
    expect(
      (await maya.client.post("/api/auth/delete-user", { password: "correct horse battery" })).status,
    ).toBe(200);
  });

  it("takes no new people, and members still get in by its link", async () => {
    const { maya, jordan, home } = await setup();
    const token = await invite(maya.client, home);
    const sam = await person("sam");
    expect((await sam.client.post(`/invites/${token}/accept`)).status).toBe(200);
    expect(await summary(maya.client, home)).toMatchObject({ requests: 1 });
    await archive(maya.client, home);

    for (const who of [maya, jordan]) {
      const res = await who.client.post(`/spaces/${home}/invites`);
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "space_archived" });
    }
    const stranger = await person("ana");
    const dead = await stranger.client.post(`/invites/${token}/accept`);
    expect(dead.status).toBe(410);
    expect(await dead.json()).toMatchObject({ code: "invite_expired" });
    expect(await (await jordan.client.post(`/invites/${token}/accept`)).json()).toMatchObject({
      status: "member",
    });

    expect(await summary(maya.client, home)).toMatchObject({ requests: 0 });
    const approve = await maya.client.post(`/spaces/${home}/requests/${sam.id}/approve`);
    expect(approve.status).toBe(409);
    expect(await approve.json()).toMatchObject({ code: "space_archived" });
    expect(await stubOf(home).isMember(sam.id)).toBe(false);
    expect(await stubOf(home).addMember({ userId: sam.id, role: "supporter", name: "Sam" })).toBe(false);

    // The request waited.
    await archive(maya.client, home, false);
    expect(await summary(maya.client, home)).toMatchObject({ requests: 1 });
    expect((await maya.client.post(`/spaces/${home}/requests/${sam.id}/approve`)).status).toBe(200);
    expect(await stubOf(home).isMember(sam.id)).toBe(true);
  });

  it("keeps the request when the space is archived while an approval is running", async () => {
    const { maya, home } = await setup();
    const sam = await person("sam");
    await sam.client.post(`/invites/${await invite(maya.client, home)}/accept`);
    const original = env.SPACE_ROOM;
    Object.defineProperty(env, "SPACE_ROOM", {
      configurable: true,
      value: {
        idFromName: (n: string) => original.idFromName(n),
        get: (id: DurableObjectId) => {
          const real = original.get(id);
          return {
            isArchived: () => real.isArchived(),
            isMember: (u: string) => real.isMember(u),
            allowBack: (u: string) => real.allowBack(u),
            addMember: async (m: Parameters<typeof real.addMember>[0]) => {
              await real.runCommand(command({ type: "space.archive", payload: { archived: true } }), maya.id);
              return real.addMember(m);
            },
          };
        },
      },
    });
    let res: Response;
    try {
      res = await maya.client.post(`/spaces/${home}/requests/${sam.id}/approve`);
    } finally {
      Object.defineProperty(env, "SPACE_ROOM", { configurable: true, value: original });
    }
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "space_archived" });
    const waiting = (await (await maya.client.get(`/spaces/${home}/requests`)).json()) as {
      requests: { userId: string }[];
    };
    expect(waiting.requests.map((r) => r.userId)).toEqual([sam.id]);
  });

  it("is never offered or joined by a mutual offer, and can't be offered support", async () => {
    const maya = await person("maya");
    const sam = await person("sam");
    const hers = await spaceOf(maya.client, "Hers");
    const his = await spaceOf(sam.client, "His");
    await maya.client.post(`/spaces/${hers}/listing`, { on: true });
    expect(
      (await sam.client.post(`/discover/${hers}/offer`, { note: "hi", mutualSpaceId: his })).status,
    ).toBe(200);
    await archive(sam.client, his);
    const waiting = (await (await maya.client.get(`/spaces/${hers}/requests`)).json()) as {
      requests: { mutual: unknown }[];
    };
    expect(waiting.requests[0]?.mutual).toBeNull();
    const approved = await maya.client.post(`/spaces/${hers}/requests/${sam.id}/approve`, {
      supportBack: true,
    });
    expect(await approved.json()).toEqual({ ok: true, supportBackJoined: false });
    expect(await stubOf(his).isMember(maya.id)).toBe(false);

    const ana = await person("ana");
    const hersToo = await spaceOf(ana.client, "Ana's");
    await archive(ana.client, hersToo);
    const suggested = await ana.client.post(`/discover/${hers}/offer`, { mutualSpaceId: hersToo });
    expect(suggested.status).toBe(400);
    await archive(maya.client, hers);
    expect((await ana.client.post(`/discover/${hers}/offer`, {})).status).toBe(404);
  });

  it("comes off Discover, and stays off when it is brought back", async () => {
    const { maya, home } = await setup();
    const sam = await person("sam");
    expect((await maya.client.post(`/spaces/${home}/listing`, { on: true })).status).toBe(200);
    expect(await discoverIds(sam.client)).toContain(home);
    await archive(maya.client, home);
    expect(await listingRows(home)).toBe(0);
    expect((await maya.client.post(`/spaces/${home}/listing`, { on: true })).status).toBe(409);
    await archive(maya.client, home, false);
    await run(maya.client, home, todo(newId(), { kind: "goal" }));
    expect(await listingRows(home)).toBe(0);
    expect(await summary(maya.client, home)).toMatchObject({ listed: false });
  });

  it("comes off Discover even when the answer to putting it there was lost", async () => {
    const { maya, home, stub } = await setup();
    await maya.client.post(`/spaces/${home}/listing`, { on: true });
    await maya.client.post(`/spaces/${home}/listing`, { on: false });
    // The row is written, and then the room hears an error.
    await runInDurableObject(stub, async (room) => {
      const own = room as unknown as { env: typeof env };
      const real = own.env;
      const DB = {
        prepare(query: string) {
          const statement = real.DB.prepare(query);
          if (!query.startsWith('insert into "listings"')) return statement;
          return {
            bind: (...values: unknown[]) => ({
              run: async () => {
                await statement.bind(...values).run();
                throw new Error("answer lost");
              },
            }),
          };
        },
      };
      own.env = { ...real, DB: DB as unknown as D1Database };
      try {
        await room.setListed(true, maya.id);
      } finally {
        own.env = real;
      }
    });
    await archive(maya.client, home);
    expect(await listingRows(home)).toBe(0);
  });

  it.each([
    { table: "listings", event: "DELETE", column: "space_id", broughtBack: false },
    { table: "listings", event: "DELETE", column: "space_id", broughtBack: true },
    { table: "spaces", event: "UPDATE", column: "id", broughtBack: false },
  ])(
    "tries again when the $table write fails (brought back meanwhile: $broughtBack)",
    async ({ table, event, column, broughtBack }) => {
      const { maya, home, stub } = await setup();
      await maya.client.post(`/spaces/${home}/listing`, { on: true });
      await env.DB.prepare(
        `CREATE TRIGGER fail_${home} BEFORE ${event} ON ${table} WHEN OLD.${column} = '${home}' BEGIN SELECT RAISE(ABORT, 'try again'); END`,
      ).run();
      try {
        expect(await archive(maya.client, home)).toMatchObject({ ok: true });
        if (broughtBack) await archive(maya.client, home, false);
        if (table === "listings") expect(await listingRows(home)).toBe(1);
        expect(await summary(maya.client, home)).toMatchObject({ archived: false });
      } finally {
        await env.DB.prepare(`DROP TRIGGER fail_${home}`).run();
      }
      await runInDurableObject(stub, (_room, state) => {
        state.storage.sql.exec(
          "UPDATE meta SET value = json_set(value, '$.retryAt', ?) WHERE key = 'pending_index'",
          Date.now(),
        );
      });
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await listingRows(home)).toBe(0);
      expect(await summary(maya.client, home)).toMatchObject({ archived: !broughtBack });
    },
  );

  it("moves nothing in or out, and a refused move still lands back in a space archived meanwhile", async () => {
    const { maya, home, stub } = await setup();
    const work = await spaceOf(maya.client, "Work");
    const itemId = newId();
    await run(maya.client, home, todo(itemId));
    const move = (from: string, to: string) =>
      maya.client.post(`/spaces/${from}/items/${itemId}/move`, { moveId: newId(), toSpaceId: to });
    await archive(maya.client, work);
    expect((await move(home, work)).status).toBe(409);
    expect(JSON.stringify(await log(maya.client, home))).toContain("Call the bank");
    await archive(maya.client, home);
    await archive(maya.client, work, false);
    expect((await move(home, work)).status).toBe(409);
    await archive(maya.client, home, false);

    // Taken out, then both spaces are archived before the other one answers.
    await runInDurableObject(stub, async (room, state) => {
      const own = room as unknown as { env: typeof env };
      const lost = () => Promise.reject(new Error("unreachable"));
      own.env = {
        ...env,
        SPACE_ROOM: { idFromName: () => 0, get: () => ({ receiveItems: lost }) },
      } as unknown as typeof env;
      expect(await room.moveOut(newId(), itemId, work, maya.id)).toEqual({ ok: true, delivered: false });
      own.env = env;
      await room.runCommand(command({ type: "space.archive", payload: { archived: true } }), maya.id);
      await stubOf(work).runCommand(command({ type: "space.archive", payload: { archived: true } }), maya.id);
      state.storage.sql.exec("UPDATE outbox SET retry_at = ?", Date.now());
      await room.alarm();
    });
    const back = await log(maya.client, home);
    expect(back.at(-1)?.type).toBe("item.arrived");
    expect(JSON.stringify(await log(maya.client, work))).not.toContain("Call the bank");
  });

  it("is still archived after the room wakes, and an older row without the column reads as open", async () => {
    const { maya, home, stub } = await setup();
    await archive(maya.client, home);
    const { evictDurableObject } = await import("cloudflare:test");
    await evictDurableObject(stub);
    expect(await stub.isArchived()).toBe(true);
    await env.DB.prepare("UPDATE spaces SET archived = NULL WHERE id = ?").bind(home).run();
    expect(await summary(maya.client, home)).toMatchObject({ archived: false });
  });
});
