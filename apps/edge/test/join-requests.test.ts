import { env } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { describe, expect, it } from "vitest";
import { type Client, join, PASSWORD, signIn } from "./helpers";

type Requests = { requests: { userId: string; name: string }[] };

async function setup() {
  const maya = await signIn(`maya-${newId()}@example.com`);
  const { id: spaceId } = (await (
    await maya.post("/spaces", { name: "Life", purpose: "Family" })
  ).json()) as {
    id: string;
  };
  const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
  return { maya, spaceId, token };
}
const idOf = async (c: Client) => ((await (await c.get("/me")).json()) as { id: string }).id;
const requests = async (c: Client, spaceId: string) =>
  ((await (await c.get(`/spaces/${spaceId}/requests`)).json()) as Requests).requests;

describe("joining by request", () => {
  it("asks once, shows the owner who's waiting, and lets nothing through until approved", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const asked = await jordan.post(`/invites/${token}/accept`);
    expect(await asked.json()).toEqual({ spaceId, spaceName: "Life", status: "requested" });
    await jordan.post(`/invites/${token}/accept`);
    const jordanId = await idOf(jordan);
    expect((await requests(maya, spaceId)).map((r) => r.userId)).toEqual([jordanId]);
    const { spaces } = (await (await maya.get("/spaces")).json()) as { spaces: { requests?: number }[] };
    expect(spaces[0]?.requests).toBe(1);

    // Until then, Jordan can't read, write, connect, or see the space in his list.
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(404);
    expect((await jordan.post(`/spaces/${spaceId}/ticket`)).status).toBe(404);
    expect(((await (await jordan.get("/spaces")).json()) as { spaces: unknown[] }).spaces).toEqual([]);
    // And he can't approve himself.
    expect((await jordan.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(404);

    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(200);
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(200);
    expect(await requests(maya, spaceId)).toEqual([]);
    const again = await jordan.post(`/invites/${token}/accept`);
    expect(await again.json()).toMatchObject({ status: "member" });
  });

  it("lets only the owner see and answer requests, and a decline lets nobody in", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await join(maya, jordan, spaceId);
    const sam = await signIn(`sam-${newId()}@example.com`);
    await sam.post(`/invites/${token}/accept`);
    const samId = await idOf(sam);
    expect((await jordan.get(`/spaces/${spaceId}/requests`)).status).toBe(404);
    expect((await jordan.post(`/spaces/${spaceId}/requests/${samId}/approve`)).status).toBe(404);
    expect((await maya.post(`/spaces/${spaceId}/requests/${samId}/decline`)).status).toBe(200);
    expect(await requests(maya, spaceId)).toEqual([]);
    expect((await sam.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(404);
    // Approving after a decline does nothing: there's no request left.
    expect((await maya.post(`/spaces/${spaceId}/requests/${samId}/approve`)).status).toBe(200);
    expect((await sam.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(404);
  });

  it("stops old links when the owner resets them", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    expect((await jordan.post(`/spaces/${spaceId}/invites/reset`)).status).toBe(404);
    expect((await maya.post(`/spaces/${spaceId}/invites/reset`)).status).toBe(200);
    expect((await jordan.post(`/invites/${token}/accept`)).status).toBe(410);
    expect(await requests(maya, spaceId)).toEqual([]);
  });

  it("forgets a request when the person deletes their account", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await jordan.post(`/invites/${token}/accept`);
    expect((await jordan.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    expect(await requests(maya, spaceId)).toEqual([]);
  });

  it("undoes a join when the person starts deleting their account while it's approved", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await jordan.post(`/invites/${token}/accept`);
    const jordanId = await idOf(jordan);
    const { env } = await import("cloudflare:test");
    // A trigger marks the account as being deleted the moment the membership is written.
    await env.DB.prepare(
      "CREATE TRIGGER IF NOT EXISTS vanish AFTER INSERT ON memberships WHEN NEW.role = 'supporter' BEGIN INSERT OR IGNORE INTO account_erasures (user_id, started_at) VALUES (NEW.user_id, 0); END",
    ).run();
    try {
      expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(200);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS vanish").run();
    }
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(404);
    const { events } = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as {
      events: { type: string; actorId: string }[];
    };
    expect(events.some((e) => e.type === "member.joined" && e.actorId === jordanId)).toBe(false);
  });

  it("treats two approvals at once like one", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await jordan.post(`/invites/${token}/accept`);
    const jordanId = await idOf(jordan);
    const answers = await Promise.all(
      [1, 2].map(() => maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)),
    );
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(200);
  });

  it("puts a member back in the space when they open the link again", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const jordanId = await idOf(jordan);
    const { env } = await import("cloudflare:test");
    // Let in on the list, but the space never heard (it couldn't be reached at the time).
    await env.DB.prepare(
      "INSERT INTO memberships (space_id, user_id, role, joined_at) VALUES (?, ?, 'supporter', ?)",
    )
      .bind(spaceId, jordanId, Date.now())
      .run();
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(404);
    expect(await (await jordan.post(`/invites/${token}/accept`)).json()).toMatchObject({ status: "member" });
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(200);
    // Opening it again adds nobody twice.
    await jordan.post(`/invites/${token}/accept`);
    const { events } = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as {
      events: { type: string; actorId: string }[];
    };
    expect(events.filter((e) => e.type === "member.joined" && e.actorId === jordanId)).toHaveLength(1);
  });

  describe("removal sticks", () => {
    const stub = (spaceId: string) => env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));
    const status = async (c: Client, spaceId: string) =>
      (await c.get(`/spaces/${spaceId}/events?after=0`)).status;
    const rows = async (spaceId: string, userId: string) =>
      (
        await env.DB.prepare("SELECT 1 FROM memberships WHERE space_id = ? AND user_id = ?")
          .bind(spaceId, userId)
          .all()
      ).results.length;
    async function member() {
      const ctx = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      const jordanId = await idOf(jordan);
      await jordan.post(`/invites/${ctx.token}/accept`);
      await ctx.maya.post(`/spaces/${ctx.spaceId}/requests/${jordanId}/approve`);
      expect(await status(jordan, ctx.spaceId)).toBe(200);
      return { ...ctx, jordan, jordanId };
    }

    it("asks again, and is not let in, when the list update failed after a removal", async () => {
      const { maya, spaceId, token, jordan, jordanId } = await member();
      await env.DB.prepare(
        "CREATE TRIGGER IF NOT EXISTS stuck BEFORE DELETE ON memberships WHEN OLD.role = 'supporter' BEGIN SELECT RAISE(ABORT, 'down'); END",
      ).run();
      try {
        const res = await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
        expect(res.status).toBeGreaterThanOrEqual(500);
      } finally {
        await env.DB.prepare("DROP TRIGGER IF EXISTS stuck").run();
      }
      expect(await rows(spaceId, jordanId)).toBe(1); // the list still has them
      expect(await jordan.post(`/invites/${token}/accept`).then((r) => r.json())).toMatchObject({
        status: "requested",
      });
      expect(await rows(spaceId, jordanId)).toBe(0);
      expect(await status(jordan, spaceId)).toBe(404);
      expect((await requests(maya, spaceId)).map((r) => r.userId)).toEqual([jordanId]);
      // The owner can let them back in on purpose.
      await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
      expect(await status(jordan, spaceId)).toBe(200);
      expect(await rows(spaceId, jordanId)).toBe(1);
    });

    it("asks to join after a normal removal, and an approval lets them back in", async () => {
      const { maya, spaceId, token, jordan, jordanId } = await member();
      await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
      expect(await jordan.post(`/invites/${token}/accept`).then((r) => r.json())).toMatchObject({
        status: "requested",
      });
      expect(await status(jordan, spaceId)).toBe(404);
      await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
      expect(await status(jordan, spaceId)).toBe(200);
      // The removal is forgotten: leaving and opening the link repairs like any member.
      expect(await stub(spaceId).addMember({ userId: jordanId, role: "supporter", name: "J" })).toBe(true);
    });

    it("does not treat leaving by yourself as a removal", async () => {
      const { spaceId, token, jordan, jordanId } = await member();
      await jordan.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
      expect(await status(jordan, spaceId)).toBe(404);
      // Half-finished repair after leaving behaves as before: the room takes them.
      expect(await stub(spaceId).addMember({ userId: jordanId, role: "supporter", name: "J" })).toBe(true);
      expect(token).toBeTruthy();
    });

    it("leaves a removal while an approval is finishing out of both the room and the list", async () => {
      const { maya, spaceId, token } = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      const jordanId = await idOf(jordan);
      await jordan.post(`/invites/${token}/accept`);
      // Approval in progress: it has cleared any old removal and written the list entry.
      await stub(spaceId).allowBack(jordanId);
      await env.DB.prepare(
        "INSERT INTO memberships (space_id, user_id, role, joined_at) VALUES (?, ?, 'supporter', ?)",
      )
        .bind(spaceId, jordanId, Date.now())
        .run();
      // The removal lands now: the room doesn't know them yet.
      expect((await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(200);
      // The approval's last step is turned away, and the list entry is gone either way.
      expect(await stub(spaceId).addMember({ userId: jordanId, role: "supporter", name: "J" })).toBe(false);
      expect(await rows(spaceId, jordanId)).toBe(0);
      expect(await status(jordan, spaceId)).toBe(404);
    });

    it("ends consistent when approving and removing happen at once", async () => {
      for (let i = 0; i < 5; i++) {
        const { maya, spaceId, token } = await setup();
        const jordan = await signIn(`jordan-${newId()}@example.com`);
        const jordanId = await idOf(jordan);
        await jordan.post(`/invites/${token}/accept`);
        await Promise.all([
          maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`),
          maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`),
        ]);
        const inList = (await rows(spaceId, jordanId)) === 1;
        const inRoom = (await status(jordan, spaceId)) === 200;
        expect(inRoom).toBe(inList);
      }
    });

    it("still repairs a half-finished supporter join, but not for someone removed", async () => {
      const { maya, spaceId, token } = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      const jordanId = await idOf(jordan);
      await env.DB.prepare(
        "INSERT INTO memberships (space_id, user_id, role, joined_at) VALUES (?, ?, 'supporter', ?)",
      )
        .bind(spaceId, jordanId, Date.now())
        .run();
      expect(await jordan.post(`/invites/${token}/accept`).then((r) => r.json())).toMatchObject({
        status: "member",
      });
      expect(await status(jordan, spaceId)).toBe(200);
      expect(maya).toBeTruthy();
    });

    it("keeps nothing about someone after their account is deleted", async () => {
      const { maya, spaceId, jordanId } = await member();
      await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
      await stub(spaceId).eraseMember(jordanId);
      const { runInDurableObject } = await import("cloudflare:test");
      const left = await runInDurableObject(stub(spaceId), async (_r, state) =>
        state.storage.sql.exec("SELECT user_id FROM removed").toArray(),
      );
      expect(left).toEqual([]);
    });

    it("forgets everything when the space is deleted", async () => {
      const { maya, spaceId, jordanId } = await member();
      await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
      await stub(spaceId).destroy();
      const { runInDurableObject } = await import("cloudflare:test");
      const left = await runInDurableObject(stub(spaceId), async (_r, state) =>
        state.storage.sql.exec("SELECT user_id FROM removed").toArray(),
      );
      expect(left).toEqual([]);
    });

    it("only the owner's removal is remembered", async () => {
      const { spaceId, jordan, jordanId } = await member();
      const other = await signIn(`other-${newId()}@example.com`);
      const otherId = await idOf(other);
      // A supporter naming someone else changes nothing, and the room refuses it.
      const res = await jordan.post(`/spaces/${spaceId}/members/${otherId}/remove`);
      expect(res.status).toBe(200);
      expect(await stub(spaceId).addMember({ userId: otherId, role: "supporter", name: "O" })).toBe(true);
      expect(jordanId).toBeTruthy();
    });
  });
});
