import { env, runInDurableObject, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import type { InboxMessage } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { type Client, PASSWORD, signIn } from "./helpers";

type Requests = { requests: { userId: string; name: string }[] };

async function setup() {
  const maya = await signIn(`maya-${newId()}@example.com`);
  const { id: spaceId } = (await (
    await maya.post("/spaces", { name: "Life", purpose: "Family" })
  ).json()) as { id: string };
  const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
  return { maya, spaceId, token };
}
const idOf = async (c: Client) => ((await (await c.get("/me")).json()) as { id: string }).id;
const requests = async (c: Client, spaceId: string) =>
  ((await (await c.get(`/spaces/${spaceId}/requests`)).json()) as Requests).requests;
const status = async (c: Client, spaceId: string) =>
  (await c.get(`/spaces/${spaceId}/events?after=0`)).status;
const rows = async (spaceId: string, userId: string) =>
  (
    await env.DB.prepare("SELECT 1 FROM memberships WHERE space_id = ? AND user_id = ?")
      .bind(spaceId, userId)
      .all()
  ).results.length;
const trigger = (name: string, when: string) =>
  env.DB.prepare(`CREATE TRIGGER IF NOT EXISTS ${name} ${when} BEGIN SELECT RAISE(ABORT, 'down'); END`).run();
const dropTrigger = (name: string) => env.DB.prepare(`DROP TRIGGER IF EXISTS ${name}`).run();

/** The owner's inbox socket, collecting what it is sent. */
async function openInbox(client: Client) {
  const { ticket } = (await (await client.post("/me/ticket")).json()) as { ticket: string };
  const res = await SELF.fetch(`http://localhost:8787/me/ws?ticket=${ticket}`, {
    headers: { upgrade: "websocket" },
  });
  const ws = res.webSocket;
  if (!ws) throw new Error(`no websocket: ${res.status}`);
  ws.accept();
  const received: unknown[] = [];
  ws.addEventListener("message", (e) => received.push(JSON.parse(e.data as string)));
  const count = (spaceId: string) =>
    received.filter(
      (m) =>
        (m as InboxMessage).t === ("requests" as never) &&
        (m as never as { spaceId: string }).spaceId === spaceId,
    ).length;
  const waitForCount = async (spaceId: string, n: number) => {
    const deadline = Date.now() + 2000;
    while (count(spaceId) < n && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    return count(spaceId);
  };
  return { ws, waitForCount };
}

describe("join request leftovers", () => {
  describe("an existing member opening a stopped or expired link", () => {
    it("goes to the space when the owner stopped the links", async () => {
      const { maya, spaceId, token } = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      await jordan.post(`/invites/${token}/accept`);
      await maya.post(`/spaces/${spaceId}/requests/${await idOf(jordan)}/approve`);
      expect((await maya.post(`/spaces/${spaceId}/invites/reset`)).status).toBe(200);
      const res = await jordan.post(`/invites/${token}/accept`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ spaceId, spaceName: "Life", status: "member" });
    });

    it("goes to the space when the link ran out", async () => {
      const { maya, spaceId, token } = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      await jordan.post(`/invites/${token}/accept`);
      await maya.post(`/spaces/${spaceId}/requests/${await idOf(jordan)}/approve`);
      await env.DB.prepare("UPDATE invites SET expires_at = 1 WHERE token = ?").bind(token).run();
      const res = await jordan.post(`/invites/${token}/accept`);
      expect(await res.json()).toMatchObject({ spaceId, status: "member" });
    });

    it("still tells a stranger it expired, without naming the space, and asks nothing", async () => {
      const { maya, spaceId, token } = await setup();
      await maya.post(`/spaces/${spaceId}/invites/reset`);
      const sam = await signIn(`sam-${newId()}@example.com`);
      const res = await sam.post(`/invites/${token}/accept`);
      expect(res.status).toBe(410);
      expect(JSON.stringify(await res.json())).not.toContain("Life");
      expect(await requests(maya, spaceId)).toEqual([]);
      // Nor does a link that never existed look any different.
      const never = await sam.post(`/invites/${newId()}/accept`);
      expect(never.status).toBe(410);
    });

    it("does not let a removed member back in through a stopped link", async () => {
      const { maya, spaceId, token } = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      const jordanId = await idOf(jordan);
      await jordan.post(`/invites/${token}/accept`);
      await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
      await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
      await maya.post(`/spaces/${spaceId}/invites/reset`);
      expect((await jordan.post(`/invites/${token}/accept`)).status).toBe(410);
      expect(await status(jordan, spaceId)).toBe(404);
    });
  });

  it("keeps the request when the database fails while approving", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const jordanId = await idOf(jordan);
    await jordan.post(`/invites/${token}/accept`);
    await trigger("nope", "BEFORE INSERT ON memberships WHEN NEW.role = 'supporter'");
    try {
      const res = await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
      expect(res.status).toBe(503);
    } finally {
      await dropTrigger("nope");
    }
    expect((await requests(maya, spaceId)).map((r) => r.userId)).toEqual([jordanId]);
    expect(await status(jordan, spaceId)).toBe(404);
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(200);
    expect(await status(jordan, spaceId)).toBe(200);
  });

  it("tells the owner's devices at once when a request arrives or is answered", async () => {
    const { maya, spaceId, token } = await setup();
    const inbox = await openInbox(maya);
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const jordanId = await idOf(jordan);
    await jordan.post(`/invites/${token}/accept`);
    expect(await inbox.waitForCount(spaceId, 1)).toBe(1);
    await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`);
    expect(await inbox.waitForCount(spaceId, 2)).toBe(2);
    // Nothing for someone else's space.
    const other = await signIn(`other-${newId()}@example.com`);
    const otherInbox = await openInbox(other);
    await jordan.post(`/invites/${token}/accept`);
    expect(await inbox.waitForCount(spaceId, 3)).toBe(3);
    expect(await otherInbox.waitForCount(spaceId, 1)).toBe(0);
    inbox.ws.close();
    otherInbox.ws.close();
  });

  it("shows the name a person has now, and lets them in under it", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const jordanId = await idOf(jordan);
    await jordan.post(`/invites/${token}/accept`);
    expect((await jordan.post("/api/auth/update-user", { name: "Jordan Lee" })).status).toBe(200);
    expect((await requests(maya, spaceId))[0]?.name).toBe("Jordan Lee");
    await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
    const { events } = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as {
      events: { type: string; payload: { member?: { userId: string; name: string } } }[];
    };
    const joined = events.find((e) => e.type === "member.joined" && e.payload.member?.userId === jordanId);
    expect(joined?.payload.member?.name).toBe("Jordan Lee");
  });

  it("lets someone with an out-of-date list ask again from Discover after a removal", async () => {
    const { maya, spaceId, token } = await setup();
    expect((await maya.post(`/spaces/${spaceId}/listing`, { on: true })).status).toBe(200);
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const jordanId = await idOf(jordan);
    await jordan.post(`/invites/${token}/accept`);
    await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
    const listed = async () =>
      ((await (await jordan.get("/discover")).json()) as { listings: { spaceId: string }[] }).listings.some(
        (l) => l.spaceId === spaceId,
      );
    // A member doesn't see their own space there.
    expect(await listed()).toBe(false);
    await trigger("stuck", "BEFORE DELETE ON memberships WHEN OLD.role = 'supporter'");
    try {
      await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
    } finally {
      await dropTrigger("stuck");
    }
    expect(await rows(spaceId, jordanId)).toBe(1);
    expect(await listed()).toBe(true);
    const offer = await jordan.post(`/discover/${spaceId}/offer`, { note: "Hello" });
    expect(await offer.json()).toEqual({ status: "requested" });
    expect((await requests(maya, spaceId)).map((r) => r.userId)).toEqual([jordanId]);
    expect(await status(jordan, spaceId)).toBe(404);
  });

  it("leaves nothing of a person in the space when their removal lands during account deletion", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const jordanId = await idOf(jordan);
    await jordan.post(`/invites/${token}/accept`);
    await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
    // Their account's erase has already visited this space, then the owner's removal lands.
    await env.DB.prepare("INSERT INTO account_erasures (user_id, started_at) VALUES (?, 0)")
      .bind(jordanId)
      .run();
    await env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId)).eraseMember(jordanId);
    await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
    const left = await runInDurableObject(
      env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId)),
      async (_r, state) => state.storage.sql.exec("SELECT user_id FROM removed").toArray(),
    );
    expect(left).toEqual([]);
    expect(await rows(spaceId, jordanId)).toBe(0);
  });

  it("lets approvals work again after a deletion that failed", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const jordanId = await idOf(jordan);
    await jordan.post(`/invites/${token}/accept`);
    await trigger("stuckreq", "BEFORE DELETE ON join_requests");
    try {
      expect((await jordan.post("/api/auth/delete-user", { password: PASSWORD })).status).not.toBe(200);
    } finally {
      await dropTrigger("stuckreq");
    }
    expect((await requests(maya, spaceId)).map((r) => r.userId)).toEqual([jordanId]);
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(200);
    expect(await status(jordan, spaceId)).toBe(200);
  });
});
