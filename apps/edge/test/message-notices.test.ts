import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import type { InboxClientMessage } from "@buildpair/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  NEWS_AGAIN_MS,
  NEWS_WAIT_MS,
  type NewsRow,
  type NewsWords,
  newsMessage,
  whoWords,
} from "../src/news";
import { awayMessage } from "../src/notices";
import type { SpaceRoom } from "../src/space-room";
import type { UserHub } from "../src/user-hub";
import { encryptPush } from "../src/webpush";
import { askAndTell, type Client, command, join, signIn } from "./helpers";
import { receive, subscriber } from "./push-helpers";

const NY = "America/New_York";
// New York is UTC-5 here, so quiet hours (10 PM to 7 AM) are from 03:00Z until 12:00Z.
const DAY = "2027-01-04T15:00:00Z";
const NIGHT = "2027-01-05T04:00:00Z";
const MORNING = "2027-01-05T12:00:00Z";
const T0 = Date.parse(DAY);

type Person = { client: Client; id: string; name: string; hub: DurableObjectStub<UserHub> };
type Browser = Awaited<ReturnType<typeof subscriber>> & { endpoint: string };
type Said = { k: string; title: string; body: string; tag: string; spaceId: string };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DAY);
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function person(first: string): Promise<Person> {
  // The account's name is what comes before the @, and it is the name in a space.
  const name = `${first}-${newId().slice(-6)}`;
  const client = await signIn(`${name}@example.com`);
  const { id } = (await (await client.get("/me")).json()) as { id: string };
  return { client, id, name, hub: env.USER_HUB.get(env.USER_HUB.idFromName(id)) };
}
const spaceOf = async (owner: Person, name = "Life") =>
  ((await (await owner.client.post("/spaces", { name, purpose: "Testing" })).json()) as { id: string }).id;
const room = (spaceId: string) => env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));

async function subscribe(who: Person, zone: string | null = NY): Promise<Browser> {
  const b = { ...(await subscriber()), endpoint: `https://fcm.googleapis.com/fcm/send/${newId()}` };
  const res = await who.client.post("/me/push", {
    endpoint: b.endpoint,
    keys: b.keys,
    ...(zone ? { zone } : {}),
  });
  expect(res.status).toBe(200);
  return b;
}

/** A push service that takes everything, except that it answers 503 the next `fail` times for a browser. */
function pushService() {
  const service = {
    hits: [] as { endpoint: string; body: Uint8Array; status: number }[],
    fail: new Map<string, number>(),
  };
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (!String(input).startsWith("https://fcm.googleapis.com/")) return real(input, init);
    const left = service.fail.get(String(input)) ?? 0;
    if (left > 0) service.fail.set(String(input), left - 1);
    const status = left > 0 ? 503 : 201;
    service.hits.push({ endpoint: String(input), body: init?.body as Uint8Array, status });
    return new Response(null, { status });
  });
  /** What reached a browser. */
  const said = (b: Browser) =>
    Promise.all(
      service.hits
        .filter((h) => h.endpoint === b.endpoint && h.status === 201)
        .map(
          async (h) =>
            JSON.parse(new TextDecoder().decode(await receive(h.body, b.d, b.pub, b.auth))) as Said,
        ),
    );
  return Object.assign(service, { said });
}

const alarmAt = (who: Person) => runInDurableObject(who.hub, (_h, s) => s.storage.getAlarm());
async function work(who: Person) {
  for (let i = 0; i < 30; i++) {
    const at = await alarmAt(who);
    if (at === null || at > Date.now()) return;
    expect(await runDurableObjectAlarm(who.hub)).toBe(true);
  }
  throw new Error("the alarm keeps going off");
}
/** Move the clock and let everyone's hub do what is due. */
const goTo = async (at: string | number, ...people: Person[]) => {
  vi.setSystemTime(at);
  for (const p of people) await work(p);
};
const sql = <T extends Record<string, string | number | ArrayBuffer | null>>(who: Person, q: string) =>
  runInDurableObject(who.hub, (_h, s) => s.storage.sql.exec<T>(q).toArray());
const rows = (who: Person) =>
  sql<{ space_id: string; kind: string; since: number; newest: number }>(
    who,
    "SELECT space_id, kind, since, newest FROM notice_news ORDER BY space_id, kind",
  );

const run = (who: Person, spaceId: string, ...cmds: object[]) =>
  who.client.post(`/spaces/${spaceId}/commands`, { commands: cmds.map((c) => command(c as never)) });
/** Writes a line and waits until the room has told everyone's hub. */
async function say(who: Person, spaceId: string, body: string, wait: Person[] = []) {
  const messageId = newId();
  const res = await run(who, spaceId, { type: "message.send", payload: { messageId, body } });
  expect(((await res.json()) as { results: { ok: boolean }[] }).results[0]!.ok).toBe(true);
  await heard(wait, spaceId);
  return messageId;
}
/** The room pokes after it answers, so wait until each hub has the newest position. */
async function heard(people: Person[], spaceId: string) {
  const seq = await runInDurableObject(
    room(spaceId),
    (r) => (r as unknown as { load(): { seq: number } }).load().seq,
  );
  for (const p of people)
    await vi.waitFor(
      async () => {
        const [row] = await sql<{ newest: number }>(
          p,
          `SELECT max(newest) AS newest FROM notice_news WHERE space_id = '${spaceId}'`,
        );
        expect(row?.newest).toBe(seq);
      },
      { timeout: 5000 },
    );
}
/** Waits a moment for pokes that should change nothing. */
const settle = () => new Promise((r) => setTimeout(r, 150));

async function openInbox(client: Client) {
  const { ticket } = (await (await client.post("/me/ticket")).json()) as { ticket: string };
  const ws = (
    await SELF.fetch(`http://localhost:8787/me/ws?ticket=${ticket}`, { headers: { upgrade: "websocket" } })
  ).webSocket!;
  ws.accept();
  return { ws, send: (m: InboxClientMessage) => ws.send(JSON.stringify(m)) };
}
/** Read a space up to `seq` on another device, and wait until the hub has it. */
async function readOn(who: Person, spaceId: string, seq: number, t: "read" | "seen" = "read") {
  const inbox = await openInbox(who.client);
  if (t === "read") inbox.send({ t: "read", reads: { [spaceId]: seq } });
  else inbox.send({ t: "seen", spaces: { [spaceId]: seq } });
  const table = t === "read" ? "reads" : "seen";
  const key = t === "read" ? "space_id" : "k";
  const id = t === "read" ? spaceId : `s:${spaceId}`;
  await vi.waitFor(async () =>
    expect(
      await sql(
        who,
        `SELECT 1 FROM ${table} WHERE ${key} = '${id}' AND ${t === "read" ? "seq" : "n"} >= ${seq}`,
      ),
    ).toHaveLength(1),
  );
  inbox.ws.close();
}
const seqOf = (spaceId: string) =>
  runInDurableObject(room(spaceId), (r) => (r as unknown as { load(): { seq: number } }).load().seq);

const setNotices = (who: Person, change: object) =>
  who.client.post("/me/notifications", { set: change, zone: NY });

/** Maya owns Life, Jordan is in it, both have a browser. Joining comes first, so no join request is told. */
async function two() {
  const push = pushService();
  const maya = await person("maya");
  const jordan = await person("jordan");
  const home = await spaceOf(maya);
  await join(maya.client, jordan.client, home);
  const mine = await subscribe(maya);
  const his = await subscribe(jordan);
  return { push, maya, jordan, home, mine, his };
}
/** And Sam. */
async function three() {
  const push = pushService();
  const maya = await person("maya");
  const jordan = await person("jordan");
  const sam = await person("sam");
  const home = await spaceOf(maya);
  await join(maya.client, jordan.client, home);
  await join(maya.client, sam.client, home);
  const mine = await subscribe(maya);
  const his = await subscribe(jordan);
  const hers = await subscribe(sam);
  return { push, maya, jordan, sam, home, mine, his, hers };
}

describe("one message", () => {
  it("is told a short moment later to the others, with who, where and what, and never to its writer", async () => {
    const { push, maya, jordan, home, mine, his } = await two();
    await say(jordan, home, "Go go go", [maya]);
    expect(await alarmAt(maya)).toBe(T0 + NEWS_WAIT_MS);
    await goTo(T0 + NEWS_WAIT_MS - 1, maya, jordan);
    expect(push.hits).toEqual([]);
    await goTo(T0 + NEWS_WAIT_MS, maya, jordan);
    expect(await push.said(mine)).toEqual([
      {
        k: "message",
        title: `${jordan.name} in Life`,
        body: "Go go go",
        tag: `messages:${home}`,
        spaceId: home,
      },
    ]);
    expect(await push.said(his)).toEqual([]);
    expect(await rows(jordan)).toEqual([]);
  });

  it("keeps no text, title or name in the hub, only the space, positions and times", async () => {
    const { maya, jordan, home } = await two();
    await say(jordan, home, "Secret plans", [maya]);
    const cols = await sql<{ name: string }>(maya, "SELECT name FROM pragma_table_info('notice_news')");
    expect(cols.map((c) => c.name)).toEqual([
      "space_id",
      "kind",
      "since",
      "newest",
      "next_at",
      "told_at",
      "held",
      "tries",
      "told_to",
    ]);
    const all = JSON.stringify(await sql(maya, "SELECT * FROM notice_news"));
    expect(all).not.toContain("Secret");
    expect(all).not.toContain(jordan.name);
    expect(all).not.toContain("Life");
  });

  it("is not told when it was read on any device in the meantime", async () => {
    const { push, maya, jordan, home } = await two();
    await say(jordan, home, "Go go go", [maya]);
    await readOn(maya, home, await seqOf(home));
    await goTo(T0 + 5 * 60_000, maya);
    expect(push.hits).toEqual([]);
  });

  it("cuts long text, and says in plain words what a sticker, a reflection and a nudge are", async () => {
    const { push, maya, jordan, home, mine } = await two();
    await say(jordan, home, "a".repeat(400), [maya]);
    await goTo(T0 + NEWS_WAIT_MS, maya);
    await readOn(maya, home, await seqOf(home));
    const kinds = [
      { type: "sticker.send", payload: { messageId: newId(), sticker: "proud" } },
      {
        type: "reflection.post",
        payload: { messageId: newId(), wins: "Private win", blockers: "", next: "" },
      },
      { type: "nudge.send", payload: { messageId: newId(), targetId: maya.id } },
    ];
    let at = T0 + NEWS_WAIT_MS;
    for (const c of kinds) {
      await run(jordan, home, c);
      await heard([maya], home);
      at += NEWS_AGAIN_MS;
      await goTo(at, maya);
      await readOn(maya, home, await seqOf(home));
    }
    const said = await push.said(mine);
    expect(said.map((s) => s.body)).toEqual([
      `${"a".repeat(139)}…`,
      "Sent the sticker Proud of you",
      "Shared a weekly reflection",
      "Nudged you 👋",
    ]);
  });
});

describe("several", () => {
  it("replace the one that is there, at most once a minute, with who and how many, and reading starts again", async () => {
    const { push, maya, jordan, sam, home, mine } = await three();
    await say(jordan, home, "One", [maya]);
    await goTo(T0 + NEWS_WAIT_MS, maya);
    vi.setSystemTime(T0 + 20_000);
    await say(sam, home, "Two", [maya]);
    vi.setSystemTime(T0 + 25_000);
    await say(jordan, home, "Three", [maya]);
    // Once a minute: not 15 seconds after the second, but a minute after the first was told.
    await goTo(T0 + NEWS_WAIT_MS + NEWS_AGAIN_MS - 1, maya);
    expect(push.hits).toHaveLength(1);
    await goTo(T0 + NEWS_WAIT_MS + NEWS_AGAIN_MS, maya);
    const said = await push.said(mine);
    expect(said.at(-1)).toEqual({
      k: "message",
      title: `${jordan.name} and ${sam.name} in Life`,
      body: "3 new messages",
      tag: `messages:${home}`,
      spaceId: home,
    });
    // Reading starts the count again.
    await readOn(maya, home, await seqOf(home));
    vi.setSystemTime(T0 + 10 * 60_000);
    await say(sam, home, "Four", [maya]);
    await goTo(T0 + 10 * 60_000 + NEWS_WAIT_MS, maya);
    expect((await push.said(mine)).at(-1)).toMatchObject({ title: `${sam.name} in Life`, body: "Four" });
  });

  it("a busy chat makes a bounded number of pushes and room questions, and the last message is never left out", async () => {
    const { push, maya, jordan, sam, home, mine } = await three();
    const asked = vi.fn();
    const real = env.SPACE_ROOM;
    // Count what the hubs ask the room, and answer as it does.
    const ask = real.get.bind(real);
    vi.spyOn(real, "get").mockImplementation((id) => {
      const stub = ask(id);
      return Object.defineProperty(stub, "newsFor", {
        value: (...a: Parameters<typeof stub.newsFor>) => {
          asked();
          return ask(id).newsFor(...a);
        },
      });
    });
    for (let i = 0; i < 30; i++) {
      vi.setSystemTime(T0 + i * 4000);
      await say(i % 2 ? jordan : sam, home, `Line ${i}`, [maya]);
      await work(maya);
    }
    await goTo(T0 + 10 * 60_000, maya);
    const said = await push.said(mine);
    expect(said.length).toBeLessThanOrEqual(3);
    expect(said.at(-1)).toMatchObject({
      title: `${jordan.name} and ${sam.name} in Life`,
      body: "30 new messages",
    });
    // Each is looked at once, and worded again when it is sent.
    expect(asked.mock.calls.length).toBeLessThanOrEqual(2 * 3);
    // Nothing more once all is told.
    await goTo(T0 + 30 * 60_000, maya);
    expect(await push.said(mine)).toHaveLength(said.length);
    expect(await alarmAt(maya)).toBeNull();
  });
});

describe("a message that comes while the room is asked", () => {
  it("is told a minute later, so the last message is never left out", async () => {
    const { push, maya, jordan, home, mine } = await two();
    await say(jordan, home, "First", [maya]);
    const real = env.SPACE_ROOM;
    const get = real.get.bind(real);
    let once = true;
    vi.spyOn(real, "get").mockImplementation((id) => {
      const stub = get(id);
      return Object.defineProperty(stub, "newsFor", {
        value: async (...a: Parameters<typeof stub.newsFor>) => {
          const answer = await get(id).newsFor(...a);
          if (once) {
            once = false;
            // Stored in the room now. Its poke reaches the hub while it is still busy telling the first.
            await say(jordan, home, "Second");
          }
          return answer;
        },
      });
    });
    await goTo(T0 + NEWS_WAIT_MS, maya);
    await heard([maya], home);
    expect(await push.said(mine)).toEqual([expect.objectContaining({ body: "First" })]);
    await goTo(T0 + NEWS_WAIT_MS + NEWS_AGAIN_MS, maya);
    expect((await push.said(mine)).at(-1)).toMatchObject({ body: "2 new messages" });
  });
});

describe("who is told", () => {
  it("nobody about their own lines, the lines the app writes, or a nudge to someone else", async () => {
    const { push, maya, jordan, sam, home, mine, hers } = await three();
    const itemId = newId();
    await run(maya, home, { type: "item.create", payload: { itemId, kind: "todo", title: "Ship" } });
    await run(maya, home, { type: "item.complete", payload: { itemId, on: "2027-01-04" } });
    await run(jordan, home, { type: "nudge.send", payload: { messageId: newId(), targetId: sam.id } });
    await say(maya, home, "Mine", []);
    await heard([sam], home);
    await goTo(T0 + 5 * 60_000, maya, sam);
    expect(await push.said(mine)).toEqual([]);
    // Sam is told of the nudge and of Maya's line, as two new messages.
    expect(await push.said(hers)).toEqual([
      expect.objectContaining({ title: `${maya.name} and ${jordan.name} in Life`, body: "2 new messages" }),
    ]);
  });

  it("nobody about an update on an item that went private before it was told", async () => {
    const { push, maya, jordan, home } = await two();
    const itemId = newId();
    await run(jordan, home, { type: "item.create", payload: { itemId, kind: "todo", title: "Mine alone" } });
    await run(jordan, home, { type: "item.update", payload: { itemId, body: "Halfway" } });
    await heard([maya], home);
    await run(jordan, home, { type: "item.visibility", payload: { itemId, visibility: "owner" } });
    await goTo(T0 + 5 * 60_000, maya);
    expect(push.hits).toEqual([]);
  });

  it("nobody about a line taken away before it was told", async () => {
    const { push, maya, jordan, home } = await two();
    const messageId = newId();
    await run(jordan, home, { type: "nudge.send", payload: { messageId, targetId: maya.id } });
    await heard([maya], home);
    await run(jordan, home, { type: "nudge.undo", payload: { messageId } });
    await goTo(T0 + 5 * 60_000, maya);
    expect(push.hits).toEqual([]);
  });

  it("nothing from someone they blocked, also when they block them while it waits", async () => {
    const { push, maya, jordan, sam, home, mine } = await three();
    await say(jordan, home, "Hello", [maya]);
    expect((await maya.client.post("/me/blocks", { userId: jordan.id })).status).toBe(200);
    await goTo(T0 + 5 * 60_000, maya);
    expect(push.hits.filter((h) => h.endpoint === mine.endpoint)).toEqual([]);
    vi.setSystemTime(T0 + 10 * 60_000);
    await say(jordan, home, "Again", [maya]);
    await say(sam, home, "Hi", [maya]);
    await goTo(T0 + 20 * 60_000, maya);
    expect(await push.said(mine)).toEqual([
      expect.objectContaining({ title: `${sam.name} in Life`, body: "Hi" }),
    ]);
  });

  it("nobody who left, or about a space archived meanwhile", async () => {
    const { push, maya, jordan, sam, home, hers } = await three();
    await say(jordan, home, "Hello", [sam, maya]);
    expect((await sam.client.post(`/spaces/${home}/members/${sam.id}/remove`)).status).toBe(200);
    await run(maya, home, { type: "space.archive", payload: { archived: true } });
    await goTo(T0 + 5 * 60_000, maya, sam);
    expect(push.hits).toEqual([]);
    expect(await push.said(hers)).toEqual([]);
    expect(await rows(sam)).toEqual([]);
  });

  it("nobody about a muted space, or when messages are switched off", async () => {
    const { push, maya, jordan, home } = await two();
    expect((await maya.client.post("/me/notifications/mute", { spaceId: home, muted: true })).status).toBe(
      200,
    );
    await run(jordan, home, { type: "message.send", payload: { messageId: newId(), body: "Muted" } });
    await settle();
    await goTo(T0 + 5 * 60_000, maya);
    expect(push.hits).toEqual([]);
    await maya.client.post("/me/notifications/mute", { spaceId: home, muted: false });
    expect((await setNotices(maya, { messages: false })).status).toBe(200);
    await run(jordan, home, { type: "message.send", payload: { messageId: newId(), body: "Off" } });
    await settle();
    await goTo(T0 + 10 * 60_000, maya);
    expect(push.hits).toEqual([]);
    expect(await rows(maya)).toEqual([]);
  });
});

describe("what came before", () => {
  it("a message sent before notifications were turned on, or before messages were, is never told", async () => {
    const push = pushService();
    const maya = await person("maya");
    const jordan = await person("jordan");
    const home = await spaceOf(maya);
    await join(maya.client, jordan.client, home);
    await run(jordan, home, { type: "message.send", payload: { messageId: newId(), body: "Before" } });
    await settle();
    const mine = await subscribe(maya);
    await goTo(T0 + 5 * 60_000, maya);
    expect(push.hits).toEqual([]);
    await say(jordan, home, "After", [maya]);
    await goTo(T0 + 10 * 60_000, maya);
    expect(await push.said(mine)).toEqual([
      expect.objectContaining({ title: `${jordan.name} in Life`, body: "After" }),
    ]);

    // Off, a line comes, and on again before its moment: that line is not told.
    await readOn(maya, home, await seqOf(home));
    vi.setSystemTime(T0 + 20 * 60_000);
    await say(jordan, home, "Waits", [maya]);
    await setNotices(maya, { messages: false });
    await setNotices(maya, { messages: true });
    await goTo(T0 + 30 * 60_000, maya);
    expect(await push.said(mine)).toHaveLength(1);
  });

  it("news from a room that doesn't say what it is (an older room) tells nothing", async () => {
    const { push, maya, home } = await two();
    await maya.hub.poke(home, 99, false);
    await goTo(T0 + 5 * 60_000, maya);
    expect(await rows(maya)).toEqual([]);
    expect(push.hits).toEqual([]);
  });
});

describe("high fives and reactions", () => {
  async function reacted() {
    const t = await three();
    const line = await say(t.maya, t.home, "Shipped it", []);
    await heard([t.jordan], t.home);
    return { ...t, line };
  }
  const react = (who: Person, home: string, messageId: string, emoji = "🔥") =>
    run(who, home, { type: "reaction.toggle", payload: { messageId, emoji } });

  it("are off at first", async () => {
    const { push, maya, jordan, home, line, mine } = await reacted();
    await react(jordan, home, line);
    await settle();
    await goTo(T0 + 5 * 60_000, maya, jordan);
    expect(await push.said(mine)).toEqual([]);
  });

  it("go to the writer only, grouped by who and which emoji, and one taken back is not told", async () => {
    const { push, maya, jordan, sam, home, line, mine, his, hers } = await reacted();
    await setNotices(maya, { highFives: true });
    await setNotices(jordan, { highFives: true });
    await react(sam, home, line, "🙌");
    await react(sam, home, line, "🙌");
    await react(jordan, home, line);
    await react(sam, home, line);
    await heard([maya], home);
    await goTo(T0 + 5 * 60_000, maya, jordan, sam);
    expect(await push.said(mine)).toEqual([
      {
        k: "reaction",
        title: "Life",
        body: `${sam.name} and ${jordan.name} reacted 🔥`,
        tag: `reactions:${home}`,
        spaceId: home,
      },
    ]);
    // Jordan's line got no reaction, and Jordan's own reaction is no news to him.
    expect((await push.said(his)).filter((s) => s.k === "reaction")).toEqual([]);
    expect((await push.said(hers)).filter((s) => s.k === "reaction")).toEqual([]);
  });

  it("on a finished item go to its owner, and wait in quiet hours", async () => {
    const { push, maya, jordan, home, mine } = await two();
    await setNotices(maya, { highFives: true, quiet: true });
    const itemId = newId();
    await run(maya, home, { type: "item.create", payload: { itemId, kind: "todo", title: "Ship" } });
    await run(maya, home, { type: "item.complete", payload: { itemId, on: "2027-01-04" } });
    const line = await runInDurableObject(
      room(home),
      (r) =>
        (r as unknown as { load(): { messages: { id: string; kind: string }[] } })
          .load()
          .messages.find((m) => m.kind === "completion")!.id,
    );
    vi.setSystemTime(NIGHT);
    await react(jordan, home, line, "🙌");
    await heard([maya], home);
    await goTo(Date.parse(NIGHT) + 60 * 60_000, maya);
    expect(push.hits).toEqual([]);
    await goTo(MORNING, maya);
    expect(await push.said(mine)).toEqual([
      expect.objectContaining({ k: "reaction", body: `${jordan.name} reacted 🙌` }),
    ]);
  });
});

describe("after quiet hours", () => {
  it("what still waits comes as one, over spaces and with requests, and what was read meanwhile is not counted", async () => {
    const push = pushService();
    const maya = await person("maya");
    const jordan = await person("jordan");
    const home = await spaceOf(maya);
    const pool = await spaceOf(maya, "Tidepool");
    const third = await spaceOf(maya, "Garden");
    for (const id of [home, pool, third]) await join(maya.client, jordan.client, id);
    const mine = await subscribe(maya);
    await setNotices(maya, { quiet: true });
    const { token } = (await (await maya.client.post(`/spaces/${home}/invites`)).json()) as { token: string };
    vi.setSystemTime(NIGHT);
    for (let i = 0; i < 4; i++) await say(jordan, home, `Night ${i}`, [maya]);
    for (let i = 0; i < 3; i++) await say(jordan, pool, `Pool ${i}`, [maya]);
    await say(jordan, third, "Read later", [maya]);
    const stranger = await person("sam");
    await askAndTell(home, () => stranger.client.post(`/invites/${token}/accept`));
    await goTo(Date.parse(NIGHT) + 60 * 60_000, maya);
    expect(push.hits).toEqual([]);
    // Read in the night on a phone with notifications off.
    await readOn(maya, third, await seqOf(third));
    await goTo(MORNING, maya);
    expect(await push.said(mine)).toEqual([
      {
        k: "summary",
        title: "While you were away",
        body: "7 new messages in Life and Tidepool and 1 join request",
        tag: "summary",
        spaceId: home,
      },
    ]);
    // Told once.
    await goTo(Date.parse(MORNING) + 10 * 60_000, maya);
    expect(push.hits).toHaveLength(1);
  });

  it("are not held up by the hour that join requests wait, nor hold them up", async () => {
    const { push, maya, jordan, home, mine } = await two();
    const { token } = (await (await maya.client.post(`/spaces/${home}/invites`)).json()) as { token: string };
    // Quiet hours still off: a request is told half an hour before they would end, and starts its hour.
    vi.setSystemTime(Date.parse(MORNING) - 30 * 60_000);
    const sam = await person("sam");
    await askAndTell(home, () => sam.client.post(`/invites/${token}/accept`));
    await work(maya);
    expect(await push.said(mine)).toEqual([expect.objectContaining({ k: "request" })]);
    await setNotices(maya, { quiet: true });
    // In quiet hours, a message and a second request.
    vi.setSystemTime(Date.parse(MORNING) - 20 * 60_000);
    await say(jordan, home, "Early", [maya]);
    const kim = await person("kim");
    await askAndTell(home, () => kim.client.post(`/invites/${token}/accept`));
    // Looked at in quiet hours: both wait.
    await goTo(Date.parse(MORNING) - 5 * 60_000, maya);
    expect(await push.said(mine)).toHaveLength(1);
    await goTo(MORNING, maya);
    expect((await push.said(mine)).slice(1)).toEqual([
      expect.objectContaining({ k: "message", body: "Early" }),
    ]);
    // The request comes when its hour is over.
    await goTo(Date.parse(MORNING) + 30 * 60_000, maya);
    expect((await push.said(mine)).slice(2)).toEqual([expect.objectContaining({ k: "request" })]);
  });
});

describe("when something fails", () => {
  it("sending never fails or waits because a hub does", async () => {
    const { maya, jordan, home } = await two();
    const real = env.USER_HUB;
    Object.defineProperty(env, "USER_HUB", {
      configurable: true,
      value: {
        idFromName: (n: string) => real.idFromName(n),
        get: () => ({ poke: () => new Promise(() => undefined) }),
      },
    });
    try {
      const res = await run(jordan, home, {
        type: "message.send",
        payload: { messageId: newId(), body: "Still" },
      });
      expect(((await res.json()) as { results: { ok: boolean }[] }).results[0]!.ok).toBe(true);
    } finally {
      Object.defineProperty(env, "USER_HUB", { configurable: true, value: real });
    }
    expect(maya).toBeDefined();
  });

  it("a room that can't be asked is asked again later, and nothing about anyone is logged", async () => {
    const { push, maya, jordan, home, mine } = await two();
    await say(jordan, home, "Patience", [maya]);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const real = env.SPACE_ROOM;
    const broken = vi
      .spyOn(real, "get")
      .mockImplementation(
        () => ({ newsFor: () => Promise.reject(new Error(`boom for ${maya.id} Patience`)) }) as never,
      );
    await goTo(T0 + NEWS_WAIT_MS, maya);
    expect(push.hits).toEqual([]);
    const said = logged.mock.calls
      .flat()
      .map((a) => (a instanceof Error ? `${a.stack} ${a.message}` : JSON.stringify(a)));
    expect(said.join()).toContain("message notice could not be asked");
    expect(said.join()).not.toContain(maya.id);
    expect(said.join()).not.toContain("Patience");
    broken.mockRestore();
    await goTo(T0 + NEWS_WAIT_MS + 15_000, maya);
    expect(await push.said(mine)).toEqual([expect.objectContaining({ body: "Patience" })]);
  });

  it("keeps all it needs in storage, and a look that stopped halfway is tried again once, not twice", async () => {
    const { push, maya, jordan, home, mine } = await two();
    await say(jordan, home, "Once", [maya]);
    vi.setSystemTime(T0 + NEWS_WAIT_MS);
    // The hub stops while the room is asked: its alarm is already set for a later look.
    await runInDurableObject(maya.hub, async (hub, state) => {
      const news = (hub as unknown as { news: { run(now: number): Promise<void> } }).news;
      const real = env.SPACE_ROOM;
      const stop = vi
        .spyOn(real, "get")
        .mockImplementation(() => ({ newsFor: () => new Promise(() => undefined) }) as never);
      void news.run(Date.now());
      await new Promise((r) => setTimeout(r, 50));
      expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now());
      stop.mockRestore();
    });
    await goTo(T0 + 5 * 60_000, maya);
    expect(await push.said(mine)).toEqual([expect.objectContaining({ body: "Once" })]);
  });
});

describe("the room", () => {
  it("answers nothing for someone who is not a member, and never another person's private line", async () => {
    const { maya, jordan, home } = await two();
    const itemId = newId();
    await run(jordan, home, { type: "item.create", payload: { itemId, kind: "todo", title: "Hidden" } });
    await run(jordan, home, { type: "item.update", payload: { itemId, body: "Hidden note" } });
    await run(jordan, home, { type: "item.visibility", payload: { itemId, visibility: "owner" } });
    const r = room(home) as unknown as DurableObjectStub<SpaceRoom>;
    expect(await r.newsFor("someone-else", "messages", 0, 1000, [])).toBeNull();
    expect(await r.newsFor(maya.id, "messages", 0, 1000, [])).toEqual({
      space: "Life",
      count: 0,
      names: [],
      others: 0,
    });
    expect(JSON.stringify(await r.newsFor(jordan.id, "messages", 0, 1000, []))).not.toContain("Hidden");
  });
});

describe("the words", () => {
  const w = (over: Partial<NewsWords>): NewsWords => ({
    space: "Life",
    count: 1,
    names: ["Jordan"],
    others: 0,
    ...over,
  });
  it("name one, two, or the newest and how many others", () => {
    expect(whoWords(["Jordan"], 0)).toBe("Jordan");
    expect(whoWords(["Jordan", "Sam"], 0)).toBe("Jordan and Sam");
    expect(whoWords(["Jordan", "Sam"], 1)).toBe("Jordan and 2 others");
    expect(newsMessage("messages", "s1", w({ count: 5, names: ["Jordan", "Sam"], others: 1 }))).toMatchObject(
      {
        title: "Jordan and 2 others in Life",
        body: "5 new messages",
      },
    );
    expect(
      newsMessage("highFives", "s1", w({ count: 5, names: ["Alex", "Sam"], others: 3, emoji: ["🔥"] })),
    ).toMatchObject({
      title: "Life",
      body: "Alex and 4 others reacted 🔥",
    });
  });

  it("say nothing when nothing is left", () => {
    expect(newsMessage("messages", "s1", w({ count: 0, names: [] }))).toBeNull();
  });

  it("cut a long name and space", () => {
    const long = "n".repeat(100);
    const said = newsMessage("messages", "s1", w({ names: [long], space: long, text: "Hi" }))!;
    expect(said.title.length).toBeLessThan(130);
    expect(said.title).toContain("…");
  });

  it("after quiet hours count over spaces, with reactions, requests and invitations", () => {
    const row = (space_id: string, kind: "messages" | "highFives") => ({ space_id, kind }) as NewsRow;
    const told = [
      { row: row("a", "messages"), words: w({ space: "Life", count: 3 }) },
      { row: row("b", "messages"), words: w({ space: "Tidepool", count: 2 }) },
      { row: row("c", "messages"), words: w({ space: "Garden", count: 2 }) },
      { row: row("a", "highFives"), words: w({ count: 2, emoji: ["🔥"] }) },
    ];
    const waiting = [
      { what: "request" as const, spaceId: "a", name: "Life", n: 1 },
      { what: "invitation" as const, spaceId: "d", name: "Pond", n: 1 },
    ];
    expect(awayMessage(waiting, told)).toEqual({
      k: "summary",
      title: "While you were away",
      body: "7 new messages in 3 spaces, 2 reactions, 1 join request and 1 invitation",
      tag: "summary",
      spaceId: "a",
    });
    // One space alone is told as by day.
    expect(awayMessage([], told.slice(0, 1))).toMatchObject({ k: "message", tag: "messages:a" });
    // Requests alone, as before.
    expect(awayMessage(waiting.slice(0, 1), [])).toMatchObject({ k: "request" });
  });
});

describe("a notification that could not be delivered", () => {
  /** Jordan writes to Sam, who has two browsers. The first one's push service answers 503 once. */
  async function failedOnce(line: "text" | "update" = "text") {
    const t = await three();
    const other = await subscribe(t.sam);
    t.push.fail.set(t.hers.endpoint, 1);
    const itemId = newId();
    if (line === "update") {
      await run(t.jordan, t.home, {
        type: "item.create",
        payload: { itemId, kind: "todo", title: "Fake task" },
      });
      await run(t.jordan, t.home, { type: "item.update", payload: { itemId, body: "Hello" } });
    } else
      await run(t.jordan, t.home, { type: "message.send", payload: { messageId: newId(), body: "Hello" } });
    await heard([t.sam], t.home);
    await goTo(T0 + NEWS_WAIT_MS, t.sam);
    expect(t.push.hits.filter((h) => h.endpoint === t.hers.endpoint).map((h) => h.status)).toEqual([503]);
    expect(await t.push.said(other)).toHaveLength(1);
    return { ...t, other, itemId };
  }

  it("is tried again with words asked anew, and the browser that had it is not told again", async () => {
    const { push, sam, maya, hers, other } = await failedOnce();
    await goTo(T0 + 15 * 60_000, sam, maya);
    expect(await push.said(hers)).toEqual([expect.objectContaining({ body: "Hello" })]);
    expect(await push.said(other)).toHaveLength(1);
    // Nothing readable waited for the retry.
    expect(JSON.stringify(await sql(sam, "SELECT * FROM push_jobs"))).not.toContain("Hello");
  });

  const changes: [
    string,
    (t: Awaited<ReturnType<typeof failedOnce>>) => Promise<unknown>,
    ("update" | "text")?,
  ][] = [
    ["it was read on another device", async (t) => readOn(t.sam, t.home, await seqOf(t.home))],
    [
      "the space was muted",
      (t) => t.sam.client.post("/me/notifications/mute", { spaceId: t.home, muted: true }),
    ],
    ["messages were switched off", (t) => setNotices(t.sam, { messages: false })],
    ["quiet hours began", (t) => setNotices(t.sam, { quiet: true, from: "09:00", until: "11:00" })],
    ["the writer was blocked", (t) => t.sam.client.post("/me/blocks", { userId: t.jordan.id })],
    ["they left", (t) => t.sam.client.post(`/spaces/${t.home}/members/${t.sam.id}/remove`)],
    [
      "the space was archived",
      (t) => run(t.maya, t.home, { type: "space.archive", payload: { archived: true } }),
    ],
    [
      "the line was taken away (its item went private)",
      (t) =>
        run(t.jordan, t.home, {
          type: "item.visibility",
          payload: { itemId: t.itemId, visibility: "owner" },
        }),
      "update",
    ],
  ];
  it.each(changes)("is not sent again when %s meanwhile", async (_what, change, line) => {
    const t = await failedOnce(line);
    await change(t);
    await settle();
    await goTo(T0 + 15 * 60_000, t.sam, t.maya);
    expect(await t.push.said(t.hers)).toEqual([]);
    expect(await t.push.said(t.other)).toHaveLength(1);
  });

  it("after quiet hours is not sent again once it was read meanwhile", async () => {
    const { push, maya, jordan, home, mine } = await two();
    const other = await subscribe(maya);
    await setNotices(maya, { quiet: true });
    vi.setSystemTime(NIGHT);
    await say(jordan, home, "Night one", [maya]);
    const pool = await spaceOf(maya, "Tidepool");
    await join(maya.client, jordan.client, pool);
    await say(jordan, pool, "Night two", [maya]);
    await goTo(Date.parse(NIGHT) + 60 * 60_000, maya);
    expect(push.hits).toEqual([]);
    push.fail.set(mine.endpoint, 1);
    await goTo(MORNING, maya);
    expect(await push.said(other)).toEqual([expect.objectContaining({ title: "While you were away" })]);
    await readOn(maya, home, await seqOf(home));
    await readOn(maya, pool, await seqOf(pool));
    await goTo(Date.parse(MORNING) + 15 * 60_000, maya);
    expect(await push.said(mine)).toEqual([]);
    expect(await push.said(other)).toHaveLength(1);
  });

  it.each([true, false])(
    "after quiet hours leaves out a space that was told further since (the other space read: %s)",
    async (read) => {
      const { push, maya, jordan, home, mine } = await two();
      await setNotices(maya, { quiet: true });
      vi.setSystemTime(NIGHT);
      const pool = await spaceOf(maya, "Tidepool");
      await join(maya.client, jordan.client, pool);
      await say(jordan, home, "Night one", [maya]);
      await say(jordan, pool, "Night two", [maya]);
      await goTo(Date.parse(NIGHT) + 60 * 60_000, maya);
      const morning = Date.parse(MORNING);
      push.fail.set(mine.endpoint, 2);
      await goTo(morning, maya);
      vi.setSystemTime(morning + 5000);
      await say(jordan, home, "Newer", [maya]);
      await goTo(morning + 30_000, maya);
      await goTo(morning + 60_000, maya);
      expect((await push.said(mine)).map((m) => m.body)).toEqual(["2 new messages"]);
      if (read) await readOn(maya, pool, await seqOf(pool));
      await goTo(morning + 15 * 60_000, maya);
      // Tidepool was never told, so it still is, without Life.
      expect((await push.said(mine)).map((m) => [m.title, m.body])).toEqual([
        [`${jordan.name} in Life`, "2 new messages"],
        ...(read ? [] : [[`${jordan.name} in Tidepool`, "Night two"]]),
      ]);
    },
  );

  const during: [
    string,
    (t: Awaited<ReturnType<typeof failedOnce>>, read: () => unknown) => Promise<unknown>,
  ][] = [
    ["quiet hours begin", (t) => setNotices(t.sam, { quiet: true, from: "09:00", until: "11:00" })],
    ["it is read", async (_t, read) => read()],
    [
      "the space is muted",
      (t) => t.sam.client.post("/me/notifications/mute", { spaceId: t.home, muted: true }),
    ],
    ["they leave", (t) => t.sam.client.post(`/spaces/${t.home}/members/${t.sam.id}/remove`)],
  ];
  it.each(during)(
    "is not sent again when %s while the room is asked for the retry",
    async (_what, change) => {
      const t = await failedOnce();
      const seq = await seqOf(t.home);
      // Taken beforehand, since the hub can't be entered from the test while its own alarm runs.
      const store = await runInDurableObject(t.sam.hub, (_h, s) => s.storage.sql);
      const read = () =>
        store.exec(
          "INSERT INTO reads (space_id, seq) VALUES (?, ?) ON CONFLICT (space_id) DO UPDATE SET seq = excluded.seq",
          t.home,
          seq,
        );
      let changed = false;
      const real = env.SPACE_ROOM;
      const get = real.get.bind(real);
      let asked = 0;
      vi.spyOn(real, "get").mockImplementation((id) => {
        const stub = get(id);
        return Object.defineProperty(stub, "newsFor", {
          value: async (...a: Parameters<typeof stub.newsFor>) => {
            const answer = await get(id).newsFor(...a);
            if (asked++ === 0) {
              await change(t, read);
              await settle();
              changed = true;
            }
            return answer;
          },
        });
      });
      await goTo(T0 + 15 * 60_000, t.sam);
      expect(changed).toBe(true);
      expect(await t.push.said(t.hers)).toEqual([]);
      expect(await t.push.said(t.other)).toHaveLength(1);
    },
  );

  it("is replaced by a newer one with the same tag, which never comes before it", async () => {
    const { push, maya, jordan, home, mine } = await two();
    const other = await subscribe(maya);
    push.fail.set(mine.endpoint, 2);
    await say(jordan, home, "One", [maya]);
    await goTo(T0 + NEWS_WAIT_MS, maya);
    await goTo(T0 + NEWS_WAIT_MS + 30_000, maya);
    vi.setSystemTime(T0 + 50_000);
    await say(jordan, home, "Two", [maya]);
    await goTo(T0 + NEWS_WAIT_MS + NEWS_AGAIN_MS, maya);
    await goTo(T0 + 15 * 60_000, maya);
    expect((await push.said(mine)).map((m) => m.body)).toEqual(["2 new messages"]);
    expect((await push.said(other)).map((m) => m.body)).toEqual(["One", "2 new messages"]);
  });
});

describe("what was told already", () => {
  it("is not told again when someone they blocked writes", async () => {
    const { push, maya, jordan, sam, home, mine } = await three();
    expect((await maya.client.post("/me/blocks", { userId: sam.id })).status).toBe(200);
    await say(jordan, home, "Hello", [maya]);
    await goTo(T0 + NEWS_WAIT_MS, maya);
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(T0 + (i + 1) * 2 * NEWS_AGAIN_MS);
      await say(sam, home, `Blocked ${i}`, [maya]);
      await goTo(T0 + (i + 1) * 2 * NEWS_AGAIN_MS + NEWS_AGAIN_MS, maya);
    }
    expect((await push.said(mine)).map((m) => m.body)).toEqual(["Hello"]);
    // Still counted from the read position when there is something new.
    vi.setSystemTime(T0 + 20 * 60_000);
    await say(jordan, home, "Again", [maya]);
    await goTo(T0 + 30 * 60_000, maya);
    expect((await push.said(mine)).map((m) => m.body)).toEqual(["Hello", "2 new messages"]);
  });

  it("a reaction is not told again when someone they blocked reacts", async () => {
    const { push, maya, jordan, sam, home, mine } = await three();
    await setNotices(maya, { highFives: true });
    expect((await maya.client.post("/me/blocks", { userId: sam.id })).status).toBe(200);
    const line = await say(maya, home, "Shipped it", []);
    await run(jordan, home, { type: "reaction.toggle", payload: { messageId: line, emoji: "🔥" } });
    await heard([maya], home);
    await goTo(T0 + NEWS_WAIT_MS, maya);
    vi.setSystemTime(T0 + 5 * 60_000);
    await run(sam, home, { type: "reaction.toggle", payload: { messageId: line, emoji: "🙌" } });
    await heard([maya], home);
    await goTo(T0 + 15 * 60_000, maya);
    expect((await push.said(mine)).map((m) => m.body)).toEqual([`${jordan.name} reacted 🔥`]);
  });
});

describe("a reaction while its owner has the chat open", () => {
  it("is not told on their other browsers, since the open chat reads past it", async () => {
    const { push, maya, jordan, home, mine } = await two();
    await setNotices(maya, { highFives: true });
    const line = await say(maya, home, "Shipped it", []);
    await run(jordan, home, { type: "reaction.toggle", payload: { messageId: line, emoji: "🔥" } });
    await heard([maya], home);
    // The open chat marks the space read to the newest event it has, not only to the last line.
    await readOn(maya, home, await seqOf(home));
    await goTo(T0 + 15 * 60_000, maya);
    expect(await push.said(mine)).toEqual([]);
  });
});

describe("the timing of a look", () => {
  /** The room answers, and meanwhile the clock moves to `at`. */
  function slowRoom(at: string | number) {
    const real = env.SPACE_ROOM;
    const get = real.get.bind(real);
    let once = true;
    vi.spyOn(real, "get").mockImplementation((id) => {
      const stub = get(id);
      return Object.defineProperty(stub, "newsFor", {
        value: async (...a: Parameters<typeof stub.newsFor>) => {
          const answer = await get(id).newsFor(...a);
          if (once) {
            once = false;
            vi.setSystemTime(at);
          }
          return answer;
        },
      });
    });
  }

  it("quiet hours that begin while the room is asked hold the message", async () => {
    const { push, maya, jordan, home, mine } = await two();
    await setNotices(maya, { quiet: true });
    // A minute before 10 PM in New York, and the room answers after it.
    const before = Date.parse("2027-01-05T02:59:00Z");
    vi.setSystemTime(before);
    await say(jordan, home, "Late", [maya]);
    slowRoom(before + 2 * 60_000);
    await goTo(before + NEWS_WAIT_MS, maya);
    await goTo(Date.parse(NIGHT) + 60 * 60_000, maya);
    expect(await push.said(mine)).toEqual([]);
    vi.restoreAllMocks();
    const again = pushService();
    await goTo(MORNING, maya);
    expect(await again.said(mine)).toEqual([expect.objectContaining({ body: "Late" })]);
  });

  it("quiet hours that begin while the rooms are asked after quiet hours hold what waits", async () => {
    const { push, maya, jordan, home, mine } = await two();
    await setNotices(maya, { quiet: true });
    vi.setSystemTime(NIGHT);
    await say(jordan, home, "Night", [maya]);
    // The next night already, by the time the room answers.
    slowRoom(Date.parse(NIGHT) + 86_400_000);
    await goTo(MORNING, maya);
    expect(await push.said(mine)).toEqual([]);
    vi.restoreAllMocks();
    const again = pushService();
    await goTo(Date.parse(MORNING) + 86_400_000, maya);
    expect(await again.said(mine)).toEqual([expect.objectContaining({ body: "Night" })]);
  });

  it("a queue that is full is asked again later, without waiting for the next message", async () => {
    const { push, maya, jordan, home, mine } = await two();
    await runInDurableObject(maya.hub, (_h, s) => {
      for (let i = 0; i < 100; i++)
        s.storage.sql.exec(
          "INSERT INTO push_jobs (endpoint, body, ttl, urgency, next_at, stop_at, tag) VALUES (?, ?, 60, 'normal', ?, ?, ?)",
          mine.endpoint,
          new Uint8Array(1),
          T0 + 86_400_000,
          T0 + 2 * 86_400_000,
          `filler:${i}`,
        );
    });
    await say(jordan, home, "Full", [maya]);
    await goTo(T0 + NEWS_WAIT_MS, maya);
    expect(push.hits).toEqual([]);
    await runInDurableObject(maya.hub, (_h, s) => s.storage.sql.exec("DELETE FROM push_jobs"));
    await goTo(T0 + 5 * 60_000, maya);
    expect(await push.said(mine)).toEqual([expect.objectContaining({ body: "Full" })]);
  });
});

describe("a hub", () => {
  it("that was never used takes a poke with news", async () => {
    const hub = env.USER_HUB.get(env.USER_HUB.idFromName(`never-used-${newId()}`));
    await expect(hub.poke("space-fake", 3, false, { messages: 3 })).resolves.toBeUndefined();
  });

  it("with jobs waiting from the release before sends them as before", async () => {
    const { push, maya, mine } = await two();
    await runInDurableObject(maya.hub, async (hub, s) => {
      const sql = s.storage.sql;
      sql.exec("DROP TABLE push_jobs");
      sql.exec(`CREATE TABLE push_jobs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        endpoint TEXT NOT NULL,
        body BLOB NOT NULL,
        ttl INTEGER NOT NULL,
        urgency TEXT NOT NULL,
        tries INTEGER NOT NULL DEFAULT 0,
        next_at INTEGER NOT NULL,
        stop_at INTEGER NOT NULL
      )`);
      const said = {
        k: "reminder",
        title: "Reminder",
        body: "Fake task is due today",
        tag: "reminder:x",
        spaceId: "s",
      };
      const body = await encryptPush(new TextEncoder().encode(JSON.stringify(said)), mine.keys);
      sql.exec(
        "INSERT INTO push_jobs (endpoint, body, ttl, urgency, next_at, stop_at) VALUES (?, ?, 3600, 'high', ?, ?)",
        mine.endpoint,
        body,
        Date.now(),
        Date.now() + 3_600_000,
      );
      (hub as unknown as { tablesMade: boolean }).tablesMade = false;
      await s.storage.setAlarm(Date.now());
    });
    await work(maya);
    expect(await push.said(mine)).toEqual([expect.objectContaining({ body: "Fake task is due today" })]);
    const cols = await sql<{ name: string }>(maya, "SELECT name FROM pragma_table_info('push_jobs')");
    expect(cols.map((c) => c.name)).toContain("news");
  });
});

describe("the room's reactions", () => {
  it("are the newest of a long stretch", async () => {
    const { maya, jordan, home } = await two();
    const line = await say(maya, home, "Shipped it", []);
    await run(jordan, home, { type: "reaction.toggle", payload: { messageId: line, emoji: "🔥" } });
    const to = await seqOf(home);
    // An old stretch of reactions from someone no longer there, before it in the log.
    await runInDurableObject(room(home), (_r, s) => {
      for (let i = 1; i <= 2100; i++)
        s.storage.sql.exec(
          "INSERT INTO events (seq, type, actor_id, at, payload) VALUES (?, 'reaction.toggled', 'gone-fake', '2027-01-01T00:00:00.000Z', ?)",
          -i,
          JSON.stringify({ messageId: line, emoji: "🙃", userId: "gone-fake", on: true }),
        );
    });
    const r = room(home) as unknown as DurableObjectStub<SpaceRoom>;
    expect(await r.newsFor(maya.id, "highFives", -10_000, to, [])).toMatchObject({
      count: 1,
      names: [jordan.name],
      emoji: ["🔥"],
    });
  });
});
