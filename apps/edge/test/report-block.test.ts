import { env, SELF } from "cloudflare:test";
import { applyEvents, emptySpace, newId } from "@buildpair/domain";
import type { SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { type Client, command, join, PASSWORD, signIn } from "./helpers";

type Batch = { events: SpaceEvent[] };
const idOf = async (c: Client) => ((await (await c.get("/me")).json()) as { id: string }).id;

async function setup() {
  const maya = await signIn(`maya-${newId()}@example.com`);
  const jordan = await signIn(`jordan-${newId()}@example.com`);
  const { id: spaceId } = (await (
    await maya.post("/spaces", { name: "Life", purpose: "Family" })
  ).json()) as {
    id: string;
  };
  await join(maya, jordan, spaceId);
  return { maya, jordan, spaceId, mayaId: await idOf(maya), jordanId: await idOf(jordan) };
}

describe("leaving and removing people", () => {
  it("lets the owner remove a supporter, who then can't get back in without a new request", async () => {
    const { maya, jordan, spaceId, jordanId } = await setup();
    await jordan.post(`/spaces/${spaceId}/commands`, {
      commands: [command({ type: "message.send", payload: { messageId: newId(), body: "hi all" } })],
    });
    expect((await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(200);
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(404);
    expect((await jordan.post(`/spaces/${spaceId}/ticket`)).status).toBe(404);
    const log = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch;
    expect(log.events.some((e) => e.type === "member.removed")).toBe(true);
    expect(JSON.stringify(log)).toContain("hi all");
  });

  it("lets a supporter leave, but not remove others, and the owner can't leave", async () => {
    const { maya, jordan, spaceId, mayaId, jordanId } = await setup();
    expect((await jordan.post(`/spaces/${spaceId}/members/${mayaId}/remove`)).status).toBe(409);
    expect((await maya.post(`/spaces/${spaceId}/members/${mayaId}/remove`)).status).toBe(409);
    expect((await jordan.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(200);
    const { spaces } = (await (await jordan.get("/spaces")).json()) as { spaces: unknown[] };
    expect(spaces).toEqual([]);
    const sam = await signIn(`sam-${newId()}@example.com`);
    expect((await sam.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(404);
  });
});

describe("blocking", () => {
  it("lists blocks, drops the blocked person's join requests, and can be undone", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const pest = await signIn(`pest-${newId()}@example.com`);
    const pestId = await idOf(pest);
    const { id: spaceId } = (await (
      await maya.post("/spaces", { name: "Life", purpose: "Family" })
    ).json()) as {
      id: string;
    };
    const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
    await pest.post(`/invites/${token}/accept`);
    expect((await maya.post("/me/blocks", { userId: pestId })).status).toBe(200);
    // The waiting request went with the block, and asking again goes nowhere, without saying so.
    const waiting = async () =>
      ((await (await maya.get(`/spaces/${spaceId}/requests`)).json()) as { requests: unknown[] }).requests;
    expect(await waiting()).toEqual([]);
    expect(await (await pest.post(`/invites/${token}/accept`)).json()).toMatchObject({ status: "requested" });
    expect(await waiting()).toEqual([]);
    const { blocks } = (await (await maya.get("/me/blocks")).json()) as { blocks: { userId: string }[] };
    expect(blocks.map((b) => b.userId)).toEqual([pestId]);
    expect((await maya.post(`/me/blocks/${pestId}/remove`)).status).toBe(200);
    await pest.post(`/invites/${token}/accept`);
    expect(await waiting()).toHaveLength(1);
    expect((await maya.post("/me/blocks", { userId: await idOf(maya) })).status).toBe(400);
  });
});

describe("reporting", () => {
  it("stores a report of a message the reporter can see, by its author only", async () => {
    const { maya, jordan, spaceId, mayaId, jordanId } = await setup();
    const messageId = newId();
    await jordan.post(`/spaces/${spaceId}/commands`, {
      commands: [command({ type: "message.send", payload: { messageId, body: "something nasty" } })],
    });
    const ok = await maya.post("/reports", { spaceId, userId: jordanId, messageId, reason: "harassment" });
    expect(ok.status).toBe(201);
    // Wrong author, unknown message, yourself, or a space you're not in: refused.
    expect(
      (await jordan.post("/reports", { spaceId, userId: mayaId, messageId, reason: "spam" })).status,
    ).toBe(404);
    expect(
      (await maya.post("/reports", { spaceId, userId: jordanId, messageId: newId(), reason: "spam" })).status,
    ).toBe(404);
    expect((await maya.post("/reports", { spaceId, userId: mayaId, reason: "spam" })).status).toBe(400);
    const sam = await signIn(`sam-${newId()}@example.com`);
    expect((await sam.post("/reports", { spaceId, userId: jordanId, reason: "spam" })).status).toBe(404);
    expect((await maya.post("/reports", { spaceId, userId: jordanId, reason: "rude" })).status).toBe(400);
    // Reporting the person as a whole works too.
    expect(
      (await maya.post("/reports", { spaceId, userId: jordanId, reason: "other", note: "Keeps spamming" }))
        .status,
    ).toBe(201);
  });

  it("won't report a line about someone else's private item", async () => {
    const { maya, jordan, spaceId, jordanId } = await setup();
    const itemId = newId();
    await jordan.post(`/spaces/${spaceId}/commands`, {
      commands: [
        command({ type: "item.create", payload: { itemId, kind: "todo", title: "Secret" } }),
        command({ type: "item.complete", payload: { itemId, on: "2026-10-16" } }),
      ],
    });
    const log = (await (await jordan.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch;
    const line = log.events.find((e) => e.type === "message.posted");
    if (line?.type !== "message.posted") throw new Error("no line");
    await jordan.post(`/spaces/${spaceId}/commands`, {
      commands: [command({ type: "item.visibility", payload: { itemId, visibility: "owner" } })],
    });
    const res = await maya.post("/reports", {
      spaceId,
      userId: jordanId,
      messageId: line.payload.message.id,
      reason: "spam",
    });
    expect(res.status).toBe(404);
  });

  it("caps reports at 20 a day and only reports people in the space", async () => {
    const { maya, spaceId, jordanId } = await setup();
    const stranger = await signIn(`stranger-${newId()}@example.com`);
    expect(
      (await maya.post("/reports", { spaceId, userId: await idOf(stranger), reason: "spam" })).status,
    ).toBe(404);
    const statuses: number[] = [];
    for (let i = 0; i < 21; i++)
      statuses.push((await maya.post("/reports", { spaceId, userId: jordanId, reason: "spam" })).status);
    expect(statuses.slice(0, 20).every((s) => s === 201)).toBe(true);
    expect(statuses[20]).toBe(429);
  });
});

describe("deleting an account after leaving", () => {
  it("still erases everything they left behind", async () => {
    const { maya, jordan, spaceId, jordanId } = await setup();
    await jordan.post(`/spaces/${spaceId}/commands`, {
      commands: [command({ type: "message.send", payload: { messageId: newId(), body: "Jordan was here" } })],
    });
    expect((await jordan.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(200);
    expect((await jordan.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    const log = await (await maya.get(`/spaces/${spaceId}/events?after=0`)).text();
    expect(log).not.toContain("Jordan was here");
  });
});

describe("card 154: names of people who left", () => {
  it("keeps a leaver's name for the people who still see their messages, not an erased account's", async () => {
    const { maya, jordan, spaceId, jordanId } = await setup();
    await jordan.post(`/spaces/${spaceId}/commands`, {
      commands: [command({ type: "message.send", payload: { messageId: newId(), body: "before I go" } })],
    });
    expect((await jordan.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(200);
    const log = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch;
    const state = applyEvents(emptySpace(), log.events);
    expect(state.messages.some((m) => m.authorId === jordanId)).toBe(true);
    expect(state.members[jordanId]).toBeUndefined();
    expect(state.former[jordanId]).toMatch(/^jordan-/);
    // Deleting the account erases the name along with the messages.
    expect((await jordan.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    const after = applyEvents(
      emptySpace(),
      ((await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch).events,
    );
    expect(after.former[jordanId]).toBeUndefined();
    expect(after.messages.some((m) => m.authorId === jordanId)).toBe(false);
  });
});

describe("card 154: removing someone unknown", () => {
  it("tells the owner not found, and writes nothing for anyone", async () => {
    const { maya, jordan, spaceId } = await setup();
    const stranger = await signIn(`stranger-${newId()}@example.com`);
    const strangerId = await idOf(stranger);
    const eventCount = async () =>
      ((await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch).events.length;
    const before = await eventCount();
    const ghost = newId();
    // The owner: not found, for an ID with no account and for one with an account alike.
    for (const who of [ghost, strangerId])
      expect((await maya.post(`/spaces/${spaceId}/members/${who}/remove`)).status).toBe(404);
    // A supporter keeps today's answer, the same for both.
    for (const who of [ghost, strangerId]) {
      const res = await jordan.post(`/spaces/${spaceId}/members/${who}/remove`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
    }
    expect(await eventCount()).toBe(before);
    const rows = await env.DB.prepare("SELECT user_id FROM past_memberships WHERE user_id IN (?, ?)")
      .bind(ghost, strangerId)
      .all();
    expect(rows.results).toEqual([]);
    // Nothing was remembered against them: they can ask, and be let in.
    const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
    await stranger.post(`/invites/${token}/accept`);
    expect((await maya.post(`/spaces/${spaceId}/requests/${strangerId}/approve`)).status).toBe(200);
    expect((await stranger.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(200);
  });
});

describe("card 154: blocking", () => {
  it("answers the same for a stranger as for an ID that doesn't exist, and lets unblocking always work", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const stranger = await signIn(`stranger-${newId()}@example.com`);
    const strangerId = await idOf(stranger);
    const nobody = await maya.post("/me/blocks", { userId: newId() });
    const refused = await maya.post("/me/blocks", { userId: strangerId });
    expect(refused.status).toBe(nobody.status);
    expect(await refused.json()).toEqual(await nobody.json());
    expect(((await (await maya.get("/me/blocks")).json()) as { blocks: unknown[] }).blocks).toEqual([]);
    expect((await maya.post(`/me/blocks/${strangerId}/remove`)).status).toBe(200);
  });

  it("allows someone you share a space with, someone who left it, and someone who asked to join", async () => {
    const { maya, jordan, spaceId, jordanId } = await setup();
    const sam = await signIn(`sam-${newId()}@example.com`);
    expect((await jordan.post("/me/blocks", { userId: await idOf(maya) })).status).toBe(200);
    expect((await jordan.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(200);
    // Jordan left, but they did share the space.
    expect((await maya.post("/me/blocks", { userId: jordanId })).status).toBe(200);
    const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
    await sam.post(`/invites/${token}/accept`);
    expect((await maya.post("/me/blocks", { userId: await idOf(sam) })).status).toBe(200);
  });
});

describe("card 154: report limit", () => {
  it("holds at 20 a day when reports arrive at the same moment", async () => {
    const { maya, spaceId, jordanId } = await setup();
    const results = await Promise.all(
      Array.from({ length: 30 }, () => maya.post("/reports", { spaceId, userId: jordanId, reason: "spam" })),
    );
    const statuses = results.map((r) => r.status);
    expect(statuses.filter((s) => s === 201)).toHaveLength(20);
    expect(statuses.filter((s) => s === 429)).toHaveLength(10);
  });

  it("does not use one up when the report is refused", async () => {
    const { maya, spaceId, jordanId } = await setup();
    for (let i = 0; i < 25; i++)
      expect(
        (await maya.post("/reports", { spaceId, userId: jordanId, messageId: newId(), reason: "spam" }))
          .status,
      ).toBe(404);
    expect((await maya.post("/reports", { spaceId, userId: jordanId, reason: "spam" })).status).toBe(201);
  });
});

describe("card 154: a kept name goes with the account", () => {
  it("is gone from the log and the saved snapshot once the account is deleted", async () => {
    const { maya, jordan, spaceId, jordanId } = await setup();
    const name = (await signInName(jordan)) as string;
    for (const body of ["one", "two"])
      await jordan.post(`/spaces/${spaceId}/commands`, {
        commands: [command({ type: "message.send", payload: { messageId: newId(), body } })],
      });
    // The owner removes them, then the room carries on until it saves a snapshot that holds the name.
    expect((await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(200);
    for (let i = 0; i < 4; i++)
      await maya.post(`/spaces/${spaceId}/commands`, {
        commands: [command({ type: "message.send", payload: { messageId: newId(), body: `later ${i}` } })],
      });
    const dump = async () => {
      const { runInDurableObject } = await import("cloudflare:test");
      const stub = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));
      return runInDurableObject(stub, async (_r, state) => ({
        events: JSON.stringify(state.storage.sql.exec("SELECT payload FROM events").toArray()),
        snapshot: JSON.stringify(state.storage.sql.exec("SELECT data FROM snapshot").toArray()),
      }));
    };
    expect((await dump()).snapshot).toContain(name);
    expect((await jordan.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    const after = await dump();
    expect(after.events).not.toContain(name);
    expect(after.snapshot).not.toContain(name);
    const log = await (await maya.get(`/spaces/${spaceId}/events?after=0`)).text();
    expect(log).not.toContain(name);
  });
});

async function signInName(c: Client) {
  return ((await (await c.get("/me")).json()) as { name: string }).name;
}

describe("card 154 review: a supporter naming someone else", () => {
  it("gets today's answers, writes nothing, and learns nothing about who is waiting", async () => {
    const { maya, jordan, spaceId } = await setup();
    const sam = await signIn(`sam-${newId()}@example.com`);
    await join(maya, sam, spaceId);
    const waiting = await signIn(`waiting-${newId()}@example.com`);
    const stranger = await signIn(`stranger-${newId()}@example.com`);
    const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
    await waiting.post(`/invites/${token}/accept`);
    const waitingId = await idOf(waiting);
    const answers = [];
    for (const who of [await idOf(sam), waitingId, await idOf(stranger), newId()])
      answers.push((await jordan.post(`/spaces/${spaceId}/members/${who}/remove`)).status);
    expect(answers).toEqual([409, 200, 200, 200]);
    // (Sam was let in by an approval, which notes him; the others must have no row.)
    const rows = await env.DB.prepare("SELECT user_id FROM past_memberships WHERE user_id IN (?, ?)")
      .bind(waitingId, await idOf(stranger))
      .all();
    expect(rows.results).toEqual([]);
    expect((await jordan.post("/me/blocks", { userId: waitingId })).status).toBe(404);
    // And the request is still there for the owner.
    const asking = ((await (await maya.get(`/spaces/${spaceId}/requests`)).json()) as { requests: unknown[] })
      .requests;
    expect(asking).toHaveLength(1);
  });
});

describe("card 154 review: blocking again, and who can be blocked", () => {
  it("blocking again works when the block exists, even when the tie is gone", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const pest = await signIn(`pest-${newId()}@example.com`);
    const pestId = await idOf(pest);
    const { id: spaceId } = (await (
      await maya.post("/spaces", { name: "Life", purpose: "Family" })
    ).json()) as {
      id: string;
    };
    const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
    await pest.post(`/invites/${token}/accept`);
    expect((await maya.post("/me/blocks", { userId: pestId })).status).toBe(200);
    // The block removed the only tie (the request). Blocking again, as a retry, still works.
    expect((await maya.post("/me/blocks", { userId: pestId })).status).toBe(200);
    // Block, unblock, block again: nothing ties them now.
    expect((await maya.post(`/me/blocks/${pestId}/remove`)).status).toBe(200);
    expect((await maya.post("/me/blocks", { userId: pestId })).status).toBe(404);
  });

  it("doesn't let you find out an owner blocked you by having asked to join", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const sam = await signIn(`sam-${newId()}@example.com`);
    const mayaId = await idOf(maya);
    const { id: spaceId } = (await (
      await maya.post("/spaces", { name: "Life", purpose: "Family" })
    ).json()) as {
      id: string;
    };
    const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
    await sam.post(`/invites/${token}/accept`);
    // An unlisted space: asking to join is no reason for Sam to be able to block Maya.
    expect((await sam.post("/me/blocks", { userId: mayaId })).status).toBe(404);
  });
});

describe("card 326: the people you blocked", () => {
  type Blocks = { blocks: { userId: string; name: string }[] };
  const listOf = async (c: Client) => ((await (await c.get("/me/blocks")).json()) as Blocks).blocks;

  it("lists names to the person who blocked and to nobody else, and only they can change it", async () => {
    const { maya, jordan, mayaId, jordanId } = await setup();
    await maya.post("/me/blocks", { userId: jordanId });
    const mine = [{ userId: jordanId, name: await signInName(jordan) }];
    expect(await listOf(maya)).toEqual(mine);
    const sam = await signIn(`sam-${newId()}@example.com`);
    for (const other of [jordan, sam]) {
      expect(await listOf(other)).toEqual([]);
      // Naming the person who blocked gets nobody their list.
      const asked = await other.get(`/me/blocks?as=${mayaId}`);
      expect(asked.status).toBeGreaterThanOrEqual(400);
      expect(await asked.text()).not.toContain(jordanId);
      for (const who of [jordanId, mayaId]) await other.post(`/me/blocks/${who}/remove`);
    }
    expect(await listOf(maya)).toEqual(mine);
  });

  it("drops someone whose account is gone, but not while it is only being deleted", async () => {
    const { maya, jordan, jordanId } = await setup();
    await maya.post("/me/blocks", { userId: jordanId });
    // This list also hides their messages, so it holds them until those are erased. A deletion can fail too.
    await env.DB.prepare("INSERT INTO account_erasures (user_id, started_at) VALUES (?, ?)")
      .bind(jordanId, Date.now())
      .run();
    expect((await listOf(maya)).map((b) => b.userId)).toEqual([jordanId]);
    expect((await jordan.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    expect(await listOf(maya)).toEqual([]);
  });

  it("unblocking, twice too, tells the other person nothing and brings no compliment or request back", async () => {
    const { maya, jordan, spaceId, mayaId, jordanId } = await setup();
    const { id: other } = (await (
      await maya.post("/spaces", { name: "Work", purpose: "Shipping" })
    ).json()) as { id: string };
    const { token } = (await (await maya.post(`/spaces/${other}/invites`)).json()) as { token: string };
    await jordan.post(`/invites/${token}/accept`);
    expect((await jordan.post(`/people/${mayaId}/compliments`, { tag: "friendly", on: true })).status).toBe(
      200,
    );
    await maya.post("/me/blocks", { userId: jordanId });

    const { ticket } = (await (await jordan.post("/me/ticket")).json()) as { ticket: string };
    const ws = (
      await SELF.fetch(`http://localhost:8787/me/ws?ticket=${ticket}`, { headers: { upgrade: "websocket" } })
    ).webSocket!;
    ws.accept();
    const heard: unknown[] = [];
    ws.addEventListener("message", (e) => void heard.push(e.data));
    await new Promise((r) => setTimeout(r, 200));
    const before = heard.length;
    const sees = async () =>
      Promise.all(
        [`/spaces/${spaceId}/events?after=0`, "/spaces", "/me", "/me/blocks", "/me/invitations"].map(
          async (path) => (await jordan.get(path)).text(),
        ),
      );
    const seen = await sees();
    for (let i = 0; i < 2; i++) expect((await maya.post(`/me/blocks/${jordanId}/remove`)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 200));
    expect(await sees()).toEqual(seen);
    expect(heard).toHaveLength(before);
    ws.close();

    const { requests } = (await (await maya.get(`/spaces/${other}/requests`)).json()) as {
      requests: unknown[];
    };
    expect(requests).toEqual([]);
    const profile = (await (await maya.get(`/people/${mayaId}`)).json()) as { compliments: unknown[] };
    expect(profile.compliments).toEqual([]);
  });
});
