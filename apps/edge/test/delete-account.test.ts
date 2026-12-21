import { env, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { PROTOCOL_VERSION, type SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { accountGoing, eraseCodes } from "../src/account";
import { type Client, command, join, openSocket, PASSWORD, signIn } from "./helpers";

type Batch = { after: number; upTo: number; events: SpaceEvent[] };

async function spaceOf(owner: Client, name: string) {
  const { id } = (await (await owner.post("/spaces", { name, purpose: "Testing" })).json()) as { id: string };
  return id;
}

const run = (who: Client, spaceId: string, ...cmds: ReturnType<typeof command>[]) =>
  who.post(`/spaces/${spaceId}/commands`, { commands: cmds });

describe("deleting your account", () => {
  it("needs your password", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    for (const body of [{}, { password: "" }, { password: PASSWORD, token: "x" }]) {
      const res = await maya.post("/api/auth/delete-user", body);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: "PASSWORD_REQUIRED" });
    }
    const wrong = await maya.post("/api/auth/delete-user", { password: "not my password" });
    expect(wrong.status).toBe(400);
    expect((await maya.get("/me")).status).toBe(200);
  });

  it("removes the account, the spaces it owns, and everything it made in other spaces", async () => {
    const mayaEmail = `maya-${newId()}@example.com`;
    const maya = await signIn(mayaEmail);
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const mine = await spaceOf(maya, "Maya's");
    const theirs = await spaceOf(jordan, "Jordan's");
    await join(maya, jordan, mine);
    await join(jordan, maya, theirs);

    // Maya leaves a trail in Jordan's space: an item, a message, a reaction, and an invite link.
    const mayaNote = newId();
    const jordanNote = newId();
    await run(
      maya,
      theirs,
      command({ type: "item.create", payload: { itemId: newId(), kind: "todo", title: "Maya secret plan" } }),
      command({ type: "message.send", payload: { messageId: mayaNote, body: "Maya private words" } }),
    );
    await run(
      jordan,
      theirs,
      command({ type: "message.send", payload: { messageId: jordanNote, body: "Jordan stays" } }),
      command({ type: "reaction.toggle", payload: { messageId: mayaNote, emoji: "🎉" } }),
    );
    await run(
      maya,
      theirs,
      command({ type: "reaction.toggle", payload: { messageId: jordanNote, emoji: "👍" } }),
    );
    const { token } = (await (await maya.post(`/spaces/${theirs}/invites`)).json()) as { token: string };

    const inTheirs = await openSocket(jordan, theirs);
    inTheirs.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: 0 });
    await inTheirs.waitFor((m) => m.t === "events");
    const mayasOtherDevice = await openSocket(maya, theirs);
    const mayaCut = new Promise<number>((r) =>
      mayasOtherDevice.ws.addEventListener("close", (e) => r(e.code)),
    );
    const inMine = await openSocket(jordan, mine);
    const closed = new Promise<number>((r) => inMine.ws.addEventListener("close", (e) => r(e.code)));

    const { id: mayaId } = (await (await maya.get("/me")).json()) as { id: string };
    const res = await maya.post("/api/auth/delete-user", { password: PASSWORD });
    expect(res.status).toBe(200);

    // Her other device's connection is closed, so it hears nothing more.
    expect(await mayaCut).toBe(4003);

    // Maya is signed out and can't sign back in.
    expect((await maya.get("/me")).status).toBe(401);
    const again = await SELF.fetch("http://localhost:8787/api/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:8081" },
      body: JSON.stringify({ email: mayaEmail, password: PASSWORD }),
    });
    expect(again.ok).toBe(false);

    // Her space is gone for Jordan too, and his open connection to it is closed.
    expect(await closed).toBe(4004);
    const { spaces } = (await (await jordan.get("/spaces")).json()) as { spaces: { id: string }[] };
    expect(spaces.map((s) => s.id)).toEqual([theirs]);
    expect((await jordan.post(`/spaces/${mine}/ticket`)).status).toBe(404);
    expect((await jordan.get(`/spaces/${mine}/events?after=0`)).status).toBe(404);

    // Jordan's open device hears she left.
    const left = await inTheirs.waitFor(
      (m) => m.t === "events" && m.events.some((e) => e.type === "member.erased"),
    );
    expect(left).toBeTruthy();

    // A new device sees nothing of hers in Jordan's space, only Jordan's own things.
    const batch = (await (await jordan.get(`/spaces/${theirs}/events?after=0`)).json()) as Batch;
    const text = JSON.stringify(batch);
    expect(text).not.toContain("Maya secret plan");
    expect(text).not.toContain("Maya private words");
    expect(text).toContain("Jordan stays");
    const fromMaya = batch.events.filter((e) => e.actorId !== batch.events[0]!.actorId);
    expect(fromMaya.map((e) => e.type)).toEqual(["member.erased"]);

    // Running the erase again (a retried delete) changes nothing.
    await env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(theirs)).eraseMember(mayaId);
    const replay = (await (await jordan.get(`/spaces/${theirs}/events?after=0`)).json()) as Batch;
    expect(replay.events.filter((e) => e.type === "member.erased")).toHaveLength(1);

    // Her invite link no longer works.
    const sam = await signIn(`sam-${newId()}@example.com`);
    expect((await sam.post(`/invites/${token}/accept`)).status).toBe(410);

    // Jordan's space still works.
    const ok = (await (
      await run(
        jordan,
        theirs,
        command({ type: "message.send", payload: { messageId: newId(), body: "still here" } }),
      )
    ).json()) as { results: { ok: boolean }[] };
    expect(ok.results[0]?.ok).toBe(true);
  });

  it("takes their reactions out of copies made when someone shared an item again", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const theirs = await spaceOf(jordan, "Jordan's");
    await join(jordan, maya, theirs);
    const itemId = newId();
    await run(
      jordan,
      theirs,
      command({ type: "item.create", payload: { itemId, kind: "todo", title: "Ship it" } }),
      command({ type: "item.complete", payload: { itemId, on: "2026-10-16" } }),
    );
    const before = (await (await jordan.get(`/spaces/${theirs}/events?after=0`)).json()) as Batch;
    const line = before.events.find((e) => e.type === "message.posted");
    if (line?.type !== "message.posted") throw new Error("no completion line");
    await run(
      maya,
      theirs,
      command({ type: "reaction.toggle", payload: { messageId: line.payload.message.id, emoji: "🎉" } }),
    );
    await run(
      jordan,
      theirs,
      command({ type: "item.visibility", payload: { itemId, visibility: "owner" } }),
      command({ type: "item.visibility", payload: { itemId, visibility: "space" } }),
    );
    const { id: mayaId } = (await (await maya.get("/me")).json()) as { id: string };
    const shared = await (await jordan.get(`/spaces/${theirs}/events?after=0`)).text();
    expect(shared).toContain(mayaId);

    expect((await maya.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    const batch = (await (await jordan.get(`/spaces/${theirs}/events?after=0`)).json()) as Batch;
    const withoutErased = batch.events.filter((e) => e.type !== "member.erased");
    expect(JSON.stringify(withoutErased)).not.toContain(mayaId);
    expect(JSON.stringify(batch)).toContain("Ship it");
  });
});

describe("deleting your account: leftovers", () => {
  const codeRow = (identifier: string) =>
    env.DB.prepare(
      "INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at) VALUES (?, ?, 'x', ?, ?, ?)",
    ).bind(newId(), identifier, Date.now() + 600_000, Date.now(), Date.now());
  const codesWith = async (like: string) =>
    (
      await env.DB.prepare("SELECT identifier FROM verification WHERE identifier LIKE ? ESCAPE '\\'")
        .bind(like)
        .all<{ identifier: string }>()
    ).results.map((r) => r.identifier);

  it("deletes the waiting email codes for the address, and only that address's", async () => {
    const tag = newId().toLowerCase();
    const email = `maya-${tag}@example.com`;
    const maya = await signIn(email);
    const { id: mayaId } = (await (await maya.get("/me")).json()) as { id: string };
    const mine = ["sign-in", "email-verification", "forget-password"].flatMap((t) => [
      `${t}-otp-${email}`,
      `${t}-otp-${email.toUpperCase()}`,
    ]);
    mine.push(`change-email-otp-${mayaId}:new-${tag}@example.com`);
    const others = [
      `sign-in-otp-x${email}`,
      `sign-in-otp-${email}.au`,
      `forget-password-otp-maya-${tag}@example.co`,
      `forget-password-otp-%${tag}@example.com`,
      `forget-password-otp-_aya-${tag}@example.com`,
      `forget-password-otp-%`,
      `email-verification-otp-${email.replace("@", "+tag@")}`,
      `change-email-otp-${mayaId}x:new@example.com`,
      `change-email-otp-x${mayaId}:new@example.com`,
      `reset-password:${tag}`,
    ];
    await env.DB.batch([...mine, ...others].map(codeRow));
    expect((await maya.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    const left = (await codesWith(`%${tag}%`)).concat(await codesWith("%-otp-%"));
    for (const id of mine) expect(left).not.toContain(id);
    for (const id of others) expect(left).toContain(id);
  });

  it("refuses to make a space while the account is going away, and leaves nothing", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const { id: mayaId } = (await (await maya.get("/me")).json()) as { id: string };
    await env.DB.prepare("INSERT INTO account_erasures (user_id, started_at) VALUES (?, ?)")
      .bind(mayaId, Date.now())
      .run();
    const made = await maya.post("/spaces", { name: "Late", purpose: "Too late" });
    expect(made.status).toBeGreaterThanOrEqual(400);
    const rows = await env.DB.prepare("SELECT id FROM spaces WHERE owner_id = ?").bind(mayaId).all();
    expect(rows.results).toHaveLength(0);
  });

  it("reads the mark before the account, so a delete finishing between the reads still counts as going", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const { id: mayaId } = (await (await maya.get("/me")).json()) as { id: string };
    await env.DB.prepare("INSERT INTO account_erasures (user_id, started_at) VALUES (?, ?)")
      .bind(mayaId, Date.now())
      .run();
    // The deletion finishes (account row and its mark go) right after the account is read.
    let fired = false;
    const hooked = {
      ...env,
      DB: afterRead(env.DB, 'from "user"', async () => {
        if (fired) return;
        fired = true;
        await env.DB.prepare("DELETE FROM user WHERE id = ?").bind(mayaId).run();
      }),
    } as typeof env;
    expect(await accountGoing(hooked, mayaId)).toBe(true);
  });

  it("deletes email codes asked for after the account row is gone", async () => {
    const tag = newId().toLowerCase();
    const email = `maya-${tag}@example.com`;
    await env.DB.batch(
      [`forget-password-otp-${email}`, `forget-password-otp-x${email}`].map((i) =>
        env.DB.prepare(
          "INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at) VALUES (?, ?, 'x', 1, 1, 1)",
        ).bind(newId(), i),
      ),
    );
    await eraseCodes(env, newId(), email);
    const left = (
      await env.DB.prepare("SELECT identifier FROM verification WHERE identifier LIKE ?")
        .bind(`%${tag}%`)
        .all<{ identifier: string }>()
    ).results.map((r) => r.identifier);
    expect(left).toEqual([`forget-password-otp-x${email}`]);
  });

  it("does not name the address when deleting the codes fails", async () => {
    const broken = {
      ...env,
      DB: afterRead(env.DB, "verification", async () => {
        throw new Error("Failed query: params: maya@example.com");
      }),
    } as typeof env;
    const failure = await eraseCodes(broken, newId(), "maya@example.com").catch((e: Error) => e);
    expect(failure).toBeInstanceOf(Error);
    const { message, cause } = failure as Error;
    expect(`${message} ${String(cause)}`).not.toContain("maya");
  });

  it("sends the online list only to current members, and never lists a former member", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const spaceId = await spaceOf(maya, "Presence");
    await join(maya, jordan, spaceId);
    const jordanId = await meId(jordan);
    const owner = await openSocket(maya, spaceId);
    const gone = await openSocket(jordan, spaceId);
    try {
      const stub = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));
      await stub.removeMember(jordanId, await meId(maya));
      const before = gone.received.length;
      const ownerBefore = owner.received.length;
      // Another connection opening makes the room announce who is online.
      const third = await openSocket(maya, spaceId);
      try {
        await owner.waitFor((m) => m.t === "presence" && m.online.length === 1);
        expect(
          owner.received.slice(ownerBefore).some((m) => m.t === "presence" && m.online.includes(jordanId)),
        ).toBe(false);
        expect(gone.received.slice(before).some((m) => m.t === "presence")).toBe(false);
      } finally {
        third.ws.close();
      }
    } finally {
      for (const s of [owner, gone]) s.ws.close();
    }
  });

  it("leaves nothing behind when an approval races the person's delete", async () => {
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    for (let i = 0; i < 6; i++) {
      const maya = await signIn(`maya-${newId()}@example.com`);
      const spaceId = await spaceOf(jordan, `Race ${i}`);
      const { token } = (await (await jordan.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
      await maya.post(`/invites/${token}/accept`);
      const { id: mayaId } = (await (await maya.get("/me")).json()) as { id: string };
      await Promise.all([
        jordan.post(`/spaces/${spaceId}/requests/${mayaId}/approve`),
        maya.post("/api/auth/delete-user", { password: PASSWORD }),
      ]);
      await maya.post("/api/auth/delete-user", { password: PASSWORD });
      const stub = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));
      expect(await stub.isMember(mayaId)).toBe(false);
      for (const t of ["memberships", "join_requests"])
        expect(
          (await env.DB.prepare(`SELECT 1 FROM ${t} WHERE user_id = ?`).bind(mayaId).all()).results,
        ).toHaveLength(0);
    }
  });

  it("sends typing notices only to members, even right after someone is removed", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const sam = await signIn(`sam-${newId()}@example.com`);
    const spaceId = await spaceOf(maya, "Typing");
    await join(maya, jordan, spaceId);
    await join(maya, sam, spaceId);
    const { id: jordanId } = (await (await jordan.get("/me")).json()) as { id: string };
    const { id: samId } = (await (await sam.get("/me")).json()) as { id: string };
    const owner = await openSocket(maya, spaceId);
    const gone = await openSocket(jordan, spaceId);
    const other = await openSocket(sam, spaceId);
    try {
      const stub = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));
      // Removed with the connection still open on the server's side: nothing goes to or from it.
      await stub.removeMember(jordanId, await meId(maya));
      gone.send({ t: "typing" });
      other.send({ t: "typing" });
      await owner.waitFor((m) => m.t === "typing" && m.userId === samId);
      expect(owner.received.some((m) => m.t === "typing" && m.userId === jordanId)).toBe(false);
      expect(gone.received.some((m) => m.t === "typing")).toBe(false);
    } finally {
      for (const s of [owner, gone, other]) s.ws.close();
    }
  });
});

async function meId(c: Client) {
  return ((await (await c.get("/me")).json()) as { id: string }).id;
}

/** A D1 database that runs `hook` right after any statement whose SQL contains `part` has finished. */
function afterRead(db: D1Database, part: string, hook: () => Promise<void>): D1Database {
  const wrapStatement = (st: D1PreparedStatement, hit: boolean): D1PreparedStatement =>
    new Proxy(st, {
      get(target, key) {
        const v = Reflect.get(target, key, target) as unknown;
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          const out = (v as (...a: unknown[]) => unknown).apply(target, args);
          if (key === "bind") return wrapStatement(out as D1PreparedStatement, hit);
          if (hit && out instanceof Promise)
            return out.then(async (r) => {
              await hook();
              return r;
            });
          return out;
        };
      },
    });
  return new Proxy(db, {
    get(target, key) {
      const v = Reflect.get(target, key, target) as unknown;
      if (key === "prepare") return (sql: string) => wrapStatement(target.prepare(sql), sql.includes(part));
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}
