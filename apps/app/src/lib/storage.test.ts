import "fake-indexeddb/auto";
import { DatabaseSync } from "node:sqlite";
import { emptySpace, newId } from "@buildpair/domain";
import { Command } from "@buildpair/protocol";
import type { PersistedSpace } from "@buildpair/sync";
import { describe, expect, it, vi } from "vitest";

/** The phone's database, with one copy left by an earlier version. */
const phone = new DatabaseSync(":memory:");
phone.exec("CREATE TABLE spaces (id TEXT PRIMARY KEY NOT NULL, data TEXT NOT NULL)");
phone.exec(`INSERT INTO spaces VALUES ('old', '{"confirmed":{},"pending":[]}')`);
vi.mock("expo-sqlite", () => ({
  openDatabaseSync: () => ({
    execSync: (sql: string) => phone.exec(sql),
    getFirstAsync: async (sql: string, ...args: string[]) => phone.prepare(sql).get(...args) ?? null,
    runAsync: async (sql: string, ...args: string[]) => phone.prepare(sql).run(...args),
  }),
}));

/** The browser's saved values: like the real thing, they are the object's own keys. */
const pages: Record<string, string> = {};
for (const [name, fn] of Object.entries({
  getItem: (k: string) => pages[k] ?? null,
  setItem: (k: string, v: string) => {
    pages[k] = v;
  },
  removeItem: (k: string) => void delete pages[k],
}))
  Object.defineProperty(pages, name, { value: fn, enumerable: false });
vi.stubGlobal("localStorage", pages);

/** The browser's, the same. */
await new Promise<void>((resolve) => {
  const req = indexedDB.open("buildpair", 1);
  req.onupgradeneeded = () =>
    req.result.createObjectStore("spaces").put({ confirmed: {}, pending: [] }, "old");
  req.onsuccess = () => {
    req.result.close();
    resolve();
  };
});

const copy = (name: string, waiting: string[] = []): PersistedSpace => ({
  confirmed: { ...emptySpace(), name, seq: 7 },
  pending: waiting.map((body) =>
    Command.parse({
      type: "message.send",
      id: newId(),
      at: "2026-12-20T09:00:00.000Z",
      payload: { messageId: newId(), body },
    }),
  ),
});

describe.each([
  ["phone", () => import("./storage")],
  ["web", () => import("./storage.web")],
])("saved copies on the %s", (_name, load) => {
  it("belong to one person, and signing out leaves only that person's waiting changes", async () => {
    const { spaceStorage, clearCopies, forgetPerson } = await load();
    const maya = copy("Maya's view", ["still waiting"]);
    await spaceStorage.save("maya", "life", maya);
    await spaceStorage.save("maya", "work", copy("Work"));
    expect(await spaceStorage.load("maya", "life")).toEqual(maya);
    expect(await spaceStorage.load("jordan", "life")).toBeNull();
    const jordan = copy("Jordan's view", ["mine"]);
    await spaceStorage.save("jordan", "life", jordan);
    expect(await spaceStorage.load("maya", "life")).toEqual(maya);

    await clearCopies();
    expect(await spaceStorage.load("maya", "life")).toEqual({
      confirmed: emptySpace(),
      pending: maya.pending,
    });
    expect(await spaceStorage.load("maya", "work")).toBeNull();

    await forgetPerson("maya");
    expect(await spaceStorage.load("maya", "life")).toBeNull();
    expect((await spaceStorage.load("jordan", "life"))?.pending).toEqual(jordan.pending);
  });

  it("clearing leaves the copies of the person signed in by then alone", async () => {
    const { spaceStorage, clearCopies } = await load();
    const jordan = copy("Jordan's first save", ["mine"]);
    await spaceStorage.save("kai", "life", copy("Kai's view"));
    await spaceStorage.save("jordan", "life", jordan);
    await spaceStorage.save("jordan", "work", copy("Jordan's work"));
    await clearCopies("jordan");
    expect(await spaceStorage.load("kai", "life")).toBeNull();
    expect(await spaceStorage.load("jordan", "life")).toEqual(jordan);
    expect((await spaceStorage.load("jordan", "work"))?.confirmed.name).toBe("Jordan's work");
  });
});

describe.each([
  ["phone", () => import("./storage")],
  ["web", () => import("./storage.web")],
])("the saved blocked list on the %s", (_name, load) => {
  const key = (id: string) => `blocks:${id}`;
  it("goes at sign-out, except for the person signed in by then, and at account deletion", async () => {
    const { kvStorage, clearCopies, forgetPerson } = await load();
    await kvStorage.set(key("maya"), '["a"]');
    await kvStorage.set(key("jordan"), '["b"]');
    await kvStorage.set("read:maya", "{}");
    await clearCopies("jordan");
    expect(await kvStorage.get(key("maya"))).toBeNull();
    expect(await kvStorage.get(key("jordan"))).toBe('["b"]');
    // Read positions are not part of this.
    expect(await kvStorage.get("read:maya")).toBe("{}");
    await clearCopies();
    expect(await kvStorage.get(key("jordan"))).toBeNull();
    await kvStorage.set(key("kim"), '["c"]');
    await forgetPerson("kim");
    expect(await kvStorage.get(key("kim"))).toBeNull();
  });
});

describe.each([
  ["phone", () => import("./storage")],
  ["web", () => import("./storage.web")],
])("reminders kept on the %s", (_name, load) => {
  it("go at sign-out, but ones not sent yet wait for their person, until the account is deleted", async () => {
    const { kvStorage, clearCopies, forgetPerson } = await load();
    for (const who of ["maya", "jordan"]) {
      await kvStorage.set(`reminders:${who}`, "{}");
      await kvStorage.set(`reminders-unsent:${who}`, "{}");
    }
    await clearCopies("jordan");
    expect(await kvStorage.get("reminders:maya")).toBeNull();
    expect(await kvStorage.get("reminders:jordan")).toBe("{}");
    expect(await kvStorage.get("reminders-unsent:maya")).toBe("{}");
    await forgetPerson("maya");
    expect(await kvStorage.get("reminders-unsent:maya")).toBeNull();
    await forgetPerson("jordan");
    expect(await kvStorage.get("reminders:jordan")).toBeNull();
    expect(await kvStorage.get("reminders-unsent:jordan")).toBeNull();
  });
});

describe.each([
  ["phone", () => import("./storage")],
  ["web", () => import("./storage.web")],
])("what was seen in Activity, kept on the %s", (_name, load) => {
  it("goes at sign-out, but what was not sent yet waits for their person, until the account is deleted", async () => {
    const { kvStorage, clearCopies, forgetPerson } = await load();
    for (const who of ["maya", "jordan"]) {
      await kvStorage.set(`seen:${who}`, "{}");
      await kvStorage.set(`seen-unsent:${who}`, "{}");
    }
    await clearCopies("jordan");
    expect(await kvStorage.get("seen:maya")).toBeNull();
    expect(await kvStorage.get("seen:jordan")).toBe("{}");
    expect(await kvStorage.get("seen-unsent:maya")).toBe("{}");
    await forgetPerson("maya");
    expect(await kvStorage.get("seen-unsent:maya")).toBeNull();
    await forgetPerson("jordan");
    expect(await kvStorage.get("seen:jordan")).toBeNull();
    expect(await kvStorage.get("seen-unsent:jordan")).toBeNull();
  });
});

it("removes copies saved by earlier versions, which don't say whose they are", async () => {
  expect(phone.prepare("SELECT name FROM sqlite_master WHERE name = 'spaces'").get()).toBeUndefined();
  await vi.waitFor(async () =>
    expect((await indexedDB.databases()).map((d) => d.name)).toEqual(["buildpair-copies"]),
  );
});
