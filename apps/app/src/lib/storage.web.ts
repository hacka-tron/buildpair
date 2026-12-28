import { emptySpace } from "@buildpair/domain";
import type { PersistedSpace, SpaceStorage } from "@buildpair/sync";
import { BLOCKS_PREFIX, blocksKey } from "./blocks-key";
import { PROMPT_PREFIX, promptKey } from "./compliment";
import { REMINDERS_PREFIX, remindersKey, remindersUnsentKey } from "./reminders-key";
import { SEEN_PREFIX, seenKey, seenUnsentKey } from "./seen-key";

const DB = "buildpair-copies";
const STORE = "copies";
/** Copies from earlier versions, which don't say whose they are, so nobody gets them. */
const OLD_DB = "buildpair";
let oldRemoved = false;

function open(): Promise<IDBDatabase> {
  if (!oldRemoved) {
    oldRemoved = true;
    // Not waited for: a tab still running an earlier version holds this up until it closes.
    indexedDB.deleteDatabase(OLD_DB);
  }
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const req = fn(db.transaction(STORE, mode).objectStore(STORE));
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** The device's copy of each space, in IndexedDB (web). Falls back to nothing in private windows. */
export const spaceStorage: SpaceStorage = {
  async load(userId, spaceId) {
    try {
      return ((await run("readonly", (s) => s.get([userId, spaceId]))) as PersistedSpace | undefined) ?? null;
    } catch {
      return null;
    }
  },
  async save(userId, spaceId, data) {
    try {
      await run("readwrite", (s) => s.put(data, [userId, spaceId]));
    } catch {
      // Storage unavailable (private browsing); the app still works online.
    }
  },
};

/** After sign-out: keep only changes still waiting to be sent, for when the person who made them is back.
 * The person named in `keep` (signed in by now) loses nothing. */
export async function clearCopies(keep = ""): Promise<void> {
  try {
    const db = await open();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
      const req = tx.objectStore(STORE).openCursor();
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) return;
        const { pending } = cursor.value as PersistedSpace;
        if ((cursor.key as string[])[0] === keep) {
          // Someone signed in now: their copies are theirs to keep.
        } else if (pending.length > 0) cursor.update({ confirmed: emptySpace(), pending });
        else cursor.delete();
        cursor.continue();
      };
    });
  } catch {
    // Storage unavailable (private browsing): nothing was saved.
  }
  // Keep only the current person's local data. Unsent reminders stay, like pending changes above.
  try {
    const kept = [blocksKey(keep), promptKey(keep), remindersKey(keep), seenKey(keep)].map(
      (k) => `buildpair:${k}`,
    );
    const gone = [BLOCKS_PREFIX, PROMPT_PREFIX, REMINDERS_PREFIX, SEEN_PREFIX].map((p) => `buildpair:${p}`);
    for (const k of Object.keys(localStorage))
      if (gone.some((p) => k.startsWith(p)) && !kept.includes(k)) localStorage.removeItem(k);
  } catch {
    // Storage unavailable (private browsing): nothing was saved.
  }
}

/** After someone deletes their account: remove their waiting changes too. */
export async function forgetPerson(userId: string): Promise<void> {
  try {
    await run("readwrite", (s) => s.delete(IDBKeyRange.bound([userId], [userId, []])));
  } catch {
    // Storage unavailable (private browsing): nothing was saved.
  }
  try {
    for (const key of [
      blocksKey(userId),
      promptKey(userId),
      remindersKey(userId),
      remindersUnsentKey(userId),
      seenKey(userId),
      seenUnsentKey(userId),
    ])
      localStorage.removeItem(`buildpair:${key}`);
  } catch {
    // Storage unavailable (private browsing): nothing was saved.
  }
}

/** Small values kept on the device (read positions, reminders). Missing in private windows, which is fine. */
export const kvStorage = {
  async get(key: string): Promise<string | null> {
    try {
      return localStorage.getItem(`buildpair:${key}`);
    } catch {
      return null;
    }
  },
  async set(key: string, value: string): Promise<void> {
    try {
      localStorage.setItem(`buildpair:${key}`, value);
    } catch {
      // Storage full or blocked: read positions just won't survive a reload.
    }
  },
  async remove(key: string): Promise<void> {
    try {
      localStorage.removeItem(`buildpair:${key}`);
    } catch {
      // Storage unavailable: nothing was saved.
    }
  },
};
