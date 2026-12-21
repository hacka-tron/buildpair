import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { describe, expect, it } from "vitest";
import type { SpaceRoom } from "../src/space-room";
import { type Client, command, PASSWORD, signIn } from "./helpers";

async function spaceOf(owner: Client, name: string) {
  const res = await owner.post("/spaces", { name, purpose: "Testing" });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function setup() {
  const maya = await signIn(`maya-${newId()}@example.com`);
  const { id: mayaId } = (await (await maya.get("/me")).json()) as { id: string };
  const home = await spaceOf(maya, "Home");
  const stub = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(home));
  return { maya, mayaId, home, stub };
}

async function list(maya: Client) {
  return ((await (await maya.get("/spaces")).json()) as { spaces: unknown[] }).spaces;
}

function pending(storage: DurableObjectStorage): { seq: number; tries: number; retryAt: number } | undefined {
  const row = storage.sql
    .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'pending_index'")
    .toArray()[0];
  return row ? JSON.parse(row.value) : undefined;
}

// Fail real D1 writes for just this space, leaving reads and other spaces alone.
async function failWrites(id: string) {
  await env.DB.prepare(
    `CREATE TRIGGER fail_${id} BEFORE UPDATE ON spaces WHEN OLD.id = '${id}' BEGIN SELECT RAISE(ABORT, 'try again'); END`,
  ).run();
  return () => env.DB.prepare(`DROP TRIGGER fail_${id}`).run();
}

async function makeIndexDue(stub: DurableObjectStub<SpaceRoom>) {
  await runInDurableObject(stub, (_room, state) => {
    state.storage.sql.exec(
      "UPDATE meta SET value = json_set(value, '$.retryAt', ?) WHERE key = 'pending_index'",
      Date.now(),
    );
  });
}

describe("keeping the spaces list in step", () => {
  it.each([
    { version: 5, hasAlarm: true },
    { version: 5, hasAlarm: false },
    { version: 6, hasAlarm: false },
  ])(
    "restores a waiting move on wake from schema $version (alarm set: $hasAlarm)",
    async ({ version, hasAlarm }) => {
      const { mayaId, stub } = await setup();
      const retryAt = Date.now() + 60_000;
      await runInDurableObject(stub, async (_room, state) => {
        const sql = state.storage.sql;
        sql.exec(
          "INSERT INTO outbox (move_id, item_id, to_space, actor_id, items, tries, retry_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
          newId(),
          newId(),
          newId(),
          mayaId,
          "[]",
          3,
          retryAt,
        );
        if (version === 5) {
          sql.exec("ALTER TABLE outbox DROP COLUMN retry_at");
          sql.exec("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
        }
        if (hasAlarm) await state.storage.setAlarm(retryAt);
      });
      await evictDurableObject(stub);
      const before = Date.now();
      await runInDurableObject(stub, async (_room, state) => {
        const sql = state.storage.sql;
        expect(sql.exec("SELECT value FROM meta WHERE key = 'schema_version'").one()).toEqual({ value: "9" });
        const move = sql
          .exec<{ tries: number; retry_at: number }>("SELECT tries, retry_at FROM outbox")
          .one();
        expect(move.tries).toBe(3);
        if (hasAlarm || version === 6) expect(move.retry_at).toBe(retryAt);
        else {
          expect(move.retry_at).toBeGreaterThanOrEqual(before);
          expect(move.retry_at).toBeLessThanOrEqual(Date.now());
        }
        const alarm = await state.storage.getAlarm();
        if (hasAlarm || version === 6) expect(alarm).toBe(retryAt);
        else {
          // An alarm that is already due is set to the moment it was asked for, maybe a little later.
          expect(alarm).toBeGreaterThanOrEqual(move.retry_at);
          expect(alarm).toBeLessThanOrEqual(Date.now());
        }
      });
    },
  );

  it("stores the pending edit and retries the failed D1 write by alarm", async () => {
    const { maya, home, stub } = await setup();
    const recover = await failWrites(home);
    try {
      const res = await maya.post(`/spaces/${home}/commands`, {
        commands: [
          command({ type: "space.edit", payload: { name: "Life", purpose: "Family", color: "amber" } }),
        ],
      });
      expect(await res.json()).toMatchObject({ results: [{ ok: true }] });
      expect(await list(maya)).toEqual([expect.objectContaining({ name: "Home", color: null })]);
      await runInDurableObject(stub, async (_room, state) => {
        expect(pending(state.storage)?.tries).toBe(1);
        expect(await state.storage.getAlarm()).toBe(pending(state.storage)?.retryAt);
      });
      await makeIndexDue(stub);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      await runInDurableObject(stub, async (_room, state) => {
        expect(pending(state.storage)?.tries).toBe(2);
        expect(pending(state.storage)!.retryAt - Date.now()).toBeGreaterThan(55_000);
        expect(await state.storage.getAlarm()).toBe(pending(state.storage)?.retryAt);
      });
    } finally {
      await recover();
    }
    await makeIndexDue(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await list(maya)).toEqual([
      expect.objectContaining({ name: "Life", purpose: "Family", color: "amber" }),
    ]);
    await runInDurableObject(stub, async (_room, state) => {
      expect(pending(state.storage)).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("keeps the newer edit pending when an older write fails during it", async () => {
    const { maya, mayaId, stub } = await setup();
    await runInDurableObject(stub, async (room, state) => {
      let started: () => void = () => undefined;
      const writing = new Promise<void>((resolve) => {
        started = resolve;
      });
      let finish: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let attempts = 0;
      const db = {
        prepare: () => ({
          bind: () => ({
            run: async () => {
              if (++attempts === 1) {
                started();
                await gate;
              }
              throw new Error("D1 unavailable");
            },
          }),
        }),
      };
      Object.defineProperty(room, "env", { value: { ...env, DB: db }, configurable: true });
      const earlier = room.runCommand(
        command({ type: "space.edit", payload: { name: "Life", color: "teal" } }),
        mayaId,
      );
      await writing;
      const oldSeq = pending(state.storage)!.seq;
      const later = room.runCommand(
        command({ type: "space.edit", payload: { purpose: "Family", color: null } }),
        mayaId,
      );
      const newSeq = pending(state.storage)!.seq;
      expect(newSeq).toBeGreaterThan(oldSeq);
      finish();
      expect(await earlier).toMatchObject({ ok: true });
      expect(await later).toMatchObject({ ok: true });
      expect(pending(state.storage)).toMatchObject({ seq: newSeq, tries: 1 });
      expect(attempts).toBe(2);
      Object.defineProperty(room, "env", { value: env });
    });
    await makeIndexDue(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await list(maya)).toEqual([
      expect.objectContaining({ name: "Life", purpose: "Family", color: null }),
    ]);
  });

  it("runs moves and list updates on their own deadlines with one alarm", async () => {
    const { maya, mayaId, home, stub } = await setup();
    const work = await spaceOf(maya, "Work");
    const itemId = newId();
    const recover = await failWrites(home);
    try {
      await runInDurableObject(stub, async (room, state) => {
        let attempts = 0;
        const unreachable = {
          idFromName: () => ({}),
          get: () => ({
            receiveItems: () => {
              attempts++;
              return Promise.reject(new Error("unreachable"));
            },
          }),
        };
        Object.defineProperty(room, "env", {
          value: { ...env, SPACE_ROOM: unreachable },
          configurable: true,
        });
        const sql = state.storage.sql;
        const move = () =>
          sql.exec<{ tries: number; retry_at: number }>("SELECT tries, retry_at FROM outbox").toArray()[0]!;
        await room.runCommand(
          command({ type: "item.create", payload: { itemId, kind: "todo", title: "Move me" } }),
          mayaId,
        );
        expect(await room.moveOut(newId(), itemId, work, mayaId)).toEqual({ ok: true, delivered: false });
        // Make the move clearly first, without waiting for time to pass.
        sql.exec("UPDATE outbox SET retry_at = ?", Date.now() + 10_000);
        const moveAt = move().retry_at;
        await room.runCommand(command({ type: "space.edit", payload: { name: "Life" } }), mayaId);
        const firstIndex = pending(state.storage)!;
        expect(await state.storage.getAlarm()).toBe(moveAt);
        sql.exec("UPDATE outbox SET retry_at = ?", Date.now());
        await room.alarm();
        expect(move().tries).toBe(1);
        expect(pending(state.storage)).toEqual(firstIndex);
        expect(await state.storage.getAlarm()).toBe(firstIndex.retryAt);
        const nextMove = move();
        sql.exec(
          "UPDATE meta SET value = json_set(value, '$.retryAt', ?) WHERE key = 'pending_index'",
          Date.now(),
        );
        await room.alarm();
        expect(move()).toEqual(nextMove);
        expect(attempts).toBe(2);
        expect(pending(state.storage)?.tries).toBe(2);
        // Both are now due. Restore delivery and let the same alarm handle them both.
        Object.defineProperty(room, "env", { value: env });
        await recover();
        sql.exec("UPDATE outbox SET retry_at = ?", Date.now());
        sql.exec(
          "UPDATE meta SET value = json_set(value, '$.retryAt', ?) WHERE key = 'pending_index'",
          Date.now(),
        );
        await room.alarm();
        expect(sql.exec("SELECT 1 FROM outbox").toArray()).toEqual([]);
        expect(pending(state.storage)).toBeUndefined();
        expect(await state.storage.getAlarm()).toBeNull();
      });
    } finally {
      await env.DB.prepare(`DROP TRIGGER IF EXISTS fail_${home}`).run();
    }
    expect(await list(maya)).toContainEqual(expect.objectContaining({ name: "Life" }));
    expect(await (await maya.get(`/spaces/${work}/events?after=0`)).text()).toContain("Move me");
  });

  it("doesn't recreate a space whose list row is gone", async () => {
    const { mayaId, home, stub } = await setup();
    const recover = await failWrites(home);
    try {
      await stub.runCommand(command({ type: "space.edit", payload: { name: "Life" } }), mayaId);
      await env.DB.prepare("DELETE FROM spaces WHERE id = ?").bind(home).run();
    } finally {
      await recover();
    }
    await makeIndexDue(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await env.DB.prepare("SELECT id FROM spaces WHERE id = ?").bind(home).first()).toBeNull();
    await runInDurableObject(stub, async (_room, state) => {
      expect(pending(state.storage)).toBeUndefined();
      expect(await state.storage.getAlarm()).toBeNull();
    });
  });

  it("doesn't recreate a space deleted while its D1 write is in flight", async () => {
    const { maya, mayaId, home, stub } = await setup();
    await runInDurableObject(stub, async (room, state) => {
      let started: () => void = () => undefined;
      const writing = new Promise<void>((resolve) => {
        started = resolve;
      });
      let finish: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let changes: number | undefined;
      const db = {
        prepare: (query: string) => ({
          bind: (...values: unknown[]) => ({
            run: async () => {
              started();
              await gate;
              const result = await env.DB.prepare(query)
                .bind(...values)
                .run();
              changes = result.meta.changes;
              return result;
            },
          }),
        }),
      };
      Object.defineProperty(room, "env", { value: { ...env, DB: db }, configurable: true });
      const edit = room.runCommand(command({ type: "space.edit", payload: { name: "Life" } }), mayaId);
      await writing;
      try {
        await room.destroy();
        await env.DB.prepare("DELETE FROM spaces WHERE id = ?").bind(home).run();
      } finally {
        finish();
        await edit;
        Object.defineProperty(room, "env", { value: env });
      }
      expect(changes).toBe(0);
      expect(pending(state.storage)).toBeUndefined();
      expect(await room.isMember(mayaId)).toBe(false);
      expect(await state.storage.getAlarm()).toBeNull();
    });
    expect(await list(maya)).toEqual([]);
  });

  it("clears a waiting update when the owner deletes their account", async () => {
    const { maya, mayaId, home, stub } = await setup();
    const recover = await failWrites(home);
    try {
      await stub.runCommand(command({ type: "space.edit", payload: { name: "Life" } }), mayaId);
      expect((await maya.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
      await runInDurableObject(stub, async (room, state) => {
        expect(pending(state.storage)).toBeUndefined();
        expect(await state.storage.getAlarm()).toBeNull();
        await room.alarm();
        expect(await state.storage.getAlarm()).toBeNull();
      });
      expect(await env.DB.prepare("SELECT id FROM spaces WHERE id = ?").bind(home).first()).toBeNull();
    } finally {
      await recover();
    }
  });
});
