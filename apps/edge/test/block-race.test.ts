import { createExecutionContext, env } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { describe, expect, it } from "vitest";
import { app } from "../src/app";
import { signIn } from "./helpers";

/** A D1 database that runs `hook` right after any statement whose SQL contains `part` has finished. */
function afterRead(db: D1Database, part: string, hook: () => Promise<void>): D1Database {
  const wrap = (st: D1PreparedStatement, hit: boolean): D1PreparedStatement =>
    new Proxy(st, {
      get(target, key) {
        const v = Reflect.get(target, key, target) as unknown;
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          const out = (v as (...a: unknown[]) => unknown).apply(target, args);
          if (key === "bind") return wrap(out as D1PreparedStatement, hit);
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
      if (key === "prepare") return (sql: string) => wrap(target.prepare(sql), sql.includes(part));
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

/** Like afterRead, but the hook runs just before a matching statement starts. */
function beforeWrite(db: D1Database, part: string, hook: () => Promise<void>): D1Database {
  const wrap = (st: D1PreparedStatement, hit: boolean): D1PreparedStatement =>
    new Proxy(st, {
      get(target, key) {
        const v = Reflect.get(target, key, target) as unknown;
        if (typeof v !== "function") return v;
        return (...args: unknown[]) => {
          const call = () => (v as (...a: unknown[]) => unknown).apply(target, args);
          if (key === "bind") return wrap(call() as D1PreparedStatement, hit);
          if (hit && ["run", "all", "raw", "first"].includes(String(key))) return hook().then(call);
          return call();
        };
      },
    });
  return new Proxy(db, {
    get(target, key) {
      const v = Reflect.get(target, key, target) as unknown;
      if (key === "prepare") return (sql: string) => wrap(target.prepare(sql), sql.includes(part));
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

describe("a block landing between the check and the request", () => {
  it("still removes the request, whichever comes first", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const pest = await signIn(`pest-${newId()}@example.com`);
    const pestId = ((await (await pest.get("/me")).json()) as { id: string }).id;
    const mayaId = ((await (await maya.get("/me")).json()) as { id: string }).id;
    const { id: spaceId } = (await (
      await maya.post("/spaces", { name: "Life", purpose: "Family" })
    ).json()) as {
      id: string;
    };
    const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
    let fired = false;
    // Right after the accept route has read "is this person blocked?" (no), the block lands, with its sweep.
    const hooked = {
      ...env,
      DB: afterRead(env.DB, 'from "blocks"', async () => {
        if (fired) return;
        fired = true;
        await env.DB.prepare("INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)")
          .bind(mayaId, pestId, Date.now())
          .run();
        await env.DB.prepare("DELETE FROM join_requests WHERE user_id = ?").bind(pestId).run();
      }),
    } as typeof env;
    const res = await app.fetch(
      new Request(`http://localhost:8787/invites/${token}/accept`, {
        method: "POST",
        headers: { cookie: pest.cookie, origin: "http://localhost:8081", "content-type": "application/json" },
        body: "{}",
      }),
      hooked,
      createExecutionContext(),
    );
    expect(fired).toBe(true);
    expect(await res.json()).toMatchObject({ status: "requested" });
    const waiting = (
      (await (await maya.get(`/spaces/${spaceId}/requests`)).json()) as { requests: unknown[] }
    ).requests;
    expect(waiting).toEqual([]);
  });
});

describe("an owner's removal landing in the middle of an approval", () => {
  it("still wins, so the person can't read the space", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const pest = await signIn(`pest-${newId()}@example.com`);
    const pestId = ((await (await pest.get("/me")).json()) as { id: string }).id;
    const { id: spaceId } = (await (
      await maya.post("/spaces", { name: "Life", purpose: "Family" })
    ).json()) as {
      id: string;
    };
    const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
    await pest.post(`/invites/${token}/accept`);
    let removed = 0;
    // The request is already taken, and the supporter row is not written yet: the owner removes them now.
    const hooked = {
      ...env,
      DB: beforeWrite(env.DB, 'insert into "memberships"', async () => {
        if (removed) return;
        removed = (await maya.post(`/spaces/${spaceId}/members/${pestId}/remove`)).status;
      }),
    } as typeof env;
    await app.fetch(
      new Request(`http://localhost:8787/spaces/${spaceId}/requests/${pestId}/approve`, {
        method: "POST",
        headers: { cookie: maya.cookie, origin: "http://localhost:8081", "content-type": "application/json" },
        body: "{}",
      }),
      hooked,
      createExecutionContext(),
    );
    expect(removed).toBe(200);
    expect((await pest.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(404);
  });

  it.each([
    ["is over a week old", "UPDATE join_requests SET created_at = 0 WHERE user_id = ?", 200],
    [
      "is from an account being deleted",
      "INSERT INTO account_erasures (user_id, started_at) VALUES (?, unixepoch() * 1000)",
      409,
    ],
  ])("leaves no tie behind when the request %s", async (_, sql, status) => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const pest = await signIn(`pest-${newId()}@example.com`);
    const idOf = async (who: typeof maya) => ((await (await who.get("/me")).json()) as { id: string }).id;
    const [jordanId, pestId] = [await idOf(jordan), await idOf(pest)];
    const { id: spaceId } = (await (
      await maya.post("/spaces", { name: "Life", purpose: "Family" })
    ).json()) as { id: string };
    const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
    await jordan.post(`/invites/${token}/accept`);
    await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
    await pest.post(`/invites/${token}/accept`);
    await env.DB.prepare(sql).bind(pestId).run();
    expect((await maya.post(`/spaces/${spaceId}/requests/${pestId}/approve`)).status).toBe(status);
    // They were never let in, so a supporter there can't block them or learn that they asked.
    expect((await jordan.post("/me/blocks", { userId: pestId })).status).toBe(404);
  });

  it("leaves no tie behind for someone whose request was declined", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const pest = await signIn(`pest-${newId()}@example.com`);
    const pestId = ((await (await pest.get("/me")).json()) as { id: string }).id;
    const { id: spaceId } = (await (
      await maya.post("/spaces", { name: "Life", purpose: "Family" })
    ).json()) as {
      id: string;
    };
    const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
    await pest.post(`/invites/${token}/accept`);
    expect((await maya.post(`/spaces/${spaceId}/requests/${pestId}/decline`)).status).toBe(200);
    const rows = await env.DB.prepare("SELECT user_id FROM past_memberships WHERE space_id = ?")
      .bind(spaceId)
      .all();
    expect(rows.results).toEqual([]);
  });
});
