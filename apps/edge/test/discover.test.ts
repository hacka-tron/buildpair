import { env } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { describe, expect, it } from "vitest";
import { type Client, command, join, PASSWORD, signIn } from "./helpers";

type Listing = {
  spaceId: string;
  name: string;
  ownerName: string;
  goals: { title: string }[];
  people: number;
  asked: boolean;
};
const idOf = async (c: Client) => ((await (await c.get("/me")).json()) as { id: string }).id;
const discover = async (c: Client, q = "") =>
  (
    (await (await c.get(`/discover${q ? `?q=${encodeURIComponent(q)}` : ""}`)).json()) as {
      listings: Listing[];
    }
  ).listings;
/** The room updates a listing just after answering, so look again for a moment. */
async function eventually<T>(read: () => Promise<T>, ok: (v: T) => boolean): Promise<T> {
  for (let i = 0; i < 20; i++) {
    const v = await read();
    if (ok(v)) return v;
    await new Promise((r) => setTimeout(r, 50));
  }
  return read();
}

async function listedSpace() {
  const maya = await signIn(`maya-${newId()}@example.com`);
  const name = `Ledgerly ${newId().slice(-6)}`;
  const { id: spaceId } = (await (
    await maya.post("/spaces", { name, purpose: "Invoicing for freelancers" })
  ).json()) as {
    id: string;
  };
  await maya.post(`/spaces/${spaceId}/commands`, {
    commands: [
      command({
        type: "item.create",
        payload: { itemId: newId(), kind: "goal", title: "First 10 paying users" },
      }),
      command({
        type: "item.create",
        payload: { itemId: newId(), kind: "goal", title: "Secret pivot", visibility: "owner" },
      }),
      command({ type: "item.create", payload: { itemId: newId(), kind: "todo", title: "Email Bob" } }),
    ],
  });
  expect((await maya.post(`/spaces/${spaceId}/listing`, { on: true })).status).toBe(200);
  return { maya, spaceId, name };
}

describe("Discover", () => {
  it("shows a listed space to strangers with only its shared goals, and not to its own people", async () => {
    const { maya, spaceId, name } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    const found = (await discover(sam, name)).find((l) => l.spaceId === spaceId);
    expect(found).toMatchObject({ name, ownerName: expect.any(String), people: 1, asked: false });
    expect(found?.goals.map((g) => g.title)).toEqual(["First 10 paying users"]);
    expect(JSON.stringify(found)).not.toContain("Secret pivot");
    expect(JSON.stringify(found)).not.toContain("Email Bob");
    expect((await discover(maya, name)).some((l) => l.spaceId === spaceId)).toBe(false);
    const { spaces } = (await (await maya.get("/spaces")).json()) as { spaces: { listed?: boolean }[] };
    expect(spaces[0]?.listed).toBe(true);
  });

  it("follows changes to the space and disappears when turned off", async () => {
    const { maya, spaceId, name } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    await maya.post(`/spaces/${spaceId}/commands`, {
      commands: [command({ type: "space.edit", payload: { name: `${name} Pro` } })],
    });
    const renamed = await eventually(
      () => discover(sam, name),
      (ls) => ls.some((l) => l.spaceId === spaceId && l.name.endsWith("Pro")),
    );
    expect(renamed.find((l) => l.spaceId === spaceId)?.name).toBe(`${name} Pro`);
    await maya.post(`/spaces/${spaceId}/listing`, { on: false });
    expect((await discover(sam, name)).some((l) => l.spaceId === spaceId)).toBe(false);
  });

  it("only lets the owner list a space", async () => {
    const { maya, spaceId } = await listedSpace();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await join(maya, jordan, spaceId);
    expect((await jordan.post(`/spaces/${spaceId}/listing`, { on: false })).status).toBe(404);
  });

  it("hides listings between people who blocked each other", async () => {
    const { maya, spaceId, name } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    // A block needs a tie first (blocking a complete stranger is refused): Sam offers, then Maya blocks.
    await sam.post(`/discover/${spaceId}/offer`, {});
    await maya.post("/me/blocks", { userId: await idOf(sam) });
    expect((await discover(sam, name)).some((l) => l.spaceId === spaceId)).toBe(false);
  });

  it("turns an offer into a request with a note the owner sees, and caps offers per day", async () => {
    const { maya, spaceId, name } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    const res = await sam.post(`/discover/${spaceId}/offer`, {
      note: "I run a SaaS too, happy to swap notes",
    });
    expect(await res.json()).toEqual({ status: "requested" });
    expect((await discover(sam, name)).find((l) => l.spaceId === spaceId)?.asked).toBe(true);
    const { requests } = (await (await maya.get(`/spaces/${spaceId}/requests`)).json()) as {
      requests: { userId: string; note: string | null }[];
    };
    expect(requests).toEqual([
      expect.objectContaining({ userId: await idOf(sam), note: "I run a SaaS too, happy to swap notes" }),
    ]);
    expect((await sam.post(`/discover/${newId()}/offer`, {})).status).toBe(404);

    // One owner with eleven listed spaces keeps this quick.
    const busy = await signIn(`busy-${newId()}@example.com`);
    const owner = await signIn(`owner-${newId()}@example.com`);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i++) {
      const { id } = (await (await owner.post("/spaces", { name: `S${i}`, purpose: "Testing" })).json()) as {
        id: string;
      };
      await owner.post(`/spaces/${id}/listing`, { on: true });
      statuses.push((await busy.post(`/discover/${id}/offer`, { note: "hi" })).status);
    }
    expect(statuses.slice(0, 10).every((s) => s === 200)).toBe(true);
    expect(statuses[10]).toBe(429);
  }, 30_000);

  it("takes a goal off the card once it's made private, and refreshes a request asked again", async () => {
    const { maya, spaceId, name } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    const goalId = newId();
    await maya.post(`/spaces/${spaceId}/commands`, {
      commands: [
        command({ type: "item.create", payload: { itemId: goalId, kind: "goal", title: "Raise a round" } }),
      ],
    });
    await eventually(
      () => discover(sam, name),
      (ls) => ls.some((l) => l.goals.some((g) => g.title === "Raise a round")),
    );
    await maya.post(`/spaces/${spaceId}/commands`, {
      commands: [command({ type: "item.visibility", payload: { itemId: goalId, visibility: "owner" } })],
    });
    const after = await eventually(
      () => discover(sam, name),
      (ls) => !ls.some((l) => l.goals.some((g) => g.title === "Raise a round")),
    );
    expect(JSON.stringify(after)).not.toContain("Raise a round");
    // Someone the offerer blocked can't be offered to.
    await sam.post("/me/blocks", { userId: await idOf(maya) });
    expect((await sam.post(`/discover/${spaceId}/offer`, {})).status).toBe(404);
  });

  it("takes the owner's first name from their account", async () => {
    const { spaceId, name } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    const found = (await discover(sam, name)).find((l) => l.spaceId === spaceId);
    // Test accounts are named after their email's first part, so that's the account name here.
    expect(found?.ownerName).toMatch(/^maya-/);
  });

  it("supports each other: the owner can let them in and join their space back", async () => {
    const { maya, spaceId } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    const { id: samSpace } = (await (
      await sam.post("/spaces", { name: "Shipnote", purpose: "Changelogs" })
    ).json()) as {
      id: string;
    };
    const stranger = await signIn(`x-${newId()}@example.com`);
    const { id: notSams } = (await (
      await stranger.post("/spaces", { name: "Other", purpose: "Other" })
    ).json()) as {
      id: string;
    };
    expect(
      (await sam.post(`/discover/${spaceId}/offer`, { note: "swap?", mutualSpaceId: notSams })).status,
    ).toBe(400);
    await sam.post(`/discover/${spaceId}/offer`, { note: "swap?", mutualSpaceId: samSpace });
    const { requests } = (await (await maya.get(`/spaces/${spaceId}/requests`)).json()) as {
      requests: { userId: string; mutual: { spaceId: string; name: string } | null }[];
    };
    expect(requests[0]?.mutual).toMatchObject({ spaceId: samSpace, name: "Shipnote" });
    const samId = await idOf(sam);
    await maya.post(`/spaces/${spaceId}/requests/${samId}/approve`, { supportBack: true });
    expect((await sam.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(200);
    expect((await maya.get(`/spaces/${samSpace}/events?after=0`)).status).toBe(200);
  });

  it("doesn't let the owner back into a space they were removed from after the offer", async () => {
    const { maya, spaceId } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    const { id: samSpace } = (await (
      await sam.post("/spaces", { name: "Shipnote", purpose: "Changelogs" })
    ).json()) as { id: string };
    await join(sam, maya, samSpace);
    const [mayaId, samId] = [await idOf(maya), await idOf(sam)];
    await sam.post(`/discover/${spaceId}/offer`, { mutualSpaceId: samSpace });
    expect((await sam.post(`/spaces/${samSpace}/members/${mayaId}/remove`)).status).toBe(200);
    await maya.post(`/spaces/${spaceId}/requests/${samId}/approve`, { supportBack: true });
    expect((await sam.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(200);
    expect((await maya.get(`/spaces/${samSpace}/events?after=0`)).status).toBe(404);
  });

  it("lets the owner back into a space they were removed from before the offer", async () => {
    const { maya, spaceId } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    const { id: samSpace } = (await (
      await sam.post("/spaces", { name: "Shipnote", purpose: "Changelogs" })
    ).json()) as { id: string };
    await join(sam, maya, samSpace);
    const [mayaId, samId] = [await idOf(maya), await idOf(sam)];
    await sam.post(`/spaces/${samSpace}/members/${mayaId}/remove`);
    await sam.post(`/discover/${spaceId}/offer`, { mutualSpaceId: samSpace });
    await maya.post(`/spaces/${spaceId}/requests/${samId}/approve`, { supportBack: true });
    expect((await maya.get(`/spaces/${samSpace}/events?after=0`)).status).toBe(200);
  });

  it("only joins back when asked to", async () => {
    const { maya, spaceId } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    const { id: samSpace } = (await (
      await sam.post("/spaces", { name: "Shipnote", purpose: "Changelogs" })
    ).json()) as {
      id: string;
    };
    await sam.post(`/discover/${spaceId}/offer`, { mutualSpaceId: samSpace });
    await maya.post(`/spaces/${spaceId}/requests/${await idOf(sam)}/approve`);
    expect((await maya.get(`/spaces/${samSpace}/events?after=0`)).status).toBe(404);
  });

  it("doesn't join back when blocked, deleted, or declined", async () => {
    const offer = async () => {
      const { maya, spaceId } = await listedSpace();
      const sam = await signIn(`sam-${newId()}@example.com`);
      const { id: samSpace } = (await (
        await sam.post("/spaces", { name: "Shipnote", purpose: "Changelogs" })
      ).json()) as {
        id: string;
      };
      await sam.post(`/discover/${spaceId}/offer`, { mutualSpaceId: samSpace });
      return { maya, spaceId, sam, samSpace, samId: await idOf(sam) };
    };
    // Blocked after offering: they join, but the owner isn't added back.
    const a = await offer();
    await a.sam.post("/me/blocks", { userId: await idOf(a.maya) });
    await a.maya.post(`/spaces/${a.spaceId}/requests/${a.samId}/approve`, { supportBack: true });
    expect((await a.maya.get(`/spaces/${a.samSpace}/events?after=0`)).status).toBe(404);
    // Their space was deleted (they deleted their account): nothing breaks and nobody joins.
    const b = await offer();
    expect((await b.sam.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    expect(
      (await b.maya.post(`/spaces/${b.spaceId}/requests/${b.samId}/approve`, { supportBack: true })).status,
    ).toBe(200);
    expect((await b.maya.get(`/spaces/${b.samSpace}/events?after=0`)).status).toBe(404);
    // Declined: nobody joins either space.
    const d = await offer();
    await d.maya.post(`/spaces/${d.spaceId}/requests/${d.samId}/decline`, { supportBack: true });
    expect((await d.maya.get(`/spaces/${d.samSpace}/events?after=0`)).status).toBe(404);
  }, 30_000);
});

describe("card 146: the offer limit", () => {
  const listed = async (owner: Client, name = "Testing") => {
    const { id } = (await (await owner.post("/spaces", { name, purpose: "Testing" })).json()) as {
      id: string;
    };
    expect((await owner.post(`/spaces/${id}/listing`, { on: true })).status).toBe(200);
    return id;
  };
  const offerCount = async (userId: string) =>
    (
      await env.DB.prepare("SELECT count(*) AS n FROM offers WHERE user_id = ?").bind(userId).first<{
        n: number;
      }>()
    )?.n;

  it("counts answered offers, so declining them does not give offers back", async () => {
    const owner = await signIn(`owner-${newId()}@example.com`);
    const busy = await signIn(`busy-${newId()}@example.com`);
    const busyId = await idOf(busy);
    for (let i = 0; i < 10; i++) {
      const id = await listed(owner, `S${i}`);
      expect((await busy.post(`/discover/${id}/offer`, { note: "hi" })).status).toBe(200);
      expect((await owner.post(`/spaces/${id}/requests/${busyId}/decline`)).status).toBe(200);
    }
    const last = await listed(owner, "Last");
    expect((await busy.post(`/discover/${last}/offer`, { note: "hi" })).status).toBe(429);
  }, 40_000);

  it("counts offers to an owner who blocked them, so the limit says nothing about a block", async () => {
    const { maya, spaceId } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    expect((await sam.post(`/discover/${spaceId}/offer`, {})).status).toBe(200);
    expect((await maya.post("/me/blocks", { userId: await idOf(sam) })).status).toBe(200);
    // One person repeating the same offer to the same space still gets the same answer and counts each time.
    const statuses: number[] = [];
    for (let i = 0; i < 10; i++) statuses.push((await sam.post(`/discover/${spaceId}/offer`, {})).status);
    expect(statuses.slice(0, 9)).toEqual(Array(9).fill(200));
    expect(statuses[9]).toBe(429);
  }, 30_000);

  it("holds at 10 when offers arrive at the same moment, and a refused offer changes nothing", async () => {
    const { spaceId } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    const samId = await idOf(sam);
    const results = await Promise.all(
      Array.from({ length: 25 }, () => sam.post(`/discover/${spaceId}/offer`, { note: "hi" })),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 200)).toHaveLength(10);
    expect(statuses.filter((s) => s === 429)).toHaveLength(15);
    expect(await offerCount(samId)).toBe(10);
    // Refused: no request is made on a fresh space either.
    const fresh = await listedSpace();
    expect((await sam.post(`/discover/${fresh.spaceId}/offer`, { note: "hi" })).status).toBe(429);
    const { requests } = (await (await fresh.maya.get(`/spaces/${fresh.spaceId}/requests`)).json()) as {
      requests: unknown[];
    };
    expect(requests).toEqual([]);
  }, 40_000);

  it("does not use one up for an offer that is refused before it is counted", async () => {
    const { spaceId } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    for (let i = 0; i < 12; i++) expect((await sam.post(`/discover/${newId()}/offer`, {})).status).toBe(404);
    expect((await sam.post(`/discover/${spaceId}/offer`, { mutualSpaceId: newId() })).status).toBe(400);
    expect(await offerCount(await idOf(sam))).toBe(0);
    expect((await sam.post(`/discover/${spaceId}/offer`, {})).status).toBe(200);
  });

  it("keeps only the person and the time, and clears old rows when someone offers", async () => {
    const cols = await env.DB.prepare("SELECT name FROM pragma_table_info('offers') ORDER BY cid").all<{
      name: string;
    }>();
    expect(cols.results.map((r) => r.name)).toEqual(["user_id", "created_at"]);
    const { spaceId } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    const old = await signIn(`old-${newId()}@example.com`);
    const oldId = await idOf(old);
    await env.DB.prepare("INSERT INTO offers (user_id, created_at) VALUES (?, ?)")
      .bind(oldId, Date.now() - 25 * 3_600_000)
      .run();
    expect((await sam.post(`/discover/${spaceId}/offer`, {})).status).toBe(200);
    expect(await offerCount(oldId)).toBe(0);
    expect(await offerCount(await idOf(sam))).toBe(1);
  });

  it("goes with the account", async () => {
    const { spaceId } = await listedSpace();
    const sam = await signIn(`sam-${newId()}@example.com`);
    const samId = await idOf(sam);
    expect((await sam.post(`/discover/${spaceId}/offer`, {})).status).toBe(200);
    expect(await offerCount(samId)).toBe(1);
    expect((await sam.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    expect(await offerCount(samId)).toBe(0);
  });
});

describe("card 247: looking people up when blocking", () => {
  it("has no full table scan left in the check", async () => {
    const plan = await env.DB.prepare(
      `EXPLAIN QUERY PLAN
       WITH ties AS (
         SELECT space_id, user_id FROM memberships WHERE user_id IN (?1, ?2)
         UNION SELECT space_id, user_id FROM past_memberships WHERE user_id IN (?1, ?2)
       )
       SELECT 1 AS ok WHERE
         EXISTS (SELECT 1 FROM ties a JOIN ties b ON b.space_id = a.space_id WHERE a.user_id = ?1 AND b.user_id = ?2)
         OR EXISTS (SELECT 1 FROM memberships o JOIN join_requests r ON r.space_id = o.space_id AND r.user_id = ?2 WHERE o.user_id = ?1 AND o.role = 'owner')
         OR EXISTS (SELECT 1 FROM listings WHERE owner_id = ?2)
         OR EXISTS (SELECT 1 FROM blocks WHERE blocker_id = ?1 AND blocked_id = ?2)`,
    )
      .bind("a", "b")
      .all<{ detail: string }>();
    // "SCAN a" reads the two people's own rows, which the query just collected through the indexes. No
    // table is read whole.
    const scans = plan.results
      .map((r) => r.detail)
      .filter((d) => /^SCAN (memberships|past_memberships|listings|join_requests|blocks)\b/.test(d));
    expect(scans).toEqual([]);
    const details = plan.results.map((r) => r.detail).join("\n");
    expect(details).toContain("past_memberships_user_idx");
    expect(details).toContain("listings_owner_idx");
  });
});
