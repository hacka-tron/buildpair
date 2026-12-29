import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { DEFAULT_NOTICES, MAX_MUTED, type NoticeState, waitingMessage } from "../src/notices";
import { REQUEST_AGAIN_MS } from "../src/push";
import type { UserHub } from "../src/user-hub";
import { askAndTell, type Client, command, join, PASSWORD, signIn } from "./helpers";
import { receive, subscriber } from "./push-helpers";

const NY = "America/New_York";
// New York is UTC-5 here, so quiet hours are from 03:00Z until 12:00Z.
const DAY = "2027-01-04T15:00:00Z";
const NIGHT = "2027-01-05T04:00:00Z";
const MORNING = "2027-01-05T12:00:00Z";

type Person = { client: Client; id: string; hub: DurableObjectStub<UserHub> };
type Browser = Awaited<ReturnType<typeof subscriber>> & { endpoint: string };
type Said = { k: string; title: string; body: string; tag: string; spaceId: string };
type Notices = { may: (kind: string, spaceId: string, now: number) => string };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(DAY);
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

/** A browser of this person's, which names its time zone unless told not to. */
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

/** A stand-in for the push service. `status` can be changed while a test runs. */
function pushService() {
  const service = { hits: [] as { endpoint: string; body: Uint8Array }[], status: 201 };
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (!String(input).startsWith("https://fcm.googleapis.com/")) return real(input, init);
    service.hits.push({ endpoint: String(input), body: init?.body as Uint8Array });
    return new Response(null, { status: service.status });
  });
  /** What this browser was told so far. */
  const said = (b: Browser) =>
    Promise.all(
      service.hits
        .filter((h) => h.endpoint === b.endpoint)
        .map(
          async (h) =>
            JSON.parse(new TextDecoder().decode(await receive(h.body, b.d, b.pub, b.auth))) as Said,
        ),
    );
  return Object.assign(service, { said });
}

const alarmAt = (who: Person) => runInDurableObject(who.hub, (_h, s) => s.storage.getAlarm());
async function work(who: Person) {
  for (let i = 0; i < 20; i++) {
    const at = await alarmAt(who);
    if (at === null || at > Date.now()) return;
    expect(await runDurableObjectAlarm(who.hub)).toBe(true);
  }
  throw new Error("the alarm keeps going off");
}
const goTo = async (who: Person, at: string | number) => {
  vi.setSystemTime(at);
  await work(who);
};
const sql = <T extends Record<string, string | number | ArrayBuffer | null>>(who: Person, q: string) =>
  runInDurableObject(who.hub, (_h, s) => s.storage.sql.exec<T>(q).toArray());
const held = (who: Person) => sql(who, "SELECT what, space_id, n FROM notice_held ORDER BY what, space_id");
const may = (who: Person, kind: string, spaceId = "any") =>
  runInDurableObject(who.hub, (h) =>
    (h as unknown as { notices: Notices }).notices.may(kind, spaceId, Date.now()),
  );

const read = async (who: Person) => (await (await who.client.get("/me/notifications")).json()) as NoticeState;
const set = (who: Person, change: object, zone?: string) =>
  who.client.post("/me/notifications", { set: change, ...(zone ? { zone } : {}) });
const mute = (who: Person, spaceId: string, muted = true) =>
  who.client.post("/me/notifications/mute", { spaceId, muted });

/** Which space each link is for. */
const linked = new Map<string, string>();
const link = async (owner: Person, spaceId: string) => {
  const res = await owner.client.post(`/spaces/${spaceId}/invites`);
  const { token } = (await res.json()) as { token: string };
  linked.set(token, spaceId);
  return token;
};
/** Asks to join, and waits until the owner's hub has heard of it. */
const ask = (who: Person, token: string) =>
  askAndTell(linked.get(token)!, () => who.client.post(`/invites/${token}/accept`));
const codeOf = async (who: Person) =>
  ((await (await who.client.get("/me/buildpair-id")).json()) as { buildpairId: string }).buildpairId;
const invite = async (who: Person, spaceId: string, them: Person) =>
  who.client.post(`/spaces/${spaceId}/invitations`, { buildpairId: await codeOf(them) });
/** The hub is told after the answer, so wait for it. */
const heldSoon = (who: Person, n: number) =>
  vi.waitFor(async () => expect(await held(who)).toHaveLength(n), { timeout: 5000 });

/** Runs `fn` while every person's hub answers news of requests and invitations with `answer`. */
async function withHubs(
  answer: (until: Promise<void>) => Promise<void>,
  fn: (asked: ReturnType<typeof vi.fn>) => Promise<void>,
) {
  let release = () => {};
  const until = new Promise<void>((r) => {
    release = r;
  });
  const real = env.USER_HUB;
  const asked = vi.fn(() => answer(until));
  Object.defineProperty(env, "USER_HUB", {
    configurable: true,
    value: { idFromName: (n: string) => real.idFromName(n), get: () => ({ requestsChanged: asked }) },
  });
  try {
    await fn(asked);
  } finally {
    release();
    Object.defineProperty(env, "USER_HUB", { configurable: true, value: real });
  }
}
/** A hub that doesn't answer before the test is over. */
const stuck = (until: Promise<void>) => until;

/** Maya with a browser, quiet hours turned on, and a space people can ask to join. */
async function owner(zone: string | null = NY) {
  const push = pushService();
  const maya = await person("maya");
  const mine = await subscribe(maya, zone);
  expect((await set(maya, { quiet: true })).status).toBe(200);
  const home = await spaceOf(maya);
  return { push, maya, mine, home, token: await link(maya, home) };
}

describe("the settings", () => {
  it("start as approved, quiet hours off with their times filled in, with nothing muted, also on a hub from before them", async () => {
    const { maya } = await owner();
    await runInDurableObject(maya.hub, (hub, s) => {
      for (const t of ["notice_settings", "notice_muted", "notice_held"])
        s.storage.sql.exec(`DROP TABLE ${t}`);
      (hub as unknown as { tablesMade: boolean }).tablesMade = false;
    });
    expect(await read(maya)).toEqual({
      settings: {
        reminders: true,
        messages: true,
        requests: true,
        highFives: false,
        quiet: false,
        from: "22:00",
        until: "07:00",
      },
      muted: [],
    });
  });

  it("on a hub from before them, an alarm works and a request is told at once at night", async () => {
    const { push, maya, mine, token } = await owner();
    await runInDurableObject(maya.hub, (hub, s) => {
      for (const t of ["notice_settings", "notice_muted", "notice_held"])
        s.storage.sql.exec(`DROP TABLE ${t}`);
      (hub as unknown as { tablesMade: boolean }).tablesMade = false;
      return s.storage.setAlarm(Date.now());
    });
    await work(maya);
    vi.setSystemTime(NIGHT);
    await ask(await person("jordan"), token);
    await work(maya);
    expect(await push.said(mine)).toHaveLength(1);
  });

  it("turning quiet hours on for the first time takes the times filled in and the device's zone", async () => {
    const maya = await person("maya");
    await subscribe(maya, null);
    const res = await set(maya, { quiet: true }, NY);
    expect(((await res.json()) as NoticeState).settings).toMatchObject({
      quiet: true,
      from: "22:00",
      until: "07:00",
    });
    vi.setSystemTime(NIGHT);
    expect(await may(maya, "requests")).toBe("held");
  });

  it("keep one change and leave the rest, for every device of that person and nobody else", async () => {
    const maya = await person("maya");
    const jordan = await person("jordan");
    const answer = await set(maya, { highFives: true });
    expect(await answer.json()).toEqual({ settings: { ...DEFAULT_NOTICES, highFives: true }, muted: [] });
    await set(maya, { quiet: false, until: "06:30" });
    expect((await read(maya)).settings).toEqual({
      ...DEFAULT_NOTICES,
      highFives: true,
      quiet: false,
      until: "06:30",
    });
    expect((await read(jordan)).settings).toEqual(DEFAULT_NOTICES);
  });

  it("refuse the same time twice in plain words, also against the time that was there", async () => {
    const maya = await person("maya");
    for (const change of [
      { from: "08:00", until: "08:00" },
      { from: "07:00" },
      { quiet: false, until: "22:00" },
    ]) {
      const res = await set(maya, change);
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe(
        "Quiet hours can't start and end at the same time. Pick another time.",
      );
    }
    expect((await read(maya)).settings).toEqual(DEFAULT_NOTICES);
  });

  it("refuse anything that isn't a change to them", async () => {
    const maya = await person("maya");
    const bodies: unknown[] = [
      null,
      [],
      {},
      { set: {} },
      { set: { reminders: "yes" } },
      { set: { reminders: null } },
      { set: { from: "24:00" } },
      { set: { from: "7:00" } },
      { set: { until: "07:00:00" } },
      { set: { other: true } },
      { set: { reminders: false }, userId: "someone" },
      { set: { reminders: false }, zone: 5 },
      { set: { reminders: false }, zone: "z".repeat(65) },
    ];
    for (const body of bodies) expect((await maya.client.post("/me/notifications", body)).status).toBe(400);
    for (const body of [null, {}, { spaceId: "x" }, { spaceId: 5, muted: true }, { spaceId: "x", muted: 1 }])
      expect((await maya.client.post("/me/notifications/mute", body)).status).toBe(400);
    expect(await read(maya)).toEqual({ settings: DEFAULT_NOTICES, muted: [] });
  });

  it("need a signed-in person, and refuse a tab left open for another", async () => {
    const maya = await person("maya");
    const jordan = await person("jordan");
    const headers = { "content-type": "application/json", origin: "http://localhost:8081" };
    for (const [path, body] of [
      ["", { set: { reminders: false } }],
      ["/mute", { spaceId: "x", muted: true }],
    ] as const) {
      const url = `http://localhost:8787/me/notifications${path}`;
      const res = await SELF.fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
      expect(res.status).toBe(401);
      expect((await jordan.client.post(`/me/notifications${path}?as=${maya.id}`, body)).status).toBe(401);
    }
    expect((await SELF.fetch("http://localhost:8787/me/notifications", { headers })).status).toBe(401);
    expect((await read(jordan)).settings).toEqual(DEFAULT_NOTICES);
  });

  it("go with the account", async () => {
    const { maya, home, token } = await owner();
    await set(maya, { reminders: false });
    await mute(maya, home);
    vi.setSystemTime(NIGHT);
    await ask(await person("jordan"), token);
    expect(await held(maya)).toHaveLength(1);
    expect((await maya.client.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    for (const t of ["notice_settings", "notice_muted", "notice_held"])
      expect(await sql(maya, `SELECT * FROM ${t}`)).toEqual([]);
    expect(await alarmAt(maya)).toBeNull();
    // A device still connected can't bring them back.
    expect(await maya.hub.saveNotices(maya.id, { reminders: false })).toBeNull();
    expect(await maya.hub.muteSpace(maya.id, home, true)).toBeNull();
    expect(await sql(maya, "SELECT * FROM notice_settings")).toEqual([]);
  });

  it("leave a password counter without tables", async () => {
    const counter = env.USER_HUB.get(env.USER_HUB.idFromName(`signin:${newId()}`));
    await counter.attempt();
    await runInDurableObject(counter, (_h, s) => {
      expect(
        s.storage.sql.exec("SELECT name FROM sqlite_master WHERE name LIKE 'notice%'").toArray(),
      ).toEqual([]);
    });
  });
});

describe("may it be told", () => {
  it("each kind is told, or not at all when it is off", async () => {
    const { maya } = await owner();
    await set(maya, { highFives: true });
    for (const kind of ["reminders", "messages", "requests", "highFives"]) {
      expect(await may(maya, kind)).toBe("now");
      await set(maya, { [kind]: false });
      expect(await may(maya, kind)).toBe("never");
      await set(maya, { [kind]: true });
    }
  });

  it("in quiet hours all wait except reminders, from exactly the start until exactly the end", async () => {
    const { maya } = await owner();
    await set(maya, { highFives: true });
    const at = async (time: string) => {
      vi.setSystemTime(time);
      return Promise.all(["reminders", "messages", "requests", "highFives"].map((k) => may(maya, k)));
    };
    const [now, quiet] = [
      ["now", "now", "now", "now"],
      ["now", "held", "held", "held"],
    ];
    expect(await at("2027-01-05T02:59:59.999Z")).toEqual(now);
    expect(await at("2027-01-05T03:00:00Z")).toEqual(quiet);
    expect(await at("2027-01-05T11:59:59.999Z")).toEqual(quiet);
    expect(await at(MORNING)).toEqual(now);
    await set(maya, { quiet: false });
    expect(await at(NIGHT)).toEqual(now);
  });

  it("without a known time zone nothing waits, and one we can't work with is not known", async () => {
    const { maya } = await owner(null);
    vi.setSystemTime(NIGHT);
    expect(await may(maya, "messages")).toBe("now");
    expect((await set(maya, { quiet: true }, "Not/A_Zone")).status).toBe(200);
    expect(await may(maya, "messages")).toBe("now");
    // Saving the settings names it.
    await set(maya, { quiet: true }, NY);
    expect(await may(maya, "messages")).toBe("held");
    // The latest device wins, and a bad one changes nothing. It is noon in Shanghai.
    await subscribe(maya, "Asia/Shanghai");
    expect(await may(maya, "messages")).toBe("now");
    await subscribe(maya, "Not/A_Zone");
    expect(await may(maya, "messages")).toBe("now");
    await subscribe(maya, NY);
    expect(await may(maya, "messages")).toBe("held");
  });

  it("a muted space stops its messages and high fives, by day and night, but not requests or reminders", async () => {
    const { maya, home } = await owner();
    const other = await spaceOf(maya, "Work");
    await set(maya, { highFives: true });
    expect(await (await mute(maya, home)).json()).toMatchObject({ muted: [home] });
    for (const time of [DAY, NIGHT]) {
      vi.setSystemTime(time);
      const later = time === DAY ? "now" : "held";
      expect(await may(maya, "messages", home)).toBe("never");
      expect(await may(maya, "highFives", home)).toBe("never");
      expect(await may(maya, "requests", home)).toBe(later);
      expect(await may(maya, "reminders", home)).toBe("now");
      expect(await may(maya, "messages", other)).toBe(later);
    }
    await mute(maya, home, false);
    vi.setSystemTime(DAY);
    expect(await may(maya, "messages", home)).toBe("now");
  });
});

describe("muting", () => {
  it("is only for a space the person is in, and says the same for any other", async () => {
    const maya = await person("maya");
    const jordan = await person("jordan");
    const home = await spaceOf(maya);
    const answers = [];
    for (const id of [home, newId()]) {
      const res = await mute(jordan, id);
      answers.push([res.status, await res.text()]);
    }
    expect(answers[0]![0]).toBe(404);
    expect(answers[0]).toEqual(answers[1]);
    expect((await read(jordan)).muted).toEqual([]);
  });

  it("is forgotten when they leave or are removed, also when the news of it was lost", async () => {
    const maya = await person("maya");
    const jordan = await person("jordan");
    const [a, b, c] = [await spaceOf(maya, "A"), await spaceOf(maya, "B"), await spaceOf(maya, "C")];
    for (const id of [a, b, c]) {
      await join(maya.client, jordan.client, id);
      await mute(jordan, id);
    }
    const muted = () => sql<{ space_id: string }>(jordan, "SELECT space_id FROM notice_muted");
    await jordan.client.post(`/spaces/${a}/members/${jordan.id}/remove`);
    await vi.waitFor(async () => expect(await muted()).toHaveLength(2));
    await maya.client.post(`/spaces/${b}/members/${jordan.id}/remove`);
    await vi.waitFor(async () => expect(await muted()).toEqual([{ space_id: c }]));
    await env.DB.prepare("DELETE FROM memberships WHERE space_id = ? AND user_id = ?")
      .bind(c, jordan.id)
      .run();
    expect((await read(jordan)).muted).toEqual([]);
  });

  it("changes nothing another member can see", async () => {
    const maya = await person("maya");
    const jordan = await person("jordan");
    const home = await spaceOf(maya);
    await join(maya.client, jordan.client, home);
    const seen = async () => [
      await (await maya.client.get(`/spaces/${home}/events?after=0`)).json(),
      await (await maya.client.get(`/people/${jordan.id}`)).json(),
      await read(maya),
    ];
    const before = await seen();
    await mute(jordan, home);
    await set(jordan, { messages: false });
    expect(await seen()).toEqual(before);
  });

  it("has a limit", async () => {
    const maya = await person("maya");
    const home = await spaceOf(maya);
    await read(maya);
    await runInDurableObject(maya.hub, (_h, s) => {
      for (let i = 0; i < MAX_MUTED; i++) s.storage.sql.exec("INSERT INTO notice_muted VALUES (?)", `s${i}`);
    });
    expect((await mute(maya, home)).status).toBe(409);
    expect((await mute(maya, "s1", false)).status).toBe(200);
    expect((await mute(maya, home)).status).toBe(200);
    // One that is muted already is no trouble at the limit.
    expect((await mute(maya, home)).status).toBe(200);
  });
});

describe("reminders", () => {
  async function due(change?: object) {
    const { push, maya, mine, home } = await owner();
    if (change) await set(maya, change);
    const itemId = newId();
    const { results } = (await (
      await maya.client.post(`/spaces/${home}/commands`, {
        commands: [
          command({
            type: "item.create",
            payload: { itemId, kind: "todo", title: "Call the bank", dueOn: "2027-01-04", dueTime: "23:30" },
          } as never),
        ],
      })
    ).json()) as { results: { ok: boolean }[] };
    expect(results[0]!.ok).toBe(true);
    const { ticket } = (await (await maya.client.post("/me/ticket")).json()) as { ticket: string };
    const ws = (
      await SELF.fetch(`http://localhost:8787/me/ws?ticket=${ticket}`, { headers: { upgrade: "websocket" } })
    ).webSocket!;
    ws.accept();
    const got: { t: string }[] = [];
    ws.addEventListener("message", (e) => void got.push(JSON.parse(e.data as string)));
    const at = new Date().toISOString();
    ws.send(
      JSON.stringify({ t: "remind", zone: NY, set: { [itemId]: { spaceId: home, remind: "at", at } } }),
    );
    await vi.waitFor(() => expect(got.some((m) => m.t === "reminders")).toBe(true));
    await goTo(maya, "2027-01-05T04:30:00Z");
    await vi.waitFor(() => expect(got.some((m) => m.t === "due")).toBe(true));
    return push.said(mine);
  }

  it("still come in quiet hours", async () => {
    expect(await due()).toMatchObject([{ k: "reminder", body: "Call the bank is due today 11:30 PM" }]);
  });

  it("switched off, no browser is told and the open app still is", async () => {
    expect(await due({ reminders: false })).toEqual([]);
  });
});

describe("somebody who never chose anything", () => {
  it("is told at once at night, and nothing is held", async () => {
    const push = pushService();
    const maya = await person("maya");
    const mine = await subscribe(maya);
    const token = await link(maya, await spaceOf(maya));
    vi.setSystemTime(NIGHT);
    await ask(await person("jordan"), token);
    expect(await held(maya)).toEqual([]);
    await work(maya);
    expect(await push.said(mine)).toMatchObject([{ k: "request", body: "Someone asks to join Life" }]);
  });
});

describe("a request in quiet hours", () => {
  it("waits, holding only the kind, the space and a count, and comes at the end exactly once", async () => {
    const { push, maya, mine, home, token } = await owner();
    vi.setSystemTime(NIGHT);
    await ask(await person("jordan"), token);
    expect(await held(maya)).toEqual([{ what: "request", space_id: home, n: 1 }]);
    expect(await sql(maya, "SELECT * FROM push_jobs")).toEqual([]);
    expect(await alarmAt(maya)).toBe(Date.parse(MORNING));
    const cols = await sql<{ name: string }>(maya, "SELECT name FROM pragma_table_info('notice_held')");
    expect(cols.map((c) => c.name)).toEqual(["what", "space_id", "n", "next_at", "tries"]);
    await goTo(maya, "2027-01-05T11:59:59.999Z");
    expect(push.hits).toEqual([]);
    await goTo(maya, MORNING);
    expect(await push.said(mine)).toEqual([
      {
        k: "request",
        title: "Join request",
        body: "Someone asks to join Life",
        tag: `request:${home}`,
        spaceId: home,
      },
    ]);
    expect(await held(maya)).toEqual([]);
    await goTo(maya, "2027-01-06T12:00:00Z");
    expect(push.hits).toHaveLength(1);
  });

  it("several come as one notification, and one that was answered or withdrawn is not counted", async () => {
    const { push, maya, mine, home, token } = await owner();
    const work = await spaceOf(maya, "Tidepool");
    const second = await link(maya, work);
    const people = await Promise.all(["jordan", "sam", "priya", "ana"].map(person));
    vi.setSystemTime(NIGHT);
    for (const p of people.slice(0, 3)) await ask(p, token);
    await ask(people[3]!, second);
    await maya.client.post(`/spaces/${home}/requests/${people[0]!.id}/decline`);
    await goTo(maya, MORNING);
    expect(await push.said(mine)).toEqual([
      {
        k: "summary",
        title: "While you were away",
        body: "3 join requests in Life and Tidepool",
        tag: "summary",
        spaceId: expect.any(String),
      },
    ]);
  });

  it("is not told when it was answered or its sender was blocked by then", async () => {
    const { push, maya, home, token } = await owner();
    const [jordan, sam] = [await person("jordan"), await person("sam")];
    vi.setSystemTime(NIGHT);
    await ask(jordan, token);
    await ask(sam, token);
    expect((await maya.client.post(`/spaces/${home}/requests/${jordan.id}/approve`)).status).toBe(200);
    // Only the block, as if clearing the request had failed.
    await env.DB.prepare("INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)")
      .bind(maya.id, sam.id, Date.now())
      .run();
    await goTo(maya, MORNING);
    expect(push.hits).toEqual([]);
    expect(await held(maya)).toEqual([]);
    expect(await alarmAt(maya)).toBeNull();
  });

  it("comes at once when quiet hours are switched off, and at the new end when they move", async () => {
    const { push, maya, token } = await owner();
    vi.setSystemTime(NIGHT);
    await ask(await person("jordan"), token);
    await set(maya, { until: "00:30" });
    expect(await alarmAt(maya)).toBe(Date.parse("2027-01-05T05:30:00Z"));
    await goTo(maya, "2027-01-05T05:29:59Z");
    expect(push.hits).toEqual([]);
    await set(maya, { quiet: false });
    await work(maya);
    expect(push.hits).toHaveLength(1);
  });

  it("moves with the time zone of the latest device", async () => {
    const { push, maya, token } = await owner();
    vi.setSystemTime(NIGHT);
    await ask(await person("jordan"), token);
    // 22:00 the evening before in Chicago, which is an hour behind.
    await set(maya, { quiet: true }, "America/Chicago");
    expect(await alarmAt(maya)).toBe(Date.parse("2027-01-05T13:00:00Z"));
    // Noon in Shanghai.
    await subscribe(maya, "Asia/Shanghai");
    await work(maya);
    expect(push.hits.length).toBeGreaterThan(0);
  });

  it("is dropped when the kind is off by then, or no browser is left", async () => {
    const { push, maya, mine, token } = await owner();
    vi.setSystemTime(NIGHT);
    await ask(await person("jordan"), token);
    await set(maya, { requests: false });
    await goTo(maya, MORNING);
    expect(await held(maya)).toEqual([]);
    await set(maya, { requests: true });
    vi.setSystemTime("2027-01-06T04:00:00Z");
    await ask(await person("sam"), token);
    await maya.client.post("/me/push/remove", { endpoint: mine.endpoint });
    await goTo(maya, "2027-01-06T12:00:00Z");
    expect(await held(maya)).toEqual([]);
    expect(push.hits).toEqual([]);
    // With no browser there is nothing to hold for.
    vi.setSystemTime("2027-01-07T04:00:00Z");
    await ask(await person("priya"), token);
    expect(await held(maya)).toEqual([]);
  });

  it("waits longer when the database can't be asked, and says nothing about anyone in the log", async () => {
    const { push, maya, token } = await owner();
    vi.setSystemTime(NIGHT);
    await ask(await person("jordan"), token);
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const broken = vi.spyOn(env.DB, "batch").mockRejectedValue(new Error(`D1_ERROR: failed for ${maya.id}`));
    await goTo(maya, MORNING);
    expect(await held(maya)).toHaveLength(1);
    expect(await alarmAt(maya)).toBe(Date.parse(MORNING) + 15_000);
    const said = logged.mock.calls
      .flat()
      .map((a) => (a instanceof Error ? `${a.stack} ${a.message}` : String(a)));
    expect(said.join()).toContain("held notices could not be checked");
    expect(said.join()).not.toContain(maya.id);
    broken.mockRestore();
    await goTo(maya, Date.parse(MORNING) + 15_000);
    expect(push.hits).toHaveLength(1);
  });

  it("is not lost or told twice by what happens while it is being told", async () => {
    const { push, maya, mine, home, token } = await owner();
    vi.setSystemTime(NIGHT);
    await ask(await person("jordan"), token);
    vi.setSystemTime(MORNING);
    // One more is held, and quiet hours move, while the message is being encrypted.
    await runInDurableObject(maya.hub, async (hub) => {
      const own = hub as unknown as {
        push: { send: (...a: unknown[]) => Promise<boolean> };
        notices: { run(): Promise<void>; hold(what: string, id: string): void; save(c: object): boolean };
      };
      const real = own.push.send.bind(own.push);
      const send = vi.spyOn(own.push, "send").mockImplementationOnce(async (...a) => {
        own.notices.hold("request", home);
        own.notices.save({ until: "08:00" });
        return real(...a);
      });
      await own.notices.run();
      expect(send).toHaveBeenCalledTimes(1);
    });
    expect(await held(maya)).toEqual([{ what: "request", space_id: home, n: 2 }]);
    expect(await sql(maya, "SELECT * FROM push_jobs")).toEqual([]);
    await goTo(maya, "2027-01-05T13:00:00Z");
    expect(await held(maya)).toEqual([]);
    expect(await push.said(mine)).toHaveLength(1);
  });

  it("stays when there is no room to queue it", async () => {
    const { push, maya, token } = await owner();
    vi.setSystemTime(NIGHT);
    await ask(await person("jordan"), token);
    await runInDurableObject(maya.hub, (_h, s) => {
      for (let i = 0; i < 100; i++)
        s.storage.sql.exec(
          "INSERT INTO push_jobs (endpoint, body, ttl, urgency, next_at, stop_at) VALUES ('gone', x'00', 1, 'normal', ?, 0)",
          Date.parse(MORNING),
        );
    });
    await goTo(maya, MORNING);
    expect(await held(maya)).toHaveLength(1);
    await goTo(maya, Date.parse(MORNING) + 15_000);
    expect(push.hits).toHaveLength(1);
    expect(await held(maya)).toEqual([]);
  });

  it("is not told again within an hour of the last time for that space", async () => {
    const { push, maya, token } = await owner();
    vi.setSystemTime("2027-01-05T02:50:00Z");
    await ask(await person("jordan"), token);
    await work(maya);
    expect(push.hits).toHaveLength(1);
    vi.setSystemTime("2027-01-05T03:05:00Z");
    await ask(await person("sam"), token);
    await set(maya, { quiet: false });
    await work(maya);
    expect(push.hits).toHaveLength(1);
    await goTo(maya, Date.parse("2027-01-05T02:50:00Z") + REQUEST_AGAIN_MS);
    expect(push.hits).toHaveLength(2);
    // And the one that waited starts its own hour.
    await ask(await person("priya"), token);
    await work(maya);
    expect(push.hits).toHaveLength(2);
  });
});

describe("requests and invitations switched off", () => {
  it("nothing is told or held, and switching them on tells the next one", async () => {
    const { push, maya, token } = await owner();
    await set(maya, { requests: false });
    await ask(await person("jordan"), token);
    await work(maya);
    vi.setSystemTime(NIGHT);
    await ask(await person("sam"), token);
    expect(await held(maya)).toEqual([]);
    expect(push.hits).toEqual([]);
    vi.setSystemTime(MORNING);
    await set(maya, { requests: true });
    await ask(await person("priya"), token);
    await work(maya);
    expect(push.hits).toHaveLength(1);
  });
});

describe("an invitation", () => {
  /** Maya invites, Jordan has the browser and quiet hours. */
  async function invited() {
    const push = pushService();
    const [maya, jordan] = [await person("maya"), await person("jordan")];
    const theirs = await subscribe(jordan);
    await set(jordan, { quiet: true });
    return { push, maya, jordan, theirs, home: await spaceOf(maya) };
  }

  it("is told to the person invited, with the space's name and no word about who", async () => {
    const { push, maya, jordan, theirs, home } = await invited();
    const own = await subscribe(maya);
    await invite(maya, home, jordan);
    await vi.waitFor(async () => expect(await sql(jordan, "SELECT * FROM push_jobs")).toHaveLength(1));
    await work(jordan);
    await work(maya);
    expect(await push.said(theirs)).toEqual([
      {
        k: "invitation",
        title: "Invitation",
        body: "Someone invites you to Life",
        tag: `invitation:${home}`,
        spaceId: home,
      },
    ]);
    expect(await push.said(own)).toEqual([]);
  });

  it("is told once an hour for one space, however many people send one", async () => {
    const { push, maya, jordan, home } = await invited();
    const sam = await person("sam");
    await join(maya.client, sam.client, home);
    await invite(maya, home, jordan);
    await vi.waitFor(async () => expect(await sql(jordan, "SELECT * FROM push_asked")).toHaveLength(1));
    expect(await (await invite(sam, home, jordan)).json()).toEqual({ status: "invited" });
    await new Promise((r) => setTimeout(r, 200));
    await work(jordan);
    expect(push.hits).toHaveLength(1);
  });

  it("from someone blocked is never told, held or not", async () => {
    const { push, maya, jordan, home } = await invited();
    const work_ = await spaceOf(maya, "Work");
    await join(maya.client, jordan.client, work_);
    vi.setSystemTime(NIGHT);
    await invite(maya, home, jordan);
    await heldSoon(jordan, 1);
    // Only the block, as if ending the invitation had failed.
    await env.DB.prepare("INSERT INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)")
      .bind(jordan.id, maya.id, Date.now())
      .run();
    await invite(maya, await spaceOf(maya, "Third"), jordan);
    await new Promise((r) => setTimeout(r, 200));
    expect(await held(jordan)).toHaveLength(1);
    await goTo(jordan, MORNING);
    expect(push.hits).toEqual([]);
    expect(await held(jordan)).toEqual([]);
  });

  it.each([
    ["declined", (_m: Person, j: Person, id: string) => j.client.post(`/me/invitations/${id}/decline`)],
    ["accepted", (_m: Person, j: Person, id: string) => j.client.post(`/me/invitations/${id}/accept`)],
    [
      "taken back",
      async (m: Person, _j: Person, id: string) => {
        const { invitations } = (await (await m.client.get(`/spaces/${id}/invitations`)).json()) as {
          invitations: { id: string }[];
        };
        return m.client.post(`/spaces/${id}/invitations/${invitations[0]!.id}/remove`);
      },
    ],
    [
      "for a space archived since",
      (m: Person, _j: Person, id: string) =>
        m.client.post(`/spaces/${id}/commands`, {
          commands: [command({ type: "space.archive", payload: { archived: true } })],
        }),
    ],
  ])("%s before quiet hours end is not told", async (_what, end) => {
    const { push, maya, jordan, home } = await invited();
    vi.setSystemTime(NIGHT);
    await invite(maya, home, jordan);
    await heldSoon(jordan, 1);
    expect((await end(maya, jordan, home)).status).toBe(200);
    await goTo(jordan, MORNING);
    expect(push.hits).toEqual([]);
    expect(await held(jordan)).toEqual([]);
  });

  it("and a request for an archived space are not told, even if archiving left them behind", async () => {
    const { push, maya, jordan, home } = await invited();
    const token = await link(jordan, await spaceOf(jordan, "Theirs"));
    vi.setSystemTime(NIGHT);
    await invite(maya, home, jordan);
    await ask(maya, token);
    await heldSoon(jordan, 2);
    await env.DB.prepare("UPDATE spaces SET archived = 1 WHERE owner_id IN (?, ?)")
      .bind(maya.id, jordan.id)
      .run();
    await goTo(jordan, MORNING);
    expect(push.hits).toEqual([]);
    expect(await held(jordan)).toEqual([]);
  });

  it("that still waits when quiet hours end is named", async () => {
    const { push, maya, jordan, theirs, home } = await invited();
    vi.setSystemTime(NIGHT);
    await invite(maya, home, jordan);
    await heldSoon(jordan, 1);
    await goTo(jordan, MORNING);
    expect(await push.said(theirs)).toMatchObject([{ k: "invitation", body: "Someone invites you to Life" }]);
  });

  it("answers the inviter the same, with the same questions to the database, whatever the settings", async () => {
    const { maya, jordan, home } = await invited();
    const sam = await person("sam");
    const [off, quiet, nobody] = [jordan, sam, "BP-2222-3333-4444"];
    await subscribe(sam);
    await set(off, { requests: false });
    await set(quiet, { quiet: true });
    await Promise.all([codeOf(off), codeOf(quiet), codeOf(maya)]);
    const codes = [await codeOf(off), await codeOf(quiet), nobody, await codeOf(await person("plain"))];
    vi.setSystemTime(NIGHT);
    const seen = [];
    for (const buildpairId of codes) {
      const spy = vi.spyOn(env.DB, "prepare");
      const res = await maya.client.post(`/spaces/${home}/invitations`, { buildpairId });
      const asked = spy.mock.calls.map(([q]) => q);
      spy.mockRestore();
      seen.push(JSON.stringify([res.status, await res.json(), asked]));
    }
    expect(new Set(seen).size).toBe(1);
    const { invitations } = (await (await maya.client.get(`/spaces/${home}/invitations`)).json()) as {
      invitations: object[];
    };
    expect(invitations).toHaveLength(4);
    for (const i of invitations)
      expect(Object.keys(i).sort()).toEqual(["buildpairId", "id", "person", "sentAt"]);
  });

  it("does not wait for the hub of the person invited", async () => {
    const { maya, jordan, home } = await invited();
    const buildpairId = await codeOf(jordan);
    await withHubs(stuck, async (asked) => {
      const res = await maya.client.post(`/spaces/${home}/invitations`, { buildpairId });
      expect(await res.json()).toEqual({ status: "invited" });
      expect(asked).toHaveBeenCalledTimes(1);
    });
  });
});

describe("asking to join doesn't depend on the owner's hub", () => {
  /** What to send, once everything it needs is there. */
  type Ask = (them: Person, owner: Person, spaceId: string) => Promise<[path: string, body?: object]>;
  const byLink: Ask = async (_, owner, spaceId) => [`/invites/${await link(owner, spaceId)}/accept`];
  const byOffer: Ask = async (_, owner, spaceId) => {
    expect((await owner.client.post(`/spaces/${spaceId}/listing`, { on: true })).status).toBe(200);
    return [`/discover/${spaceId}/offer`, { note: "Hello" }];
  };
  // An invitation from someone who isn't the owner asks the owner, like their link.
  const byInvitation: Ask = async (them, owner, spaceId) => {
    const sam = await person("sam");
    await join(owner.client, sam.client, spaceId);
    expect(await (await invite(sam, spaceId, them)).json()).toEqual({ status: "invited" });
    return [`/me/invitations/${spaceId}/accept`];
  };
  const ways: [string, Ask][] = [
    ["by link", byLink],
    ["by offering support", byOffer],
    ["by a supporter's invitation", byInvitation],
  ];

  it.each(ways)("%s, it answers while the hub is busy", async (_way, prepare) => {
    const [maya, jordan] = [await person("maya"), await person("jordan")];
    const home = await spaceOf(maya);
    const [path, body] = await prepare(jordan, maya, home);
    await withHubs(stuck, async (asked) => {
      expect(await (await jordan.client.post(path, body)).json()).toMatchObject({ status: "requested" });
      await vi.waitFor(() => expect(asked).toHaveBeenCalledWith(home, { name: "Life" }));
    });
  });

  it.each(ways)("%s, a hub that fails is caught, and the request is there", async (_way, prepare) => {
    const [maya, jordan] = [await person("maya"), await person("jordan")];
    const home = await spaceOf(maya);
    const [path, body] = await prepare(jordan, maya, home);
    const request = new Request(`http://localhost:8787${path}`, {
      method: "POST",
      headers: {
        cookie: jordan.client.cookie,
        origin: "http://localhost:8081",
        "content-type": "application/json",
      },
      body: JSON.stringify(body ?? {}),
    });
    // What is handed over for after the answer has to end well, or it is an uncaught error.
    const after: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => void after.push(p), passThroughOnException() {} };
    const down = () => Promise.reject(new Error("hub down"));
    await withHubs(down, async (asked) => {
      const res = await app.fetch(request, env, ctx as unknown as ExecutionContext);
      expect(await res.json()).toMatchObject({ status: "requested" });
      expect(after.length).toBeGreaterThan(0);
      await Promise.all(after);
      expect(asked).toHaveBeenCalledWith(home, { name: "Life" });
    });
    const { requests } = (await (await maya.client.get(`/spaces/${home}/requests`)).json()) as {
      requests: { userId: string }[];
    };
    expect(requests.map((r) => r.userId)).toEqual([jordan.id]);
  });
});

describe("the words after quiet hours", () => {
  const w = (what: "request" | "invitation", name: string, n = 1) => ({ what, spaceId: name, name, n });
  it.each([
    [[w("request", "Life")], "Join request", "Someone asks to join Life"],
    [[w("invitation", "Life")], "Invitation", "Someone invites you to Life"],
    [[w("request", "Life", 2)], "While you were away", "2 join requests in Life"],
    [
      [w("request", "Life"), w("request", "Tidepool", 2)],
      "While you were away",
      "3 join requests in Life and Tidepool",
    ],
    [
      [w("request", "A"), w("request", "B"), w("request", "C")],
      "While you were away",
      "3 join requests in 3 spaces",
    ],
    [[w("invitation", "A"), w("invitation", "B")], "While you were away", "2 invitations to A and B"],
    [[w("request", "A"), w("invitation", "B")], "While you were away", "1 join request and 1 invitation"],
  ])("%j", (waiting, title, body) => expect(waitingMessage(waiting)).toMatchObject({ title, body }));

  it("cut a long name", () => {
    expect(waitingMessage([w("request", "n".repeat(80), 2)]).body).toBe(
      `2 join requests in ${"n".repeat(59)}…`,
    );
  });
});
