import { env, runInDurableObject } from "cloudflare:test";
import { applyEvents, emptySpace, newId, type SpaceState } from "@buildpair/domain";
import { describe, expect, it, vi } from "vitest";
import { type SpaceRoom, utf8Pieces } from "../src/space-room";
import { command, join, PASSWORD, signIn } from "./helpers";

type Inside = {
  state: SpaceState | null;
  snapshotSeq: number;
  load(): SpaceState;
  readLog(): Parameters<typeof applyEvents>[1];
  maybeSnapshot(): void;
  dropSnapshot(): void;
  migrate(): void;
};
type Sql = DurableObjectState["storage"]["sql"];

const ROW_LIMIT = 2_000_000;
/** Multi-byte text: 2, 3 and 4 byte characters (the last is a surrogate pair in JavaScript). */
const TEXT = "é名🙂".repeat(1000);

async function newSpace(...members: Awaited<ReturnType<typeof signIn>>[]) {
  const [maya, ...others] = members;
  const { id } = (await (await maya!.post("/spaces", { name: "Big", purpose: "x" })).json()) as {
    id: string;
  };
  for (const o of others) await join(maya!, o, id);
  return id;
}

const stubOf = (id: string) => env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(id));

/** Append `count` long chat lines straight into the log (fast), by `authorId`, then forget the room's memory. */
function fill(room: SpaceRoom, sql: Sql, authorId: string, count: number, text = TEXT) {
  const inside = room as unknown as Inside;
  let seq = sql.exec<{ n: number }>("SELECT max(seq) AS n FROM events").toArray()[0]!.n;
  for (let i = 0; i < count; i++) {
    seq++;
    const message = {
      id: newId(),
      seq,
      authorId,
      kind: "text",
      body: `${text}${i}`,
      itemId: null,
      createdAt: "2026-12-21T10:00:00.000Z",
    };
    sql.exec(
      "INSERT INTO events (seq, type, actor_id, command_id, at, payload) VALUES (?, 'message.posted', ?, NULL, ?, ?)",
      seq,
      authorId,
      message.createdAt,
      JSON.stringify({ message }),
    );
  }
  inside.state = null;
}

/** Save a copy now, forget memory, wake, and say whether the wake used the copy. */
function saveNow(room: SpaceRoom) {
  const inside = room as unknown as Inside;
  inside.load();
  inside.snapshotSeq = 0;
  inside.maybeSnapshot();
}

function wake(room: SpaceRoom) {
  const inside = room as unknown as Inside;
  inside.state = null;
  const woken = inside.load();
  const replayed = applyEvents(emptySpace(), inside.readLog());
  return { woken, replayed, usedCopy: inside.snapshotSeq > 0 };
}

const parts = (sql: Sql) =>
  sql.exec<{ n: number }>("SELECT count(*) AS n FROM snapshot_part").toArray()[0]!.n;
const allText = (sql: Sql) =>
  [
    ...sql.exec<{ data: string }>("SELECT data FROM snapshot").toArray(),
    ...sql.exec<{ data: string }>("SELECT data FROM snapshot_part").toArray(),
  ]
    .map((r) => r.data)
    .join("");

async function userId(spaceId: string) {
  return runInDurableObject(stubOf(spaceId), async (room: SpaceRoom) => {
    const s = (room as unknown as Inside).load();
    return Object.keys(s.members)[0]!;
  });
}

describe("large snapshots", () => {
  it("saves a space over 1.5 MB in several rows and wakes from them to the same state as a replay", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const spaceId = await newSpace(maya);
    const authorId = await userId(spaceId);
    await runInDurableObject(stubOf(spaceId), async (room: SpaceRoom, state) => {
      fill(room, state.storage.sql, authorId, 250);
      saveNow(room);
      const sql = state.storage.sql;
      expect(parts(sql)).toBeGreaterThan(1);
      for (const t of ["snapshot", "snapshot_part"])
        for (const r of sql.exec<{ b: number }>(`SELECT length(CAST(data AS BLOB)) AS b FROM ${t}`).toArray())
          expect(r.b).toBeLessThan(ROW_LIMIT);
      const { woken, replayed, usedCopy } = wake(room);
      expect(usedCopy).toBe(true);
      expect(woken).toEqual(replayed);
      expect(Object.keys(woken.messages).length).toBe(250);
    });
  });

  it("falls back to replaying when a part is missing, corrupt, or from another save", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const spaceId = await newSpace(maya);
    const authorId = await userId(spaceId);
    await runInDurableObject(stubOf(spaceId), async (room: SpaceRoom, state) => {
      const sql = state.storage.sql;
      fill(room, sql, authorId, 250);
      for (const damage of [
        "DELETE FROM snapshot_part WHERE n = 1",
        "DELETE FROM snapshot_part WHERE n = (SELECT max(n) FROM snapshot_part)",
        "UPDATE snapshot_part SET data = substr(data, 1, 50) WHERE n = 0",
        "UPDATE snapshot_part SET save = 'other' WHERE n = 1",
        "UPDATE snapshot SET seq = seq - 1",
        `UPDATE snapshot SET data = replace(data, '"v":', '"v":1') WHERE v = -1`,
        "UPDATE snapshot_part SET n = n + 10",
        "DELETE FROM snapshot_part",
      ]) {
        saveNow(room);
        sql.exec(damage);
        const { woken, replayed, usedCopy } = wake(room);
        expect(usedCopy, damage).toBe(false);
        expect(woken, damage).toEqual(replayed);
      }
    });
  });

  it("leaves the old complete copy when a write fails halfway, and never fails the change", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const spaceId = await newSpace(maya);
    const authorId = await userId(spaceId);
    await runInDurableObject(stubOf(spaceId), async (room: SpaceRoom, state) => {
      const sql = state.storage.sql;
      fill(room, sql, authorId, 250);
      saveNow(room);
      const before = allText(sql);
      fill(room, sql, authorId, 20, "x");
      (room as unknown as Inside).load();
      sql.exec(
        "CREATE TRIGGER boom BEFORE INSERT ON snapshot_part WHEN new.n = 1 BEGIN SELECT RAISE(ABORT, 'boom'); END",
      );
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      (room as unknown as Inside).snapshotSeq = 0;
      expect(() => (room as unknown as Inside).maybeSnapshot()).not.toThrow();
      expect(log).toHaveBeenCalledTimes(1);
      expect(log.mock.calls[0]).toEqual(["snapshot failed", { spaceId: expect.any(String) }]);
      log.mockRestore();
      sql.exec("DROP TRIGGER boom");
      expect(allText(sql)).toBe(before);
      const { woken, replayed, usedCopy } = wake(room);
      expect(usedCopy).toBe(true);
      expect(woken).toEqual(replayed);
    });
  });

  it("leaves no parts behind when a smaller copy replaces a bigger one, or the copy grows past the ceiling", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const spaceId = await newSpace(maya);
    const authorId = await userId(spaceId);
    await runInDurableObject(stubOf(spaceId), async (room: SpaceRoom, state) => {
      const sql = state.storage.sql;
      fill(room, sql, authorId, 250);
      saveNow(room);
      expect(parts(sql)).toBeGreaterThan(1);
      // The state shrinks (lines taken back, say) and is saved again: one small row, no parts left.
      const inside = room as unknown as Inside;
      const big = inside.load();
      inside.state = { ...applyEvents(emptySpace(), inside.readLog().slice(0, 3)), seq: big.seq + 500 };
      inside.snapshotSeq = 0;
      inside.maybeSnapshot();
      expect(parts(sql)).toBe(0);
      const row = sql.exec<{ v: number; data: string }>("SELECT v, data FROM snapshot").toArray();
      expect(row.length).toBe(1);
      expect(row[0]!.v).toBeGreaterThan(0);
      expect(row[0]!.data.length).toBeLessThan(100_000);
    });
  });

  it("erasing a person from a big space leaves none of their text in any row", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const spaceId = await newSpace(maya, jordan);
    await runInDurableObject(stubOf(spaceId), async (room: SpaceRoom, state) => {
      const s = (room as unknown as Inside).load();
      const jordanId = Object.keys(s.members).find((id) => s.members[id]!.role !== "owner")!;
      fill(room, state.storage.sql, jordanId, 250, "jordan-secret é名🙂".repeat(300));
      saveNow(room);
      expect(parts(state.storage.sql)).toBeGreaterThan(1);
      expect(allText(state.storage.sql)).toContain("jordan-secret");
    });
    expect((await jordan.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    await runInDurableObject(stubOf(spaceId), async (_room: SpaceRoom, state) => {
      expect(parts(state.storage.sql)).toBe(0);
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM snapshot").toArray()[0]).toEqual({ n: 0 });
      const rows = JSON.stringify([
        ...state.storage.sql.exec("SELECT payload FROM events").toArray(),
        ...state.storage.sql.exec("SELECT data FROM snapshot_part").toArray(),
      ]);
      expect(rows).not.toContain("jordan-secret");
    });
  });

  it("still wakes from a one-row copy written by the old layout, and a small space stays one row", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const spaceId = await newSpace(maya);
    await maya.post(`/spaces/${spaceId}/commands`, {
      commands: Array.from({ length: 6 }, () =>
        command({ type: "message.send", payload: { messageId: newId(), body: "hi" } }),
      ),
    });
    await runInDurableObject(stubOf(spaceId), async (room: SpaceRoom, state) => {
      const sql = state.storage.sql;
      expect(sql.exec("SELECT count(*) AS n FROM snapshot").toArray()[0]).toEqual({ n: 1 });
      expect(parts(sql)).toBe(0);
      // A room still on the old schema: no parts table. Waking migrates it and keeps using the copy.
      sql.exec("DROP TRIGGER snapshot_gone");
      sql.exec("DROP TRIGGER snapshot_replaced");
      sql.exec("DROP TABLE snapshot_part");
      sql.exec("UPDATE meta SET value = '8' WHERE key = 'schema_version'");
      (room as unknown as { migrate(): void }).migrate();
      expect(parts(sql)).toBe(0);
      const { woken, replayed, usedCopy } = wake(room);
      expect(usedCopy).toBe(true);
      expect(woken).toEqual(replayed);
    });
  });

  it("does not use or keep parts whose manifest is gone (as after a rollback to older code)", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const spaceId = await newSpace(maya);
    const authorId = await userId(spaceId);
    await runInDurableObject(stubOf(spaceId), async (room: SpaceRoom, state) => {
      const sql = state.storage.sql;
      fill(room, sql, authorId, 250);
      saveNow(room);
      // Older code only knows the first table, and would delete its row on an erase.
      sql.exec("DELETE FROM snapshot");
      const { woken, replayed, usedCopy } = wake(room);
      expect(usedCopy).toBe(false);
      expect(woken).toEqual(replayed);
      expect(parts(sql)).toBe(0);
    });
  });
  it("a save twice in a row keeps the second copy, and wakes from it", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const spaceId = await newSpace(maya);
    const authorId = await userId(spaceId);
    await runInDurableObject(stubOf(spaceId), async (room: SpaceRoom, state) => {
      const sql = state.storage.sql;
      fill(room, sql, authorId, 250);
      saveNow(room);
      const first = parts(sql);
      fill(room, sql, authorId, 5, "y");
      saveNow(room);
      expect(parts(sql)).toBe(first);
      const { woken, replayed, usedCopy } = wake(room);
      expect(usedCopy).toBe(true);
      expect(woken).toEqual(replayed);
    });
  });

  it("removes every part when the row is deleted or replaced the old way, and when dropSnapshot is called", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const spaceId = await newSpace(maya);
    const authorId = await userId(spaceId);
    await runInDurableObject(stubOf(spaceId), async (room: SpaceRoom, state) => {
      const sql = state.storage.sql;
      fill(room, sql, authorId, 250);
      for (const how of [
        (inside: Inside) => inside.dropSnapshot(),
        () => sql.exec("DELETE FROM snapshot"),
        // What code from before parts does when it saves again.
        () => sql.exec("INSERT OR REPLACE INTO snapshot (id, seq, v, data) VALUES (1, 1, 504, '{}')"),
      ]) {
        saveNow(room);
        expect(parts(sql)).toBeGreaterThan(1);
        how(room as unknown as Inside);
        expect(parts(sql)).toBe(0);
      }
    });
  });

  it("deleting the space and waking it again still works", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const spaceId = await newSpace(maya);
    const authorId = await userId(spaceId);
    await runInDurableObject(stubOf(spaceId), async (room: SpaceRoom, state) => {
      fill(room, state.storage.sql, authorId, 250);
      saveNow(room);
      await room.destroy();
      expect(parts(state.storage.sql)).toBe(0);
      saveNow(room);
      fill(room, state.storage.sql, authorId, 250);
      saveNow(room);
      expect(parts(state.storage.sql)).toBeGreaterThan(1);
      state.storage.sql.exec("DELETE FROM snapshot");
      expect(parts(state.storage.sql)).toBe(0);
    });
  });

  it("past the ceiling the last copy is kept and only what came after is replayed", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const spaceId = await newSpace(maya);
    const authorId = await userId(spaceId);
    await runInDurableObject(stubOf(spaceId), async (room: SpaceRoom, state) => {
      const sql = state.storage.sql;
      const inside = room as unknown as Inside;
      fill(room, sql, authorId, 250);
      saveNow(room);
      const kept = sql.exec<{ seq: number }>("SELECT seq FROM snapshot").one().seq;
      const partsBefore = parts(sql);
      fill(room, sql, authorId, 2200, "a".repeat(3900));
      inside.load();
      expect(JSON.stringify(inside.state).length).toBeGreaterThan(8_000_000);
      inside.snapshotSeq = 0;
      inside.maybeSnapshot();
      expect(sql.exec<{ seq: number }>("SELECT seq FROM snapshot").one().seq).toBe(kept);
      expect(parts(sql)).toBe(partsBefore);
      const { woken, replayed, usedCopy } = wake(room);
      expect(usedCopy).toBe(true);
      expect(inside.snapshotSeq).toBe(kept);
      expect(woken).toEqual(replayed);
    });
  });
});

describe("utf8Pieces", () => {
  const cut = (text: string, max: number) => [...utf8Pieces(new TextEncoder().encode(text), max)];
  it("never splits a character or a surrogate pair, and joins back to the text", () => {
    const text = "a🙂é名🙂🙂b名é🙂";
    for (let max = 4; max < 12; max++) {
      const pieces = cut(text, max);
      expect(pieces.join("")).toBe(text);
      for (const p of pieces) {
        expect(new TextEncoder().encode(p).length).toBeLessThanOrEqual(max);
        expect(p).not.toContain("\uFFFD");
      }
    }
  });
  it("keeps a byte order mark at the start of a piece", () => {
    const pieces = cut("abc\uFEFFdef\uFEFF", 3);
    expect(pieces).toEqual(["abc", "\uFEFF", "def", "\uFEFF"]);
    expect(pieces.join("")).toBe("abc\uFEFFdef\uFEFF");
  });
  it("turns a lone surrogate into the replacement character, as the encoder does, without failing", () => {
    const text = "x\uD83Dy\uDE42z";
    expect(cut(text, 4).join("")).toBe("x\uFFFDy\uFFFDz");
  });
});
