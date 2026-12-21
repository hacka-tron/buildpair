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
  it("answers not found and leaves no event, note or row", async () => {
    const { maya, spaceId } = await setup();
    const stranger = await signIn(`stranger-${newId()}@example.com`);
    const before = ((await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch).events
      .length;
    for (const who of [newId(), await idOf(stranger)])
      expect((await maya.post(`/spaces/${spaceId}/members/${who}/remove`)).status).toBe(404);
    const after = ((await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch).events
      .length;
    expect(after).toBe(before);
    // The stranger can still ask to join and be let in: nothing was remembered against them.
    const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
    await stranger.post(`/invites/${token}/accept`);
    const strangerId = await idOf(stranger);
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

  it("a block and that person's request landing together never leaves the request", async () => {
    for (let i = 0; i < 6; i++) {
      const maya = await signIn(`maya-${newId()}@example.com`);
      const pest = await signIn(`pest-${newId()}@example.com`);
      const pestId = await idOf(pest);
      const { id: spaceId } = (await (
        await maya.post("/spaces", { name: "Life", purpose: "Family" })
      ).json()) as {
        id: string;
      };
      const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
      // They have to be known to be blocked: first they ask, then the block and a fresh ask race.
      await pest.post(`/invites/${token}/accept`);
      await Promise.all([maya.post("/me/blocks", { userId: pestId }), pest.post(`/invites/${token}/accept`)]);
      const waiting = (
        (await (await maya.get(`/spaces/${spaceId}/requests`)).json()) as { requests: unknown[] }
      ).requests;
      expect(waiting).toEqual([]);
    }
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
