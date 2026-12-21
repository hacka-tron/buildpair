import { env, runInDurableObject, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import type { InboxClientMessage, InboxMessage } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { USER_HEADER } from "../src/space-room";
import { MAX_SEEN_POSITIONS, type UserHub } from "../src/user-hub";
import { type Client, PASSWORD, signIn } from "./helpers";

/** One device's inbox socket. */
async function openInbox(client: Client) {
  const { ticket } = (await (await client.post("/me/ticket")).json()) as { ticket: string };
  const res = await SELF.fetch(`http://localhost:8787/me/ws?ticket=${ticket}`, {
    headers: { upgrade: "websocket" },
  });
  const ws = res.webSocket;
  if (!ws) throw new Error(`no websocket: ${res.status}`);
  ws.accept();
  const received: InboxMessage[] = [];
  ws.addEventListener("message", (e) => received.push(JSON.parse(e.data as string)));
  const waitFor = async (pred: (m: InboxMessage) => boolean) => {
    const deadline = Date.now() + 2000;
    for (;;) {
      const hit = received.find(pred);
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`timed out; got ${JSON.stringify(received)}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const send = (msg: InboxClientMessage | string) =>
    ws.send(typeof msg === "string" ? msg : JSON.stringify(msg));
  /** Say hello and get everything seen back. */
  const hello = async (spaces: Record<string, number> = {}, requests?: number) => {
    received.length = 0;
    send({ t: "seen", spaces, ...(requests === undefined ? {} : { requests }), all: true });
    const m = await waitFor((x) => x.t === "seen" && x.all === true);
    return m.t === "seen" ? { spaces: m.spaces, requests: m.requests } : { spaces: {}, requests: undefined };
  };
  return { ws, received, waitFor, send, hello };
}

describe("what a person has seen in Activity, across devices", () => {
  it("tells the other devices, and only moves forward", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const phone = await openInbox(maya);
    const laptop = await openInbox(maya);
    expect(await phone.hello()).toEqual({ spaces: {}, requests: undefined });
    await laptop.hello();

    phone.send({ t: "seen", spaces: { "space-a": 5 }, requests: 1000 });
    const heard = await laptop.waitFor((m) => m.t === "seen" && !m.all);
    expect(heard).toEqual({ t: "seen", spaces: { "space-a": 5 }, requests: 1000 });

    // Going back doesn't count, and isn't passed on.
    laptop.received.length = 0;
    phone.send({ t: "seen", spaces: { "space-a": 3 }, requests: 900 });
    expect(await laptop.hello({ "space-b": 2 })).toEqual({
      spaces: { "space-a": 5, "space-b": 2 },
      requests: 1000,
    });
    expect(laptop.received.filter((m) => m.t === "seen" && !m.all)).toEqual([]);
    // Equal is not forward either.
    phone.send({ t: "seen", spaces: { "space-a": 5 }, requests: 1000 });
    expect((await laptop.hello()).requests).toBe(1000);
    phone.ws.close();
    laptop.ws.close();
  });

  it("is not mixed up with read positions", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const inbox = await openInbox(maya);
    await inbox.hello({ "space-a": 9 });
    inbox.send({ t: "read", reads: { "space-a": 4 }, all: true });
    expect(await inbox.waitFor((m) => m.t === "reads" && m.all === true)).toEqual({
      t: "reads",
      reads: { "space-a": 4 },
      all: true,
    });
    inbox.ws.close();
  });

  it("keeps each person's to themselves", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const sam = await signIn(`sam-${newId()}@example.com`);
    const mine = await openInbox(maya);
    const theirs = await openInbox(sam);
    await theirs.hello();
    await mine.hello({ "space-a": 9 }, 77);
    expect(await theirs.hello()).toEqual({ spaces: {}, requests: undefined });
    expect(theirs.received.some((m) => m.t === "seen" && "space-a" in m.spaces)).toBe(false);
    mine.ws.close();
    theirs.ws.close();
  });

  it("ignores messages it can't read", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const inbox = await openInbox(maya);
    inbox.send(JSON.stringify({ t: "seen", spaces: { "space-a": -1 } }));
    inbox.send(JSON.stringify({ t: "seen", spaces: { ["x".repeat(65)]: 1 } }));
    inbox.send(JSON.stringify({ t: "seen", spaces: {}, requests: -5 }));
    inbox.send(JSON.stringify({ t: "seen", spaces: {}, requests: 1.5 }));
    const tooMany = Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`s${i}`, 1]));
    inbox.send(JSON.stringify({ t: "seen", spaces: tooMany }));
    expect(await inbox.hello()).toEqual({ spaces: {}, requests: undefined });
    inbox.ws.close();
  });

  it("keeps at most MAX_SEEN_POSITIONS spaces, while those it has still move and requests always do", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const { id } = (await (await maya.get("/me")).json()) as { id: string };
    const inbox = await openInbox(maya);
    await inbox.hello({ first: 1 });
    const hub = env.USER_HUB.get(env.USER_HUB.idFromName(id));
    await runInDurableObject(hub, async (_h, s) => {
      for (let i = 0; i < MAX_SEEN_POSITIONS - 1; i++)
        s.storage.sql.exec("INSERT OR IGNORE INTO seen (k, n) VALUES (?, 1)", `s:filler${i}`);
    });
    inbox.send({ t: "seen", spaces: { "one-too-many": 3, first: 8 }, requests: 50 });
    const all = await inbox.hello();
    expect(all.spaces["one-too-many"]).toBeUndefined();
    expect(all.spaces.first).toBe(8);
    expect(all.requests).toBe(50);
    expect(Object.keys(all.spaces)).toHaveLength(MAX_SEEN_POSITIONS);
    inbox.ws.close();
  });

  it("is forgotten when the account is deleted, and nothing more is saved", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const { id } = (await (await maya.get("/me")).json()) as { id: string };
    const inbox = await openInbox(maya);
    await inbox.hello({ "space-a": 4 }, 99);
    expect((await maya.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    const hub = env.USER_HUB.get(env.USER_HUB.idFromName(id));
    const rows = await runInDurableObject(
      hub,
      async (_hub, state) => state.storage.sql.exec("SELECT * FROM seen").toArray().length,
    );
    expect(rows).toBe(0);
    await runInDurableObject(hub, async (h: UserHub) => {
      const res = await h.fetch(
        new Request("http://x/me/ws", { headers: { upgrade: "websocket", [USER_HEADER]: id } }),
      );
      expect(res.status).toBe(410);
    });
  });

  it("appears in a hub that already holds read positions and nothing else", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const { id } = (await (await maya.get("/me")).json()) as { id: string };
    const hub = env.USER_HUB.get(env.USER_HUB.idFromName(id));
    await runInDurableObject(hub, (_h, s) => {
      s.storage.sql.exec("CREATE TABLE reads (space_id TEXT PRIMARY KEY, seq INTEGER NOT NULL)");
      s.storage.sql.exec("CREATE TABLE erased (id INTEGER PRIMARY KEY CHECK (id = 1))");
      s.storage.sql.exec("INSERT INTO reads VALUES ('space-a', 7)");
    });
    const inbox = await openInbox(maya);
    expect(await inbox.hello()).toEqual({ spaces: {}, requests: undefined });
    inbox.send({ t: "read", reads: {}, all: true });
    expect(await inbox.waitFor((m) => m.t === "reads")).toMatchObject({ reads: { "space-a": 7 } });
    inbox.ws.close();
  });
});
