import { emptySpace } from "@buildpair/domain";
import type { PersistedSpace, SpaceStorage } from "@buildpair/sync";
import { openDatabaseSync, type SQLiteDatabase } from "expo-sqlite";
import { BLOCKS_PREFIX, blocksKey } from "./blocks-key";
import { PROMPT_PREFIX, promptKey } from "./compliment";
import { REMINDERS_PREFIX, remindersKey, remindersUnsentKey } from "./reminders-key";
import { SEEN_PREFIX, seenKey, seenUnsentKey } from "./seen-key";

let db: SQLiteDatabase | null = null;
function database() {
  if (!db) {
    db = openDatabaseSync("buildpair.db");
    db.execSync(
      "CREATE TABLE IF NOT EXISTS copies (user_id TEXT NOT NULL, space_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY (user_id, space_id))",
    );
    // Copies from earlier versions don't say whose they are, so nobody gets them.
    db.execSync("DROP TABLE IF EXISTS spaces");
    db.execSync("CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)");
  }
  return db;
}

/** The device's copy of each space, in SQLite (phones). */
export const spaceStorage: SpaceStorage = {
  async load(userId, spaceId) {
    const row = await database().getFirstAsync<{ data: string }>(
      "SELECT data FROM copies WHERE user_id = ? AND space_id = ?",
      userId,
      spaceId,
    );
    return row ? (JSON.parse(row.data) as PersistedSpace) : null;
  },
  async save(userId, spaceId, data) {
    await database().runAsync(
      "INSERT OR REPLACE INTO copies (user_id, space_id, data) VALUES (?, ?, ?)",
      userId,
      spaceId,
      JSON.stringify(data),
    );
  },
};

/** After sign-out: keep only changes still waiting to be sent, for when the person who made them is back.
 * The person named in `keep` (signed in by now) loses nothing. */
export async function clearCopies(keep = ""): Promise<void> {
  await database().runAsync(
    "DELETE FROM copies WHERE user_id <> ? AND json_array_length(data, '$.pending') = 0",
    keep,
  );
  await database().runAsync(
    "UPDATE copies SET data = json_set(data, '$.confirmed', json(?)) WHERE user_id <> ?",
    JSON.stringify(emptySpace()),
    keep,
  );
  // Keep only the current person's local data. Unsent reminders stay, like pending changes above.
  for (const [prefix, theirs] of [
    [BLOCKS_PREFIX, blocksKey(keep)],
    [PROMPT_PREFIX, promptKey(keep)],
    [REMINDERS_PREFIX, remindersKey(keep)],
    [SEEN_PREFIX, seenKey(keep)],
  ] as const)
    await database().runAsync("DELETE FROM kv WHERE key LIKE ? AND key <> ?", `${prefix}%`, theirs);
}

/** After someone deletes their account: remove their waiting changes too. */
export async function forgetPerson(userId: string): Promise<void> {
  await database().runAsync("DELETE FROM copies WHERE user_id = ?", userId);
  for (const key of [
    blocksKey(userId),
    promptKey(userId),
    remindersKey(userId),
    remindersUnsentKey(userId),
    seenKey(userId),
    seenUnsentKey(userId),
  ])
    await database().runAsync("DELETE FROM kv WHERE key = ?", key);
}

/** Small values kept on the device (read positions, reminders). */
export const kvStorage = {
  async get(key: string): Promise<string | null> {
    const row = await database().getFirstAsync<{ value: string }>("SELECT value FROM kv WHERE key = ?", key);
    return row?.value ?? null;
  },
  async set(key: string, value: string): Promise<void> {
    await database().runAsync("INSERT OR REPLACE INTO kv (key, value) VALUES (?, ?)", key, value);
  },
  async remove(key: string): Promise<void> {
    await database().runAsync("DELETE FROM kv WHERE key = ?", key);
  },
};
