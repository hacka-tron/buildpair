import { env } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { describe, expect, it } from "vitest";
import { type Client, signIn } from "./helpers";

type Requests = { requests: { userId: string }[] };

async function setup() {
  const maya = await signIn(`maya-${newId()}@example.com`);
  const { id: spaceId } = (await (
    await maya.post("/spaces", { name: "Life", purpose: "Family" })
  ).json()) as { id: string };
  const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
  const jordan = await signIn(`jordan-${newId()}@example.com`);
  const jordanId = await idOf(jordan);
  await jordan.post(`/invites/${token}/accept`);
  return { maya, spaceId, token, jordan, jordanId };
}
const idOf = async (c: Client) => ((await (await c.get("/me")).json()) as { id: string }).id;
const waiting = async (c: Client, spaceId: string) =>
  ((await (await c.get(`/spaces/${spaceId}/requests`)).json()) as Requests).requests.map((r) => r.userId);
const status = async (c: Client, spaceId: string) =>
  (await c.get(`/spaces/${spaceId}/events?after=0`)).status;
const rows = async (spaceId: string, userId: string) =>
  (
    await env.DB.prepare("SELECT 1 FROM memberships WHERE space_id = ? AND user_id = ?")
      .bind(spaceId, userId)
      .all()
  ).results.length;
const inRoom = (spaceId: string, userId: string) =>
  env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId)).isMember(userId);

/** The space's room with some calls changed: `down` throws, `lostReply` does the work and then throws. */
async function withRoom(how: { down?: string[] | "all"; lostReply?: string[] }, run: () => Promise<void>) {
  const original = env.SPACE_ROOM;
  Object.defineProperty(env, "SPACE_ROOM", {
    configurable: true,
    value: {
      idFromName: (n: string) => original.idFromName(n),
      get: (id: DurableObjectId) =>
        new Proxy(original.get(id), {
          get: (t, prop) => {
            if (typeof prop !== "string" || prop === "then") return undefined;
            const call = (...a: unknown[]) =>
              (t as never as Record<string, (...x: unknown[]) => unknown>)[prop]?.(...a);
            if (how.down === "all" || how.down?.includes(prop))
              return async () => {
                throw new Error("unreachable");
              };
            if (how.lostReply?.includes(prop))
              return async (...a: unknown[]) => {
                await call(...a);
                throw new Error("reply lost");
              };
            return call;
          },
        }),
    },
  });
  try {
    await run();
  } finally {
    Object.defineProperty(env, "SPACE_ROOM", { configurable: true, value: original });
  }
}

describe("declining a join request", () => {
  it("keeps the request and a leftover row when the space can't be reached, and finishes on retry", async () => {
    const { maya, spaceId, token, jordan, jordanId } = await setup();
    // An approval wrote the list row, then the space failed.
    await withRoom({ down: ["addMember"] }, async () => {
      expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(503);
    });
    expect(await rows(spaceId, jordanId)).toBe(1);
    await withRoom({ down: "all" }, async () => {
      const res = await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`);
      expect(res.status).toBe(503);
      expect(JSON.stringify(await res.json())).toContain("Try again");
    });
    expect(await waiting(maya, spaceId)).toEqual([jordanId]);
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`)).status).toBe(200);
    expect(await waiting(maya, spaceId)).toEqual([]);
    expect(await rows(spaceId, jordanId)).toBe(0);
    expect(await inRoom(spaceId, jordanId)).toBe(false);
    // The link no longer lets them in: they only ask again.
    const again = await jordan.post(`/invites/${token}/accept`);
    expect(((await again.json()) as { status: string }).status).toBe("requested");
    expect(await status(jordan, spaceId)).toBe(404);
  });

  it("takes the person out of the space when an approval added them but then failed", async () => {
    const { maya, spaceId, jordan, jordanId } = await setup();
    await withRoom({ lostReply: ["addMember"] }, async () => {
      expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(503);
    });
    expect(await inRoom(spaceId, jordanId)).toBe(true);
    expect(await waiting(maya, spaceId)).toEqual([jordanId]);
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`)).status).toBe(200);
    expect(await inRoom(spaceId, jordanId)).toBe(false);
    expect(await rows(spaceId, jordanId)).toBe(0);
    expect(await status(jordan, spaceId)).toBe(404);
  });

  it("answers 'try again' and keeps the request when the removal can't be finished", async () => {
    const { maya, spaceId, jordanId } = await setup();
    await withRoom({ lostReply: ["addMember"] }, async () => {
      await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
    });
    await withRoom({ down: ["removeMember"] }, async () => {
      expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`)).status).toBe(503);
    });
    expect(await waiting(maya, spaceId)).toEqual([jordanId]);
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`)).status).toBe(200);
    expect(await inRoom(spaceId, jordanId)).toBe(false);
  });

  it("does not remove a member whose approval already went through (the first answer stands)", async () => {
    const { maya, spaceId, jordan, jordanId } = await setup();
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(200);
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`)).status).toBe(200);
    expect(await inRoom(spaceId, jordanId)).toBe(true);
    expect(await status(jordan, spaceId)).toBe(200);
  });

  it("does not let in someone already declined when a late approval arrives", async () => {
    const { maya, spaceId, jordanId } = await setup();
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`)).status).toBe(200);
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(200);
    expect(await inRoom(spaceId, jordanId)).toBe(false);
    expect(await rows(spaceId, jordanId)).toBe(0);
  });
});
