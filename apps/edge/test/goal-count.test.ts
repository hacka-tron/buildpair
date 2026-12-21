import { env, evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { describe, expect, it } from "vitest";
import type { SpaceRoom } from "../src/space-room";
import { type Client, command, join, signIn } from "./helpers";

async function setup() {
  const maya = await signIn(`maya-${newId()}@example.com`);
  const { id: mayaId } = (await (await maya.get("/me")).json()) as { id: string };
  const { id: spaceId } = (await (await maya.post("/spaces", { name: "Home", purpose: "Goals" })).json()) as {
    id: string;
  };
  const stub = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));
  return { maya, mayaId, spaceId, stub };
}

const finish = async (maya: Client, spaceId: string, visibility: "space" | "owner" = "space") => {
  const itemId = newId();
  const res = await maya.post(`/spaces/${spaceId}/commands`, {
    commands: [
      command({ type: "item.create", payload: { itemId, kind: "goal", title: "Secret title", visibility } }),
      command({ type: "item.complete", payload: { itemId, on: "2026-10-16" } }),
    ],
  });
  expect(res.status).toBe(200);
  return itemId;
};

/** Make D1 refuse to write this person's count. */
async function failCounts(userId: string) {
  const name = `fail_${userId}`;
  for (const [when, op] of [
    ["BEFORE INSERT", "i"],
    ["BEFORE UPDATE", "u"],
  ] as const)
    await env.DB.prepare(
      `CREATE TRIGGER ${name}_${op} ${when} ON profile_stats WHEN NEW.user_id = '${userId}' BEGIN SELECT RAISE(ABORT, 'try again'); END`,
    ).run();
  return async () => {
    await env.DB.prepare(`DROP TRIGGER ${name}_i`).run();
    await env.DB.prepare(`DROP TRIGGER ${name}_u`).run();
  };
}

const counted = async (userId: string) =>
  (
    await env.DB.prepare("SELECT goals_finished AS n FROM profile_stats WHERE user_id = ?")
      .bind(userId)
      .first<{
        n: number;
      }>()
  )?.n ?? 0;

const settle = (stub: DurableObjectStub<SpaceRoom>) =>
  runInDurableObject(stub, (room: SpaceRoom) =>
    (room as unknown as { countGoals(): Promise<void> }).countGoals(),
  );

const waiting = (stub: DurableObjectStub<SpaceRoom>) =>
  runInDurableObject(stub, (_r, state) =>
    state.storage.sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM pending_counts").toArray(),
  );

const makeDue = (stub: DurableObjectStub<SpaceRoom>) =>
  runInDurableObject(stub, (_r, state) => {
    state.storage.sql.exec("UPDATE pending_counts SET retry_at = ?", Date.now());
  });

describe("counting finished goals", () => {
  it("keeps a count the database refused and adds it by alarm, once, later each time", async () => {
    const { maya, mayaId, spaceId, stub } = await setup();
    const recover = await failCounts(mayaId);
    try {
      await finish(maya, spaceId);
      await settle(stub);
      expect(await counted(mayaId)).toBe(0);
      const rows = await waiting(stub);
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toContain("Secret title");
      expect(rows[0]).toMatchObject({ user_id: mayaId, tries: 1 });
      await runInDurableObject(stub, async (_r, state) =>
        expect(await state.storage.getAlarm()).toBe(rows[0]!.retry_at),
      );
      await makeDue(stub);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      const again = (await waiting(stub))[0]!;
      expect(again.tries).toBe(2);
      expect((again.retry_at as number) - Date.now()).toBeGreaterThan(55_000);
    } finally {
      await recover();
    }
    await makeDue(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await counted(mayaId)).toBe(1);
    expect(await waiting(stub)).toEqual([]);
    // Nothing left to do, so another alarm or a wake adds nothing.
    await runDurableObjectAlarm(stub);
    await evictDurableObject(stub);
    await settle(stub);
    expect(await counted(mayaId)).toBe(1);
    await runInDurableObject(stub, async (_r, state) => expect(await state.storage.getAlarm()).toBeNull());
  });

  it("still counts after the room was evicted", async () => {
    const { maya, mayaId, spaceId, stub } = await setup();
    const recover = await failCounts(mayaId);
    await finish(maya, spaceId);
    await settle(stub);
    await recover();
    await evictDurableObject(stub);
    await makeDue(stub);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await counted(mayaId)).toBe(1);
  });

  it("drops the entry for a goal that went private or was deleted", async () => {
    const { maya, mayaId, spaceId, stub } = await setup();
    const recover = await failCounts(mayaId);
    const goneId = await finish(maya, spaceId);
    const privateId = await finish(maya, spaceId);
    await settle(stub);
    expect(await waiting(stub)).toHaveLength(2);
    await maya.post(`/spaces/${spaceId}/commands`, {
      commands: [
        command({ type: "item.delete", payload: { itemId: goneId } }),
        command({ type: "item.visibility", payload: { itemId: privateId, visibility: "owner" } }),
      ],
    });
    await recover();
    await makeDue(stub);
    await runDurableObjectAlarm(stub);
    expect(await waiting(stub)).toEqual([]);
    expect(await counted(mayaId)).toBe(0);
  });

  it("does not store a private goal, and drops the entry when the owner no longer exists", async () => {
    const { maya, mayaId, spaceId, stub } = await setup();
    await finish(maya, spaceId, "owner");
    expect(await waiting(stub)).toEqual([]);
    const recover = await failCounts(mayaId);
    await finish(maya, spaceId);
    await settle(stub);
    await recover();
    // The account goes while the room still remembers the goal (the room's own erasure comes later).
    const tables = await env.DB.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all<{
      name: string;
    }>();
    for (const { name } of tables.results) {
      const refs = await env.DB.prepare(`PRAGMA foreign_key_list(${name})`).all<{
        table: string;
        from: string;
      }>();
      for (const r of refs.results)
        if (r.table === "user")
          await env.DB.prepare(`DELETE FROM ${name} WHERE ${r.from} = ?`).bind(mayaId).run();
    }
    await env.DB.prepare("DELETE FROM user WHERE id = ?").bind(mayaId).run();
    await makeDue(stub);
    await runDurableObjectAlarm(stub);
    expect(await waiting(stub)).toEqual([]);
    expect(await counted(mayaId)).toBe(0);
  });

  it("adds the table on wake from the old schema, and counts what is waiting afterwards", async () => {
    const { maya, mayaId, spaceId, stub } = await setup();
    await runInDurableObject(stub, (_r, state) => {
      state.storage.sql.exec("DROP TABLE pending_counts");
      state.storage.sql.exec("UPDATE meta SET value = '7' WHERE key = 'schema_version'");
    });
    await evictDurableObject(stub);
    await runInDurableObject(stub, (_r, state) => {
      expect(state.storage.sql.exec("SELECT value FROM meta WHERE key = 'schema_version'").one()).toEqual({
        value: "8",
      });
    });
    await finish(maya, spaceId);
    await settle(stub);
    expect(await counted(mayaId)).toBe(1);
  });

  it("forgets what still had to be counted for a person who is erased", async () => {
    const { maya, spaceId, stub } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const { id: jordanId } = (await (await jordan.get("/me")).json()) as { id: string };
    await join(maya, jordan, spaceId);
    const restore = await failCounts(jordanId);
    const waiting = () =>
      runInDurableObject(stub, (_room, state) =>
        state.storage.sql.exec("SELECT seq FROM pending_counts WHERE user_id = ?", jordanId).toArray(),
      );
    try {
      await finish(jordan, spaceId);
      expect(await waiting()).toHaveLength(1);
      await stub.eraseMember(jordanId);
      expect(await waiting()).toEqual([]);
    } finally {
      await restore();
    }
  });
});
