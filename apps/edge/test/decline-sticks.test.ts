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
async function withRoom(
  how: {
    down?: string[] | "all";
    lostReply?: string[];
    /** Runs before the named call. */
    before?: Record<string, () => Promise<void>>;
    /** Runs after the named call has done its work. */
    after?: Record<string, () => Promise<void>>;
  },
  run: () => Promise<void>,
) {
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
            const before = how.before?.[prop];
            const after = how.after?.[prop];
            if (before || after)
              return async (...a: unknown[]) => {
                await before?.();
                if (how.down === "all" || how.down?.includes(prop)) throw new Error("unreachable");
                const out = await call(...a);
                await after?.();
                if (how.lostReply?.includes(prop)) throw new Error("reply lost");
                return out;
              };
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
    const res = await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`);
    expect(res.status).toBe(409);
    expect(JSON.stringify(await res.json())).toContain("already in the space");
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

  it("answers OK for a person with nothing in the space, and 503 when the space can't be asked", async () => {
    const { maya, spaceId, jordanId } = await setup();
    await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`);
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`)).status).toBe(200);
    await withRoom({ down: "all" }, async () => {
      expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`)).status).toBe(503);
    });
  });

  it("says another answer may be under way when only a list row is left and no request is waiting", async () => {
    const { maya, spaceId, jordanId } = await setup();
    await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`);
    await env.DB.prepare(
      "INSERT INTO memberships (space_id, user_id, role, joined_at) VALUES (?, ?, 'supporter', ?)",
    )
      .bind(spaceId, jordanId, Date.now())
      .run();
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`)).status).toBe(409);
    // A row the room doesn't back goes with it, so trying again settles it.
    expect(await rows(spaceId, jordanId)).toBe(0);
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`)).status).toBe(200);
  });

  it("keeps a new request from someone who left while their approval was finishing", async () => {
    const { maya, spaceId, token, jordan, jordanId } = await setup();
    const rooms = env.SPACE_ROOM;
    const joined = () => rooms.get(rooms.idFromName(spaceId)).isMember(jordanId);
    let left = false;
    await withRoom(
      {
        after: {
          isMember: async () => {
            if (left || !(await joined()) || !(await rows(spaceId, jordanId))) return;
            left = true;
            expect((await jordan.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(200);
            const again = await jordan.post(`/invites/${token}/accept`);
            expect(((await again.json()) as { status: string }).status).toBe("requested");
          },
        },
      },
      async () => {
        await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
      },
    );
    expect(left).toBe(true);
    expect(await inRoom(spaceId, jordanId)).toBe(false);
    expect(await waiting(maya, spaceId)).toContain(jordanId);
  });

  it("stops a link repair that was already on its way after a decline dropped only a list row", async () => {
    const { maya, spaceId, jordanId } = await setup();
    await env.DB.prepare(
      "INSERT INTO memberships (space_id, user_id, role, joined_at) VALUES (?, ?, 'supporter', ?)",
    )
      .bind(spaceId, jordanId, Date.now())
      .run();
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`)).status).toBe(200);
    const stub = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));
    expect(await stub.addMember({ userId: jordanId, role: "supporter", name: "Jordan" })).toBe(false);
    // A later approval is still the owner's word and lets them in.
    await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
    expect(await inRoom(spaceId, jordanId)).toBe(false);
  });

  it("writes nothing about a person who was never in the space when their request is declined", async () => {
    const { maya, spaceId, jordanId } = await setup();
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`)).status).toBe(200);
    const past = await env.DB.prepare("SELECT 1 FROM past_memberships WHERE space_id = ? AND user_id = ?")
      .bind(spaceId, jordanId)
      .all();
    expect(past.results.length).toBe(0);
    const { events } = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as {
      events: { type: string }[];
    };
    expect(events.some((e) => e.type === "member.removed")).toBe(false);
  });

  it("writes no 'removed' event for a person who had only a list row", async () => {
    const { maya, spaceId, jordanId } = await setup();
    await env.DB.prepare(
      "INSERT INTO memberships (space_id, user_id, role, joined_at) VALUES (?, ?, 'supporter', ?)",
    )
      .bind(spaceId, jordanId, Date.now())
      .run();
    await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`);
    const { events } = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as {
      events: { type: string }[];
    };
    expect(events.some((e) => e.type === "member.removed")).toBe(false);
  });

  it("removes a request that was made while an approval ran", async () => {
    const { maya, spaceId, jordanId } = await setup();
    await withRoom(
      {
        after: {
          addMember: async () => {
            await env.DB.prepare(
              "INSERT OR REPLACE INTO join_requests (space_id, user_id, name, note, created_at) VALUES (?, ?, 'Jordan', '', ?)",
            )
              .bind(spaceId, jordanId, Date.now())
              .run();
          },
        },
      },
      async () => {
        expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(200);
      },
    );
    expect(await waiting(maya, spaceId)).toEqual([]);
    expect(await inRoom(spaceId, jordanId)).toBe(true);
  });

  it("drops a new request from a person who is already in the room (link and Discover)", async () => {
    const { maya, spaceId, token } = await setup();
    await maya.post(`/spaces/${spaceId}/listing`, { on: true });
    const sam = await signIn(`sam-${newId()}@example.com`);
    const samId = await idOf(sam);
    const stub = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));
    await stub.addMember({ userId: samId, role: "supporter", name: "Sam" });
    const res = await sam.post(`/invites/${token}/accept`);
    expect(((await res.json()) as { status: string }).status).toBe("member");
    expect(await waiting(maya, spaceId)).not.toContain(samId);
    // "member" is only said when the space really opens for them.
    expect(await rows(spaceId, samId)).toBe(1);
    expect(await status(sam, spaceId)).toBe(200);
    const offer = await sam.post(`/discover/${spaceId}/offer`, { note: "hi" });
    expect(((await offer.json()) as { status: string }).status).toBe("member");
    expect(await waiting(maya, spaceId)).not.toContain(samId);
  });

  it("keeps a waiting request when the person is only a leftover list row and the room says no", async () => {
    const { maya, spaceId, token, jordan, jordanId } = await setup();
    await env.DB.prepare(
      "INSERT INTO memberships (space_id, user_id, role, joined_at) VALUES (?, ?, 'supporter', ?)",
    )
      .bind(spaceId, jordanId, Date.now())
      .run();
    await withRoom({ down: ["addMember"] }, async () => {
      await jordan.post(`/invites/${token}/accept`);
    });
    expect(await waiting(maya, spaceId)).toContain(jordanId);
  });

  it("does not throw out a person let in by a still-unfinished approval when an expired request is approved", async () => {
    const { maya, spaceId, jordanId } = await setup();
    await env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId)).addMember({
      userId: jordanId,
      role: "supporter",
      name: "Jordan",
    });
    await env.DB.prepare("UPDATE join_requests SET created_at = ? WHERE space_id = ?")
      .bind(Date.now() - 8 * 86_400_000, spaceId)
      .run();
    const res = await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
    expect(res.status).toBe(200);
    expect(await inRoom(spaceId, jordanId)).toBe(true);
  });

  it("does not bring back the request of someone the owner has just blocked", async () => {
    const { maya, spaceId, jordanId } = await setup();
    const mayaId = await idOf(maya);
    await withRoom(
      {
        lostReply: ["addMember"],
        after: {
          addMember: async () => {
            await env.DB.prepare("INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)")
              .bind(mayaId, jordanId, Date.now())
              .run();
          },
        },
      },
      async () => {
        await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
      },
    );
    expect(await waiting(maya, spaceId)).toEqual([]);
  });

  it("answers OK when a decline can't finish because the account is gone", async () => {
    const { maya, spaceId, jordanId } = await setup();
    await withRoom(
      {
        down: ["isMember"],
        before: {
          isMember: async () => {
            await env.DB.prepare("DELETE FROM user WHERE id = ?").bind(jordanId).run();
          },
        },
      },
      async () => {
        expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/decline`)).status).toBe(200);
      },
    );
  });

  it("makes a person who joined by 'let in and support back' a member whose own request is gone", async () => {
    const { maya, spaceId, jordan, jordanId } = await setup();
    // Jordan owns another space, and Maya asked to join it.
    const { id: s2 } = (await (await jordan.post("/spaces", { name: "Shipnote", purpose: "x" })).json()) as {
      id: string;
    };
    const { token: t2 } = (await (await jordan.post(`/spaces/${s2}/invites`)).json()) as { token: string };
    await maya.post(`/invites/${t2}/accept`);
    await maya.post(`/spaces/${spaceId}/listing`, { on: true });
    await jordan.post(`/discover/${spaceId}/offer`, { note: "swap", mutualSpaceId: s2 });
    const mayaId = await idOf(maya);
    expect(
      (await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`, { supportBack: true })).status,
    ).toBe(200);
    expect(await inRoom(s2, mayaId)).toBe(true);
    expect(await waiting(jordan, s2)).toEqual([]);
    // A decline of the old request does not throw her out.
    expect((await jordan.post(`/spaces/${s2}/requests/${mayaId}/decline`)).status).toBe(409);
    expect(await inRoom(s2, mayaId)).toBe(true);
  });
});
