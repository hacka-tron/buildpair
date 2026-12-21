import { SELF } from "cloudflare:test";
import { applyEvents, emptySpace, newId } from "@buildpair/domain";
import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { command, join, openSocket, signIn } from "./helpers";

type Batch = { after: number; upTo: number; events: SpaceEvent[] };

async function makeSpace(name = "Life") {
  const maya = await signIn(`maya-${newId()}@example.com`);
  const res = await maya.post("/spaces", { name, purpose: "Family, health and the house" });
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: string };
  return { maya, spaceId: id };
}

describe("API", () => {
  it("reports health without signing in", async () => {
    const res = await SELF.fetch("http://localhost:8787/health");
    expect(await res.json()).toEqual({ ok: true, environment: "test" });
  });

  it("requires a session for space routes", async () => {
    const res = await SELF.fetch("http://localhost:8787/spaces");
    expect(res.status).toBe(401);
  });

  it("creates a space and lists it for its owner", async () => {
    const { maya, spaceId } = await makeSpace();
    const { spaces } = (await (await maya.get("/spaces")).json()) as {
      spaces: { id: string; role: string }[];
    };
    expect(spaces).toEqual([expect.objectContaining({ id: spaceId, role: "owner" })]);
  });

  it("lets the owner rename and recolor a space, and the list follows", async () => {
    const { maya, spaceId } = await makeSpace();
    const res = await maya.post(`/spaces/${spaceId}/commands`, {
      commands: [command({ type: "space.edit", payload: { name: "Home", color: "teal" } })],
    });
    expect(((await res.json()) as { results: { ok: boolean }[] }).results[0]?.ok).toBe(true);
    const { spaces } = (await (await maya.get("/spaces")).json()) as {
      spaces: { id: string; name: string; color: string | null }[];
    };
    expect(spaces[0]).toMatchObject({ id: spaceId, name: "Home", color: "teal" });
  });

  it("keeps the color when renamed, then returns to automatic and can pick again", async () => {
    const { maya, spaceId } = await makeSpace();
    for (const [payload, expected] of [
      [{ color: "teal" }, { name: "Life", color: "teal" }],
      [{ name: "Home" }, { name: "Home", color: "teal" }],
      [{ color: null }, { name: "Home", color: null }],
      [{ color: "pink" }, { name: "Home", color: "pink" }],
    ] as const) {
      const res = await maya.post(`/spaces/${spaceId}/commands`, {
        commands: [command({ type: "space.edit", payload })],
      });
      expect(await res.json()).toMatchObject({ results: [{ ok: true }] });
      const { spaces } = (await (await maya.get("/spaces")).json()) as { spaces: unknown[] };
      expect(spaces[0]).toMatchObject(expected);
      const batch = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch;
      expect(
        applyEvents(
          emptySpace(),
          batch.events.map((event) => SpaceEvent.parse(event)),
        ),
      ).toMatchObject(expected);
    }
  });

  it("won't let a supporter change a space's details", async () => {
    const { maya, spaceId } = await makeSpace();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await join(maya, jordan, spaceId);
    const res = await jordan.post(`/spaces/${spaceId}/commands`, {
      commands: [command({ type: "space.edit", payload: { name: "Mine now" } })],
    });
    expect(((await res.json()) as { results: { ok: boolean }[] }).results[0]?.ok).toBe(false);
    const { spaces } = (await (await maya.get("/spaces")).json()) as { spaces: { name: string }[] };
    expect(spaces[0]?.name).toBe("Life");
  });

  it("requires a purpose for a new space", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const res = await maya.post("/spaces", { name: "Life", purpose: "" });
    expect(res.status).toBe(400);
  });

  it("applies commands over HTTPS once, even when retried", async () => {
    const { maya, spaceId } = await makeSpace();
    const itemId = newId();
    const create = command({ type: "item.create", payload: { itemId, kind: "todo", title: "Pay rent" } });
    const first = (await (await maya.post(`/spaces/${spaceId}/commands`, { commands: [create] })).json()) as {
      results: { ok: boolean; seq: number }[];
    };
    const retry = (await (
      await maya.post(`/spaces/${spaceId}/commands`, { commands: [create] })
    ).json()) as typeof first;
    expect(retry.results[0]).toEqual(first.results[0]);
    const batch = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch;
    expect(batch.events.filter((e) => e.type === "item.created")).toHaveLength(1);
  });

  it("lets an invited supporter join, but hides the owner's private items from them", async () => {
    const { maya, spaceId } = await makeSpace();
    const privateId = newId();
    await maya.post(`/spaces/${spaceId}/commands`, {
      commands: [
        command({
          type: "item.create",
          payload: { itemId: privateId, kind: "todo", title: "Renew passport", visibility: "owner" },
        }),
        command({ type: "item.create", payload: { itemId: newId(), kind: "todo", title: "Pick up kids" } }),
      ],
    });
    const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(404);
    expect((await jordan.post(`/invites/${token}/accept`)).status).toBe(200);
    // Asking isn't joining: nothing is visible until the owner says yes.
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(404);
    const { id: jordanId } = (await (await jordan.get("/me")).json()) as { id: string };
    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(200);

    const seen = (await (await jordan.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch;
    const titles = seen.events.flatMap((e) => (e.type === "item.created" ? [e.payload.item.title] : []));
    expect(titles).toEqual(["Pick up kids"]);
    const ownerView = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch;
    expect(seen.upTo).toBe(ownerView.upTo);
  });

  it("takes an item off other members' devices when it's made private, and back when shared", async () => {
    const { maya, spaceId } = await makeSpace();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await join(maya, jordan, spaceId);
    const itemId = newId();
    await maya.post(`/spaces/${spaceId}/commands`, {
      commands: [
        command({ type: "item.create", payload: { itemId, kind: "todo", title: "See therapist" } }),
        command({ type: "item.complete", payload: { itemId, on: "2026-10-16" } }),
      ],
    });
    const b = await openSocket(jordan, spaceId);
    b.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: 0 });
    await b.waitFor((m) => m.t === "events");

    await maya.post(`/spaces/${spaceId}/commands`, {
      commands: [command({ type: "item.visibility", payload: { itemId, visibility: "owner" } })],
    });
    const live = await b.waitFor(
      (m) => m.t === "events" && m.events.some((e) => e.type === "item.visibility"),
    );
    expect(JSON.stringify(live)).not.toContain("See therapist");
    const fresh = await (await jordan.get(`/spaces/${spaceId}/events?after=0`)).text();
    expect(fresh).not.toContain("See therapist");

    await maya.post(`/spaces/${spaceId}/commands`, {
      commands: [command({ type: "item.visibility", payload: { itemId, visibility: "space" } })],
    });
    const back = await b.waitFor(
      (m) =>
        m.t === "events" &&
        m.events.some((e) => e.type === "item.visibility" && e.payload.visibility === "space"),
    );
    expect(JSON.stringify(back)).toContain("See therapist");
    b.ws.close();
  });

  it("tells a client that's too old to update instead of sending it events it can't read", async () => {
    const { maya, spaceId } = await makeSpace();
    const a = await openSocket(maya, spaceId);
    a.send({ t: "hello", v: MIN_PROTOCOL_VERSION - 1, afterSeq: 0 });
    await a.waitFor((m) => m.t === "error" && m.reason.includes("update"));
  });

  it("delivers a message live to another member's socket and acknowledges the sender", async () => {
    const { maya, spaceId } = await makeSpace();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await join(maya, jordan, spaceId);

    const a = await openSocket(maya, spaceId);
    const b = await openSocket(jordan, spaceId);
    a.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: 0 });
    await a.waitFor((m) => m.t === "events");

    const send = command({ type: "message.send", payload: { messageId: newId(), body: "Flights booked!" } });
    a.send({ t: "cmd", cmd: send });
    const ack = await a.waitFor((m) => m.t === "ack");
    expect(ack).toMatchObject({ id: send.id });
    const delivered = await b.waitFor(
      (m) =>
        m.t === "events" &&
        m.events.some((e) => e.type === "message.posted" && e.payload.message.body === "Flights booked!"),
    );
    expect(delivered.t === "events" && delivered.upTo).toBe(ack.t === "ack" && ack.seq);
    a.ws.close();
    b.ws.close();
  });

  it("refuses to sync for one person while another is signed in", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const { id } = (await (await maya.post("/spaces", { name: "Life", purpose: "Family" })).json()) as {
      id: string;
    };
    await join(maya, jordan, id);
    const me = ((await (await maya.get("/me")).json()) as { id: string }).id;
    const cmd = command({ type: "message.send", payload: { messageId: newId(), body: "Maya's words" } });
    for (const res of [
      await jordan.post(`/spaces/${id}/commands?as=${me}`, { commands: [cmd] }),
      await jordan.post(`/spaces/${id}/ticket?as=${me}`),
      await jordan.get(`/spaces/${id}/events?after=0&as=${me}`),
      await jordan.post(`/me/ticket?as=${me}`),
    ])
      expect(res.status).toBe(401);
    expect(await (await maya.get(`/spaces/${id}/events?after=0`)).text()).not.toContain("Maya's words");
    expect((await maya.post(`/spaces/${id}/commands?as=${me}`, { commands: [cmd] })).status).toBe(200);
  });

  it("checks the named person on every route, and still serves requests that name nobody", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const { id } = (await (await maya.post("/spaces", { name: "Life", purpose: "Family" })).json()) as {
      id: string;
    };
    const me = ((await (await maya.get("/me")).json()) as { id: string }).id;
    const refused = [
      await jordan.get(`/spaces?as=${me}`),
      await jordan.post(`/spaces?as=${me}`, { name: "Mine now", purpose: "x" }),
      await jordan.post(`/spaces/${id}/invites?as=${me}`),
      await jordan.post(`/spaces/${id}/members/${me}/remove?as=${me}`),
      await jordan.post(`/me/blocks?as=${me}`, { userId: me }),
      await jordan.post(`/reports?as=${me}`, { spaceId: id, userId: me, reason: "spam" }),
      await jordan.post(`/people/${me}/compliments?as=${me}`, { tag: "friendly", on: true }),
      await jordan.post(`/spaces/${id}/listing?as=${me}`, { on: true }),
      // An app that has no ID yet still names nobody, and that is refused too.
      await maya.get("/spaces?as="),
      await maya.post(`/spaces/${id}/ticket?as=`),
    ];
    expect(refused.map((r) => r.status)).toEqual(refused.map(() => 401));
    expect(await refused[0]!.json()).toEqual({
      code: "other_person",
      error: "Someone else is signed in here now. Copy anything you typed, then reload or reopen Buildpair.",
      message:
        "Someone else is signed in here now. Copy anything you typed, then reload or reopen Buildpair.",
    });
    const spaces = (await (await maya.get("/spaces")).json()) as { spaces: { name: string }[] };
    expect(spaces.spaces.map((s) => s.name)).toEqual(["Life"]);
    // An app from before this names nobody and keeps working, as does the right name.
    expect((await maya.get("/spaces")).status).toBe(200);
    expect((await maya.get(`/spaces?as=${me}`)).status).toBe(200);
  });

  it("rejects a socket with a tampered ticket", async () => {
    const { maya, spaceId } = await makeSpace();
    const { ticket } = (await (await maya.post(`/spaces/${spaceId}/ticket`)).json()) as { ticket: string };
    const res = await SELF.fetch(`http://localhost:8787/spaces/${spaceId}/ws?ticket=${ticket}x`, {
      headers: { upgrade: "websocket" },
    });
    expect(res.status).toBe(401);
  });

  it("explains rejected commands over the socket", async () => {
    const { maya, spaceId } = await makeSpace();
    const a = await openSocket(maya, spaceId);
    const bad = command({ type: "item.complete", payload: { itemId: newId(), on: "2026-10-10" } });
    a.send({ t: "cmd", cmd: bad });
    expect(await a.waitFor((m) => m.t === "reject")).toMatchObject({
      id: bad.id,
      reason: "That item no longer exists.",
    });
    a.ws.close();
  });
});
