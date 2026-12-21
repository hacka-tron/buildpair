import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import type { InboxMessage } from "@buildpair/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_SUBSCRIPTIONS, PUSH_RETRY_MS, REQUEST_AGAIN_MS, reminderWords } from "../src/push";
import type { SpaceRoom } from "../src/space-room";
import type { UserHub } from "../src/user-hub";
import { b64u, loadVapid } from "../src/webpush";
import { type Client, command, join, PASSWORD, signIn } from "./helpers";
import { receive, subscriber } from "./push-helpers";

const NY = "America/New_York";
type Person = { client: Client; id: string; hub: DurableObjectStub<UserHub> };
type Browser = Awaited<ReturnType<typeof subscriber>> & { endpoint: string };
type Hit = { endpoint: string; body: Uint8Array; headers: Record<string, string>; redirect?: string };
type Said = { k: string; title: string; body: string; tag: string; spaceId: string; itemId?: string };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime("2027-01-04T15:00:00Z"); // Monday, 10:00 in New York
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function person(name: string): Promise<Person> {
  const client = await signIn(`${name}-${newId()}@example.com`);
  const { id } = (await (await client.get("/me")).json()) as { id: string };
  return { client, id, hub: env.USER_HUB.get(env.USER_HUB.idFromName(id)) };
}
const spaceOf = async (owner: Person, name = "Life") =>
  ((await (await owner.client.post("/spaces", { name, purpose: "Testing" })).json()) as { id: string }).id;

/** A browser: its own keys and an address at Google's push service. */
async function browser(host = "https://fcm.googleapis.com/fcm/send/"): Promise<Browser> {
  return { ...(await subscriber()), endpoint: `${host}${newId()}` };
}
const subscribe = (who: Person, b: Browser) =>
  who.client.post("/me/push", { endpoint: b.endpoint, keys: b.keys });

/**
 * A stand-in for the push services, in tests only: it answers for the allowed hosts and passes everything else on.
 * `answer` is the status for each request (or "down"), and it can differ by address and count.
 */
function pushService(answer: (endpoint: string, n: number) => number | "down" = () => 201) {
  const hits: Hit[] = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input);
    if (!/^https:\/\/(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com)\//.test(url))
      return real(input, init);
    const n = hits.filter((h) => h.endpoint === url).length + 1;
    hits.push({
      endpoint: url,
      body: init?.body as Uint8Array,
      headers: init?.headers as Record<string, string>,
      redirect: init?.redirect,
    });
    const status = answer(url, n);
    if (status === "down") throw new TypeError("network");
    return new Response(null, {
      status,
      headers: status >= 300 && status < 400 ? { location: "https://evil.example/" } : {},
    });
  });
  return hits;
}
const said = (b: Browser, hit: Hit) =>
  receive(hit.body, b.d, b.pub, b.auth).then((p) => JSON.parse(new TextDecoder().decode(p)) as Said);
const to = (hits: Hit[], b: Browser) => hits.filter((h) => h.endpoint === b.endpoint);

/** The hub's alarm, run for as long as one is due at the present time. */
async function work(who: Person) {
  for (let i = 0; i < 20; i++) {
    const at = await runInDurableObject(who.hub, (_h, state) => state.storage.getAlarm());
    if (at === null || at > Date.now()) return;
    expect(await runDurableObjectAlarm(who.hub)).toBe(true);
  }
  throw new Error("the alarm keeps going off");
}
const alarmAt = (who: Person) => runInDurableObject(who.hub, (_h, state) => state.storage.getAlarm());
const goTo = async (who: Person, at: string | number) => {
  vi.setSystemTime(at);
  await work(who);
};
const sql = <T extends Record<string, string | number | ArrayBuffer | null>>(who: Person, q: string) =>
  runInDurableObject(who.hub, (_h, s) => s.storage.sql.exec<T>(q).toArray());

/** One device's inbox socket, enough to set reminders. */
async function device(who: Person) {
  const { ticket } = (await (await who.client.post("/me/ticket")).json()) as { ticket: string };
  const res = await SELF.fetch(`http://localhost:8787/me/ws?ticket=${ticket}`, {
    headers: { upgrade: "websocket" },
  });
  const ws = res.webSocket!;
  ws.accept();
  const received: InboxMessage[] = [];
  ws.addEventListener("message", (e) => received.push(JSON.parse(e.data as string)));
  const set = async (spaceId: string, itemId: string, remind: string) => {
    ws.send(
      JSON.stringify({
        t: "remind",
        zone: NY,
        set: { [itemId]: { spaceId, remind, at: new Date().toISOString() } },
      }),
    );
    await vi.waitFor(() => {
      if (!received.some((x) => x.t === "reminders" && itemId in x.reminders))
        throw new Error("not saved yet");
    });
  };
  return { ws, received, set };
}
const todo = (itemId: string, over: object = {}) =>
  command({
    type: "item.create",
    payload: { itemId, kind: "todo", title: "Call the bank", dueOn: "2027-01-04", dueTime: "15:00", ...over },
  } as never);
const run = async (who: Person, spaceId: string, ...cmds: ReturnType<typeof command>[]) => {
  const res = await who.client.post(`/spaces/${spaceId}/commands`, { commands: cmds });
  const { results } = (await res.json()) as { results: { ok: boolean }[] };
  expect(results.every((r) => r.ok)).toBe(true);
};

/** Maya with a browser, and a to-do due at 15:00 in New York (20:00 UTC) with a "30 minutes before" reminder. */
async function reminded(over: object = {}) {
  const maya = await person("maya");
  const home = await spaceOf(maya);
  const mine = await browser();
  expect((await subscribe(maya, mine)).status).toBe(200);
  const phone = await device(maya);
  const itemId = newId();
  await run(maya, home, todo(itemId, over));
  await phone.set(home, itemId, "30m");
  return { maya, home, mine, phone, itemId };
}

describe("the key, and saving a browser", () => {
  it("gives the app the public key worked out from the secret", async () => {
    const maya = await person("maya");
    const { key } = (await (await maya.client.get("/me/push")).json()) as { key: string };
    const expected = (await loadVapid(env.VAPID_PRIVATE_KEY))!.publicKey;
    expect(key).toBe(expected);
    expect(b64u.decode(key)!.length).toBe(65);
    // Only the public half is ever given out.
    expect(JSON.stringify(key)).not.toContain(JSON.parse(env.VAPID_PRIVATE_KEY!).d);
  });

  it("needs a signed-in person", async () => {
    const b = await browser();
    const res = await SELF.fetch("http://localhost:8787/me/push", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:8081" },
      body: JSON.stringify({ endpoint: b.endpoint, keys: b.keys }),
    });
    expect(res.status).toBe(401);
  });

  it("keeps a browser once, and says whether it knows one", async () => {
    const maya = await person("maya");
    const b = await browser();
    const check = async () =>
      ((await (await maya.client.post("/me/push/check", { endpoint: b.endpoint })).json()) as { on: boolean })
        .on;
    expect(await check()).toBe(false);
    for (let i = 0; i < 3; i++) expect((await subscribe(maya, b)).status).toBe(200);
    expect(await check()).toBe(true);
    expect(await sql(maya, "SELECT endpoint FROM push_subs")).toHaveLength(1);
  });

  it.each([
    ["http://fcm.googleapis.com/fcm/send/abc"],
    ["https://fcm.googleapis.com.evil.com/fcm/send/abc"],
    ["https://evil.com/fcm.googleapis.com"],
    ["https://user:pw@fcm.googleapis.com/fcm/send/abc"],
    ["https://fcm.googleapis.com:8443/fcm/send/abc"],
    ["https://127.0.0.1/x"],
    ["https://169.254.169.254/x"],
    ["not an address"],
  ])("refuses the address %s", async (endpoint) => {
    const maya = await person("maya");
    const b = await browser();
    const res = await maya.client.post("/me/push", { endpoint, keys: b.keys });
    expect(res.status).toBe(400);
    expect(await sql(maya, "SELECT * FROM push_subs")).toEqual([]);
  });

  it("refuses keys of the wrong kind, and anything that isn't a subscription", async () => {
    const maya = await person("maya");
    const b = await browser();
    for (const body of [
      { endpoint: b.endpoint, keys: { p256dh: "AAAA", auth: b.keys.auth } },
      { endpoint: b.endpoint, keys: { p256dh: b.keys.p256dh, auth: "AAAA" } },
      { endpoint: b.endpoint },
      { endpoint: 5, keys: b.keys },
      { keys: b.keys },
      [],
      null,
    ])
      expect((await maya.client.post("/me/push", body)).status).toBe(400);
    expect(await sql(maya, "SELECT * FROM push_subs")).toEqual([]);
  });

  it("keeps at most 20, the oldest out, with what waited for them", async () => {
    const maya = await person("maya");
    const all: Browser[] = [];
    for (let i = 0; i < MAX_SUBSCRIPTIONS + 3; i++) {
      vi.setSystemTime(Date.now() + 1000);
      const b = await browser();
      all.push(b);
      expect((await subscribe(maya, b)).status).toBe(200);
    }
    const kept = (await sql<{ endpoint: string }>(maya, "SELECT endpoint FROM push_subs")).map(
      (r) => r.endpoint,
    );
    expect(kept).toHaveLength(MAX_SUBSCRIPTIONS);
    expect(kept).not.toContain(all[0]!.endpoint);
    expect(kept).not.toContain(all[2]!.endpoint);
    expect(kept).toContain(all[3]!.endpoint);
    expect(kept).toContain(all.at(-1)!.endpoint);
    // A browser that signs up again counts as the newest, not as a second one.
    await subscribe(maya, all[3]!);
    expect(await sql(maya, "SELECT * FROM push_subs")).toHaveLength(MAX_SUBSCRIPTIONS);
  });

  it("is off without the secret: no key, nothing saved, nothing sent, and reminders still work", async () => {
    const hits = pushService();
    const { maya, home, phone, itemId } = await reminded();
    await runInDurableObject(maya.hub, async (hub) => {
      const own = hub as unknown as { env: { VAPID_PRIVATE_KEY?: string } };
      const key = own.env.VAPID_PRIVATE_KEY;
      own.env.VAPID_PRIVATE_KEY = undefined;
      try {
        expect(await hub.pushKey()).toBeNull();
        expect(await hub.pushSubscribe((await browser()).endpoint, (await browser()).keys)).toBe(false);
        vi.setSystemTime("2027-01-04T19:30:00Z");
        await hub.alarm();
        // The open device is told as always.
        await vi.waitFor(() => {
          if (!phone.received.some((m) => m.t === "due")) throw new Error("not yet");
        });
        expect(hits).toEqual([]);
        expect(phone.received.find((m) => m.t === "due")).toMatchObject({ spaceId: home, itemId });
      } finally {
        own.env.VAPID_PRIVATE_KEY = key;
      }
    });
  });
});

describe("a due reminder, pushed", () => {
  it("reaches the person's browser with the title and time, readable only with its keys", async () => {
    const hits = pushService();
    const { maya, home, mine, itemId } = await reminded();
    await goTo(maya, "2027-01-04T19:29:59Z");
    expect(hits).toEqual([]);
    await goTo(maya, "2027-01-04T19:30:00Z");
    expect(hits).toHaveLength(1);
    const hit = hits[0]!;
    expect(hit.endpoint).toBe(mine.endpoint);
    expect(hit.redirect).toBe("manual");
    expect(hit.headers.authorization).toMatch(/^vapid t=.+, k=.+$/);
    expect(hit.headers["content-encoding"]).toBe("aes128gcm");
    expect(await said(mine, hit)).toEqual({
      k: "reminder",
      title: "Reminder",
      body: "Call the bank is due today 3:00 PM",
      tag: `reminder:${itemId}`,
      spaceId: home,
      itemId,
    });
    // The push service only ever sees ciphertext.
    expect(new TextDecoder().decode(hit.body)).not.toContain("Call the bank");
    // And it is sent once, however often the hub looks again.
    await goTo(maya, "2027-01-04T19:40:00Z");
    await goTo(maya, "2027-01-05T20:00:00Z");
    expect(hits).toHaveLength(1);
  });

  it("goes to each of their browsers, and to nobody else's", async () => {
    const hits = pushService();
    const { maya, home, mine } = await reminded();
    const other = await browser("https://updates.push.services.mozilla.com/wpush/v2/");
    await subscribe(maya, other);
    const jordan = await person("jordan");
    const theirs = await browser();
    await subscribe(jordan, theirs);
    await join(maya.client, jordan.client, home);
    // Jordan's request told Maya's browsers too. This is about the reminder.
    await work(maya);
    hits.length = 0;
    await goTo(maya, "2027-01-04T19:30:00Z");
    expect(hits.map((h) => h.endpoint).sort()).toEqual([mine.endpoint, other.endpoint].sort());
    expect(to(hits, theirs)).toEqual([]);
    expect(await said(other, to(hits, other)[0]!)).toMatchObject({
      body: "Call the bank is due today 3:00 PM",
    });
  });

  it("says nothing about an item that was finished before it fired", async () => {
    const hits = pushService();
    const { maya, home, itemId } = await reminded();
    await run(maya, home, command({ type: "item.complete", payload: { itemId, on: "2027-01-04" } }));
    await goTo(maya, "2027-01-04T19:30:00Z");
    expect(hits).toEqual([]);
  });

  it("says what the room says now, not what it said when the reminder was set", async () => {
    const hits = pushService();
    const { maya, home, mine, itemId } = await reminded();
    await run(
      maya,
      home,
      command({ type: "item.edit", payload: { itemId, title: "Call the dentist" } } as never),
    );
    await goTo(maya, "2027-01-04T19:30:00Z");
    expect(await said(mine, hits[0]!)).toMatchObject({ body: "Call the dentist is due today 3:00 PM" });
  });

  it("is dropped, as in the app, when it is found more than an hour late", async () => {
    const hits = pushService();
    const { maya } = await reminded();
    await goTo(maya, "2027-01-04T21:45:00Z");
    expect(hits).toEqual([]);
  });

  it("is not told to a person whose item it isn't (the room answers only for their own)", async () => {
    const maya = await person("maya");
    const jordan = await person("jordan");
    const home = await spaceOf(maya);
    await join(maya.client, jordan.client, home);
    const [shared, secret, habit] = [newId(), newId(), newId()];
    await run(
      maya,
      home,
      todo(shared),
      todo(secret, { visibility: "owner" }),
      todo(habit, { kind: "habit", dueOn: null, dueTime: null, timesPerWeek: 3 }),
    );
    const room = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(home));
    await runInDurableObject(room, async (r: SpaceRoom) => {
      expect(await r.reminderItem(maya.id, shared)).toMatchObject({ title: "Call the bank", open: true });
      expect(await r.reminderItem(maya.id, secret)).toMatchObject({ title: "Call the bank" });
      // Jordan sees one of them, and may not ask for either.
      for (const id of [shared, secret, habit, newId()])
        expect(await r.reminderItem(jordan.id, id)).toBeNull();
      expect(await r.reminderItem(maya.id, habit)).toBeNull();
      expect(await r.reminderItem(maya.id, newId())).toBeNull();
      expect(await r.reminderItem(newId(), shared)).toBeNull();
    });
  });
});

describe("what the push service answers", () => {
  it.each([404, 410])(
    "%i removes that browser and everything waiting for it, and only that one",
    async (status) => {
      const hits = pushService((url) => (url.includes("dead") ? status : 201));
      const { maya } = await reminded();
      const dead = await browser("https://fcm.googleapis.com/fcm/send/dead-");
      await subscribe(maya, dead);
      await goTo(maya, "2027-01-04T19:30:00Z");
      expect(to(hits, dead)).toHaveLength(1);
      const left = (await sql<{ endpoint: string }>(maya, "SELECT endpoint FROM push_subs")).map(
        (r) => r.endpoint,
      );
      expect(left).not.toContain(dead.endpoint);
      expect(left).toHaveLength(1);
      expect(await sql(maya, "SELECT * FROM push_jobs")).toEqual([]);
    },
  );

  it("is tried again after 30 seconds, 2 minutes and 10 minutes, then let go, and the browser stays", async () => {
    const hits = pushService(() => 503);
    const { maya, mine } = await reminded();
    const start = Date.parse("2027-01-04T19:30:00Z");
    await goTo(maya, start);
    expect(hits).toHaveLength(1);
    expect(await alarmAt(maya)).toBe(start + PUSH_RETRY_MS[0]!);
    await goTo(maya, start + 29_000);
    expect(hits).toHaveLength(1);
    await goTo(maya, start + 30_000);
    expect(hits).toHaveLength(2);
    expect(await alarmAt(maya)).toBe(start + 30_000 + PUSH_RETRY_MS[1]!);
    await goTo(maya, start + 30_000 + 120_000);
    expect(hits).toHaveLength(3);
    expect(await alarmAt(maya)).toBe(start + 150_000 + PUSH_RETRY_MS[2]!);
    await goTo(maya, start + 150_000 + 600_000);
    expect(hits).toHaveLength(4);
    // Over: nothing waits, no alarm is left, and later alarms send nothing.
    expect(await sql(maya, "SELECT * FROM push_jobs")).toEqual([]);
    // Only the reminder's own daily look is left.
    expect(await alarmAt(maya)).toBeGreaterThan(start + 3_600_000);
    await goTo(maya, start + 86_400_000);
    expect(hits).toHaveLength(4);
    expect((await sql(maya, "SELECT endpoint FROM push_subs")).map((r) => r.endpoint)).toEqual([
      mine.endpoint,
    ]);
  });

  it("keeps trying when the network is down, and delivers when it comes back", async () => {
    let up = false;
    const hits = pushService(() => (up ? 201 : "down"));
    const { maya, mine } = await reminded();
    const start = Date.parse("2027-01-04T19:30:00Z");
    await goTo(maya, start);
    up = true;
    await goTo(maya, start + 30_000);
    expect(hits).toHaveLength(2);
    expect(await said(mine, hits[1]!)).toMatchObject({ body: "Call the bank is due today 3:00 PM" });
    expect(await sql(maya, "SELECT * FROM push_jobs")).toEqual([]);
  });

  it.each([400, 401, 403, 413, 302, 307])(
    "%i is not tried again, and a redirect is never followed",
    async (status) => {
      const hits = pushService(() => status);
      const { maya } = await reminded();
      await goTo(maya, "2027-01-04T19:30:00Z");
      await goTo(maya, "2027-01-04T21:00:00Z");
      expect(hits).toHaveLength(1);
      expect(hits.every((h) => h.redirect === "manual")).toBe(true);
      expect(hits.every((h) => h.endpoint.startsWith("https://fcm.googleapis.com/"))).toBe(true);
      expect(await sql(maya, "SELECT * FROM push_jobs")).toEqual([]);
      expect(await sql(maya, "SELECT * FROM push_subs")).toHaveLength(1);
    },
  );

  describe("a browser that is refused for good", () => {
    const tell = (who: Person, n: number) =>
      runInDurableObject(who.hub, async (h) => {
        const { push } = h as unknown as { push: { send: (m: object, ttl: number) => Promise<void> } };
        await push.send(
          { k: "reminder", title: "Reminder", body: `n${n}`, tag: `t${n}`, spaceId: "x", itemId: `i${n}` },
          3600,
        );
      });

    it("is taken off after three refusals in a row, with what waits for it", async () => {
      pushService(() => 403);
      const { maya } = await reminded();
      for (const n of [1, 2]) {
        await tell(maya, n);
        await work(maya);
        expect(await sql(maya, "SELECT never FROM push_subs")).toEqual([{ never: n }]);
      }
      await tell(maya, 3);
      await work(maya);
      expect(await sql(maya, "SELECT * FROM push_subs")).toEqual([]);
      expect(await sql(maya, "SELECT * FROM push_jobs")).toEqual([]);
    });

    it("works on a hub whose browsers were saved before the count existed", async () => {
      pushService(() => 403);
      const { maya, mine } = await reminded();
      await runInDurableObject(maya.hub, (_h, state) => {
        const q = state.storage.sql;
        q.exec("ALTER TABLE push_subs DROP COLUMN never");
        (_h as unknown as { push: { tables(): void } }).push.tables();
      });
      expect(await sql(maya, "SELECT endpoint, never FROM push_subs")).toEqual([
        { endpoint: mine.endpoint, never: 0 },
      ]);
    });

    it("starts counting again after a success", async () => {
      let status = 400;
      pushService(() => status);
      const { maya } = await reminded();
      for (const n of [1, 2]) {
        await tell(maya, n);
        await work(maya);
      }
      status = 201;
      await tell(maya, 3);
      await work(maya);
      expect(await sql(maya, "SELECT never FROM push_subs")).toEqual([{ never: 0 }]);
      status = 307;
      for (const n of [4, 5]) {
        await tell(maya, n);
        await work(maya);
      }
      expect(await sql(maya, "SELECT never FROM push_subs")).toEqual([{ never: 2 }]);
    });

    it("is not counted for a service that is only down", async () => {
      pushService(() => 503);
      const { maya } = await reminded();
      for (const n of [1, 2, 3, 4]) {
        await tell(maya, n);
        await work(maya);
      }
      expect(await sql(maya, "SELECT never FROM push_subs")).toEqual([{ never: 0 }]);
    });
  });

  it("is not sent to a browser taken off while it waited", async () => {
    const hits = pushService(() => 503);
    const { maya, mine } = await reminded();
    const start = Date.parse("2027-01-04T19:30:00Z");
    await goTo(maya, start);
    await maya.client.post("/me/push/remove", { endpoint: mine.endpoint });
    expect(await sql(maya, "SELECT * FROM push_jobs")).toEqual([]);
    await goTo(maya, start + 600_000);
    expect(hits).toHaveLength(1);
  });

  it("never sends where the address stored points somewhere else, even if it got in", async () => {
    const hits = pushService();
    const { maya, mine } = await reminded();
    const evil = "https://fcm.googleapis.com.evil.com/fcm/send/x";
    await sql(maya, `UPDATE push_subs SET endpoint = '${evil}' WHERE endpoint = '${mine.endpoint}'`);
    await goTo(maya, "2027-01-04T19:30:00Z");
    expect(hits).toEqual([]);
    expect(await sql(maya, "SELECT * FROM push_jobs")).toEqual([]);
  });

  it("logs nothing about the message, the address or the keys", async () => {
    const logged: string[] = [];
    for (const m of ["log", "error", "warn", "info", "debug"] as const)
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(JSON.stringify(a)));
    pushService(() => 503);
    const { maya, mine } = await reminded({ title: "Secret errand" });
    const start = Date.parse("2027-01-04T19:30:00Z");
    await goTo(maya, start);
    await goTo(maya, start + 30_000);
    expect(logged.length).toBeGreaterThan(0);
    const all = logged.join("\n");
    for (const secret of [
      "Secret errand",
      mine.endpoint,
      mine.keys.p256dh,
      mine.keys.auth,
      "fcm.googleapis",
      "maya",
    ])
      expect(all).not.toContain(secret);
  });
});

describe("the hub's one alarm", () => {
  it("is set for whichever of a reminder and a waiting push comes first, and serves both", async () => {
    const hits = pushService((_u, n) => (n === 1 ? 503 : 201));
    const { maya, home, mine, phone, itemId } = await reminded();
    const second = newId();
    await run(maya, home, todo(second, { dueTime: "16:00" }));
    await phone.set(home, second, "at");
    const start = Date.parse("2027-01-04T19:30:00Z");
    await goTo(maya, start);
    expect(hits).toHaveLength(1);
    // The retry (30 seconds) comes before the second reminder (an hour later).
    expect(await alarmAt(maya)).toBe(start + 30_000);
    await goTo(maya, start + 30_000);
    expect(hits).toHaveLength(2);
    expect(await alarmAt(maya)).toBe(Date.parse("2027-01-04T21:00:00Z"));
    await goTo(maya, "2027-01-04T21:00:00Z");
    expect(hits).toHaveLength(3);
    const bodies = await Promise.all(hits.slice(1).map((h) => said(mine, h)));
    expect(bodies.map((b) => b.itemId).sort()).toEqual([itemId, second].sort());
  });

  it("still ends a password counter's window, and leaves no tables on it", async () => {
    const counter = env.USER_HUB.get(env.USER_HUB.idFromName(`signin:${newId()}`));
    expect(await counter.attempt()).toBe(0);
    await runInDurableObject(counter, (_h, s) => {
      expect(s.storage.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'push%'").toArray()).toEqual(
        [],
      );
    });
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
    expect(await runDurableObjectAlarm(counter)).toBe(true);
    await runInDurableObject(counter, (_h, s) => {
      expect(
        s.storage.sql
          .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_cf%'")
          .toArray(),
      ).toEqual([]);
    });
  });

  it("makes its new tables on a hub that already held reminders and no push tables", async () => {
    const hits = pushService();
    const { maya, mine } = await reminded();
    await runInDurableObject(maya.hub, (hub, s) => {
      for (const t of ["push_subs", "push_jobs", "push_asked"]) s.storage.sql.exec(`DROP TABLE ${t}`);
      (hub as unknown as { tablesMade: boolean }).tablesMade = false;
    });
    // Reminders go on as before, with nothing to push to yet.
    await goTo(maya, "2027-01-04T19:30:00Z");
    expect(hits).toEqual([]);
    const names = (
      await sql<{ name: string }>(maya, "SELECT name FROM sqlite_master WHERE name LIKE 'push%'")
    ).map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(["push_subs", "push_jobs", "push_asked"]));
    expect((await subscribe(maya, mine)).status).toBe(200);
  });
});

describe("a join request, pushed", () => {
  async function owned() {
    const maya = await person("maya");
    const home = await spaceOf(maya, "Builders");
    const mine = await browser();
    await subscribe(maya, mine);
    const { token } = (await (await maya.client.post(`/spaces/${home}/invites`)).json()) as { token: string };
    return { maya, home, mine, token };
  }

  it("tells the space's owner, with the space's name and no word about who", async () => {
    const hits = pushService();
    const { maya, home, mine, token } = await owned();
    const jordan = await person("jordan");
    await jordan.client.post(`/invites/${token}/accept`);
    await work(maya);
    expect(hits).toHaveLength(1);
    expect(await said(mine, hits[0]!)).toEqual({
      k: "request",
      title: "Join request",
      body: "Someone asks to join Builders",
      tag: `request:${home}`,
      spaceId: home,
    });
    expect(hits[0]!.headers.urgency).toBe("normal");
    expect(maya.id).not.toBe(jordan.id);
  });

  it("goes to nobody but the owner: not the asker, not a supporter, not another owner", async () => {
    const hits = pushService();
    const { maya, home, mine, token } = await owned();
    const sam = await person("sam");
    const samBrowser = await browser();
    await subscribe(sam, samBrowser);
    await join(maya.client, sam.client, home);
    await work(maya);
    // Sam's request was told an hour ago, as far as the hub is concerned.
    vi.setSystemTime(Date.now() + REQUEST_AGAIN_MS + 1000);
    hits.length = 0;
    const jordan = await person("jordan");
    const jordanBrowser = await browser();
    await subscribe(jordan, jordanBrowser);
    // Sam owns a space of their own and has a browser too.
    await spaceOf(sam, "Sam's");
    await jordan.client.post(`/invites/${token}/accept`);
    await work(maya);
    expect(hits.map((h) => h.endpoint)).toEqual([mine.endpoint]);
  });

  it("is told once an hour for a space, however often someone asks", async () => {
    const hits = pushService();
    const { maya, mine, token } = await owned();
    const jordan = await person("jordan");
    const priya = await person("priya");
    await jordan.client.post(`/invites/${token}/accept`);
    await jordan.client.post(`/invites/${token}/accept`);
    await priya.client.post(`/invites/${token}/accept`);
    await work(maya);
    expect(to(hits, mine)).toHaveLength(1);
    vi.setSystemTime(Date.now() + REQUEST_AGAIN_MS + 1000);
    await jordan.client.post(`/invites/${token}/accept`);
    await work(maya);
    expect(to(hits, mine)).toHaveLength(2);
    expect(await sql(maya, "SELECT * FROM push_asked")).toHaveLength(1);
  });

  it("is not sent when the owner answers, only when somebody new asks", async () => {
    const hits = pushService();
    const { maya, home, token } = await owned();
    const jordan = await person("jordan");
    await jordan.client.post(`/invites/${token}/accept`);
    hits.length = 0;
    expect((await maya.client.post(`/spaces/${home}/requests/${jordan.id}/approve`)).status).toBe(200);
    expect(hits).toEqual([]);
  });

  it("does not wait for the push service, and a push that fails is no trouble for the person asking", async () => {
    // A service that takes three seconds to answer, and then refuses.
    const real = globalThis.fetch;
    let reached = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (!String(input).startsWith("https://fcm.googleapis.com/")) return real(input, init);
      reached++;
      await new Promise((r) => setTimeout(r, 3000));
      return new Response(null, { status: 503 });
    });
    const { token, maya } = await owned();
    const jordan = await person("jordan");
    const started = performance.now();
    const res = await jordan.client.post(`/invites/${token}/accept`);
    expect(res.status).toBe(200);
    expect(performance.now() - started).toBeLessThan(1500);
    // Queued, not sent, and an alarm that is due now will send it.
    expect(reached).toBe(0);
    expect(await sql(maya, "SELECT * FROM push_jobs")).toHaveLength(1);
    expect((await alarmAt(maya)) ?? Infinity).toBeLessThanOrEqual(Date.now());
  });

  it("holds an alarm for a message that is being sent, so an object evicted mid-send still tries again", async () => {
    const real = globalThis.fetch;
    let during: { alarm: number | null; at: number } | null = null;
    let peek: () => Promise<number | null> = async () => null;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      if (!String(input).startsWith("https://fcm.googleapis.com/")) return real(input, init);
      during = { alarm: await peek(), at: Date.now() };
      return new Response(null, { status: 201 });
    });
    const { token, maya } = await owned();
    const jordan = await person("jordan");
    await jordan.client.post(`/invites/${token}/accept`);
    await runInDurableObject(maya.hub, (_h, state) => {
      peek = () => state.storage.getAlarm();
    });
    await runDurableObjectAlarm(maya.hub);
    // While the request was out, the message was leased and an alarm waited for when the lease ends.
    expect(during).not.toBeNull();
    expect(during!.alarm).toBeGreaterThan(during!.at);
  });
});

describe("signing out, switching people and deleting an account", () => {
  it("taking a browser off stops everything for it, and touches nobody else's list", async () => {
    const hits = pushService();
    const { maya, mine, home } = await reminded();
    const jordan = await person("jordan");
    // The same browser signed in as someone else keeps its own list entry in that person's hub.
    await subscribe(jordan, mine);
    const res = await maya.client.post("/me/push/remove", { endpoint: mine.endpoint });
    expect(res.status).toBe(200);
    expect(await sql(maya, "SELECT * FROM push_subs")).toEqual([]);
    expect(await sql(jordan, "SELECT * FROM push_subs")).toHaveLength(1);
    await goTo(maya, "2027-01-04T19:30:00Z");
    expect(hits).toEqual([]);
    // Asking to remove an address that is not there, or nonsense, is fine.
    for (const body of [{ endpoint: "https://fcm.googleapis.com/x" }, { endpoint: 5 }, {}])
      expect((await maya.client.post("/me/push/remove", body)).status).toBe(200);
    expect(home).toBeTruthy();
  });

  it("a person who signs in later on the same browser is not told the earlier person's reminders", async () => {
    const hits = pushService();
    const { maya, mine } = await reminded();
    const jordan = await person("jordan");
    // Maya signs out: her list entry goes, then the browser makes a new address for Jordan.
    await maya.client.post("/me/push/remove", { endpoint: mine.endpoint });
    const fresh = await browser();
    await subscribe(jordan, fresh);
    await goTo(maya, "2027-01-04T19:30:00Z");
    expect(hits).toEqual([]);
  });

  it("deleting the account erases the browsers and what waits, ends the alarm and refuses new ones", async () => {
    const hits = pushService(() => 503);
    const { maya, mine } = await reminded();
    await goTo(maya, "2027-01-04T19:30:00Z");
    expect(await sql(maya, "SELECT * FROM push_jobs")).toHaveLength(1);
    const res = await maya.client.post("/api/auth/delete-user", { password: PASSWORD });
    expect(res.status).toBe(200);
    expect(await sql(maya, "SELECT * FROM push_subs")).toEqual([]);
    expect(await sql(maya, "SELECT * FROM push_jobs")).toEqual([]);
    expect(await sql(maya, "SELECT * FROM push_asked")).toEqual([]);
    expect(await sql(maya, "SELECT * FROM reminders")).toEqual([]);
    expect(await alarmAt(maya)).toBeNull();
    const before = hits.length;
    await goTo(maya, "2027-01-04T20:30:00Z");
    expect(hits).toHaveLength(before);
    await runInDurableObject(maya.hub, async (hub: UserHub) => {
      expect(await hub.pushSubscribe(mine.endpoint, mine.keys)).toBe(false);
    });
    expect(await sql(maya, "SELECT * FROM push_subs")).toEqual([]);
  });

  it("nobody can read another person's list, even by asking for the same address", async () => {
    const maya = await person("maya");
    const jordan = await person("jordan");
    const b = await browser();
    await subscribe(maya, b);
    const check = (who: Person) =>
      who.client
        .post("/me/push/check", { endpoint: b.endpoint })
        .then((r) => r.json() as Promise<{ on: boolean }>);
    expect(await check(maya)).toEqual({ on: true });
    expect(await check(jordan)).toEqual({ on: false });
    await jordan.client.post("/me/push/remove", { endpoint: b.endpoint });
    expect(await check(maya)).toEqual({ on: true });
  });
});

describe("the words of a reminder", () => {
  const now = Date.parse("2027-01-04T15:00:00Z"); // Monday 10:00 in New York
  const words = (over: object) =>
    reminderWords({ title: "Call the bank", dueOn: "2027-01-04", dueTime: "15:00", ...over }, NY, now);
  it.each([
    [{}, "Call the bank is due today 3:00 PM"],
    [{ dueTime: null }, "Call the bank is due today"],
    [{ dueOn: "2027-01-05", dueTime: "09:00" }, "Call the bank is due tomorrow 9:00 AM"],
    [{ dueOn: "2027-01-03", dueTime: "00:30" }, "Call the bank was due yesterday 12:30 AM"],
    [{ dueOn: "2027-01-07" }, "Call the bank is due Thu 3:00 PM"],
    [{ dueOn: "2027-02-14", dueTime: "12:00" }, "Call the bank is due Feb 14 12:00 PM"],
    [{ dueOn: null, dueTime: null }, "Call the bank"],
  ])("%j", (over, body) => expect(words(over).body).toBe(body));
  it("uses the person's zone for what today is, and cuts a long title", () => {
    // Already Tuesday in Tokyo.
    expect(reminderWords({ title: "x", dueOn: "2027-01-05", dueTime: null }, "Asia/Tokyo", now).body).toBe(
      "x is due today",
    );
    expect(reminderWords({ title: "x", dueOn: "2027-01-05", dueTime: null }, "Not/AZone", now).body).toBe(
      "x is due today",
    );
    const long = words({ title: "a".repeat(200) }).body;
    expect(long.startsWith(`${"a".repeat(79)}…`)).toBe(true);
    expect(words({}).title).toBe("Reminder");
  });
});
