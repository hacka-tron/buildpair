import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import {
  type InboxClientMessage,
  type InboxMessage,
  PROTOCOL_VERSION,
  type ReminderChoice,
} from "@buildpair/protocol";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { MAX_MADE, MAX_REMINDERS } from "../src/reminders";
import type { SpaceRoom } from "../src/space-room";
import { GUESS_WINDOW_MS, type UserHub } from "../src/user-hub";
import { type Client, command, join, openSocket, PASSWORD, signIn } from "./helpers";

const NY = "America/New_York";
type Person = { client: Client; id: string; hub: DurableObjectStub<UserHub> };
type Row = Record<string, string | number | null>;

// The clock is ahead of the real one, so no alarm goes off by itself: each test moves the clock and runs it.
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
async function spaceOf(owner: Person, name = "Life") {
  const res = await owner.client.post("/spaces", { name, purpose: "Testing" });
  return ((await res.json()) as { id: string }).id;
}
type Payload = Parameters<typeof command>[0];
async function run(who: Person, spaceId: string, ...cmds: Payload[]) {
  const res = await who.client.post(`/spaces/${spaceId}/commands`, { commands: cmds.map(command) });
  const { results } = (await res.json()) as { results: { ok: boolean }[] };
  expect(results.every((r) => r.ok)).toBe(true);
}
const todo = (itemId: string, over: object = {}): Payload =>
  ({
    type: "item.create",
    payload: { itemId, kind: "todo", title: "Call the bank", dueOn: "2027-01-04", dueTime: "15:00", ...over },
  }) as Payload;

/** One device's inbox socket. */
async function device(who: Person, zone = NY) {
  const { ticket } = (await (await who.client.post("/me/ticket")).json()) as { ticket: string };
  const res = await SELF.fetch(`http://localhost:8787/me/ws?ticket=${ticket}`, {
    headers: { upgrade: "websocket" },
  });
  const ws = res.webSocket!;
  ws.accept();
  const received: InboxMessage[] = [];
  ws.addEventListener("message", (e) => {
    received.push(JSON.parse(e.data as string));
  });
  const send = (msg: InboxClientMessage | object) => ws.send(JSON.stringify(msg));
  const waitFor = (pred: (m: InboxMessage) => boolean) =>
    vi.waitFor(() => {
      const hit = received.find(pred);
      if (!hit) throw new Error(`not yet; got ${JSON.stringify(received)}`);
      return hit;
    });
  /** Say hello (as on every connect) and get every reminder back. */
  const hello = async (set: object = {}, z = zone) => {
    const before = received.length;
    send({ t: "remind", zone: z, set, all: true });
    const m = await vi.waitFor(() => {
      const hit = received.slice(before).find((x) => x.t === "reminders" && x.all);
      if (!hit) throw new Error("no answer yet");
      return hit;
    });
    return m.t === "reminders" ? m.reminders : {};
  };
  const set = async (spaceId: string, itemId: string, remind: ReminderChoice | null, at = new Date()) => {
    const before = received.length;
    send({ t: "remind", zone, set: { [itemId]: { spaceId, remind, at: at.toISOString() } } });
    await vi.waitFor(() => {
      if (!received.slice(before).some((x) => x.t === "reminders" && itemId in x.reminders))
        throw new Error("not saved yet");
    });
  };
  const due = () => received.filter((m) => m.t === "due").length;
  return { ws, received, send, waitFor, hello, set, due };
}

const stubOf = (spaceId: string) => env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));

const rows = (who: Person) =>
  runInDurableObject(who.hub, (_h, state) =>
    state.storage.sql.exec<Row>("SELECT * FROM reminders ORDER BY item_id").toArray(),
  );
/** Run the hub's alarm for as long as something is due for a look at the present time. */
async function work(who: Person) {
  for (let i = 0; i < 20; i++) {
    const at = await runInDurableObject(who.hub, (_h, state) => state.storage.getAlarm());
    if (at === null || at > Date.now()) return;
    expect(await runDurableObjectAlarm(who.hub)).toBe(true);
  }
  throw new Error("the alarm keeps going off");
}
/** Move the clock (UTC) and let the hub do what is due by then. */
async function goTo(who: Person, at: string) {
  vi.setSystemTime(at);
  await work(who);
}
/** A poke is sent after the change is answered, so give it a moment, then look a second later. */
async function pokes(who: Person) {
  for (let i = 0; i < 30; i++) {
    const at = await runInDurableObject(who.hub, (_h, state) => state.storage.getAlarm());
    if (at !== null && at <= Date.now() + 1000) break;
    await new Promise((r) => setTimeout(r, 20));
  }
  vi.setSystemTime(Date.now() + 1000);
  await work(who);
}
/** Swap one of a room's own bindings while `fn` runs, as if the other side could not be reached. */
async function without<T>(room: SpaceRoom, binding: "SPACE_ROOM" | "USER_HUB", fn: () => Promise<T>) {
  const own = room as unknown as { env: Env };
  const real = own.env;
  const lost = () => Promise.reject(new Error("unreachable"));
  const down = { idFromName: () => 0, get: () => ({ receiveItems: lost, poke: lost }) };
  own.env = { ...real, [binding]: down } as unknown as Env;
  try {
    return await fn();
  } finally {
    own.env = real;
  }
}
const nextAt = async (who: Person) => {
  const at = (await rows(who))[0]?.next_at;
  return at ? new Date(at as number).toISOString().slice(0, 16) : null;
};

/** Maya with one to-do due today at 15:00 in New York (20:00 UTC) and a reminder on it. */
async function setup(choice: ReminderChoice = "30m", over: object = {}) {
  const maya = await person("maya");
  const home = await spaceOf(maya);
  const phone = await device(maya);
  await phone.hello();
  const itemId = newId();
  await run(maya, home, todo(itemId, over));
  await phone.set(home, itemId, choice);
  await pokes(maya);
  return { maya, home, phone, itemId };
}
const edit = (itemId: string, changes: object) =>
  ({ type: "item.edit", payload: { itemId, ...changes } }) as Payload;

describe("a reminder", () => {
  it("fires once at its time, on every open device of that person", async () => {
    const { maya, home, phone, itemId } = await setup();
    const laptop = await device(maya);
    expect(await laptop.hello()).toEqual({ [itemId]: "30m" });
    await work(maya);
    expect(await nextAt(maya)).toBe("2027-01-04T19:30");
    await goTo(maya, "2027-01-04T19:29:59Z");
    expect(phone.due()).toBe(0);
    await goTo(maya, "2027-01-04T19:30:00Z");
    for (const d of [phone, laptop])
      expect(await d.waitFor((m) => m.t === "due")).toEqual({
        t: "due",
        spaceId: home,
        itemId,
        dueOn: "2027-01-04",
        dueTime: "15:00",
      });
    // Neither a later look, a new connection nor the same choice sent again shows it twice.
    await phone.hello();
    await phone.set(home, itemId, "30m", new Date("2027-01-04T15:00:00Z"));
    await goTo(maya, "2027-01-04T19:40:00Z");
    await goTo(maya, "2027-01-05T20:00:00Z");
    await phone.hello();
    expect(phone.due()).toBe(1);
    expect(laptop.due()).toBe(1);
  });

  it("passes a choice on to the person's other devices, and a removed one too", async () => {
    const { maya, home, phone, itemId } = await setup();
    const laptop = await device(maya);
    await laptop.hello();
    await phone.set(home, itemId, "1h");
    await laptop.waitFor((m) => m.t === "reminders" && !m.all && m.reminders[itemId] === "1h");
    await work(maya);
    expect(await nextAt(maya)).toBe("2027-01-04T19:00");
    await laptop.set(home, itemId, null);
    await phone.waitFor((m) => m.t === "reminders" && m.reminders[itemId] === null);
    expect(await rows(maya)).toEqual([]);
    expect(await runInDurableObject(maya.hub, (_h, s) => s.storage.getAlarm())).toBeNull();
  });

  it("uses 9:00 for an item without a time, and works on goals and steps but not habits", async () => {
    const maya = await person("maya");
    const home = await spaceOf(maya);
    const phone = await device(maya);
    await phone.hello();
    const [goal, step, habit] = [newId(), newId(), newId()];
    await run(
      maya,
      home,
      todo(goal, { kind: "goal", dueOn: "2027-01-10", dueTime: null }),
      todo(step, { parentId: goal, dueOn: "2027-01-06", dueTime: null }),
      todo(habit, { kind: "habit", dueOn: null, dueTime: null, timesPerWeek: 3 }),
    );
    await phone.set(home, goal, "1d");
    await phone.set(home, step, "at");
    await phone.set(home, habit, "at");
    await work(maya);
    const planned = Object.fromEntries((await rows(maya)).map((r) => [r.item_id, r.next_at]));
    expect(planned).toEqual({
      [goal]: Date.parse("2027-01-09T14:00:00Z"),
      [step]: Date.parse("2027-01-06T14:00:00Z"),
    });
    // Finishing the goal closes its steps with it.
    await run(maya, home, { type: "item.complete", payload: { itemId: goal, on: "2027-01-04" } });
    await pokes(maya);
    expect((await rows(maya)).map((r) => r.next_at)).toEqual([null, null]);
  });

  it("keeps to the local time over both clock changes, and fires a skipped or repeated time once", async () => {
    for (const [today, dueOn, dueTime, at] of [
      ["2027-03-13T15:00:00Z", "2027-03-14", "09:00", "2027-03-14T13:00"],
      ["2027-03-13T15:00:00Z", "2027-03-14", "02:30", "2027-03-14T07:30"],
      ["2027-11-06T15:00:00Z", "2027-11-07", "09:00", "2027-11-07T14:00"],
      ["2027-11-06T15:00:00Z", "2027-11-07", "01:30", "2027-11-07T05:30"],
    ] as const) {
      vi.setSystemTime(today);
      const { maya, phone } = await setup("at", { dueOn, dueTime });
      expect(await nextAt(maya)).toBe(at);
      await goTo(maya, `${at}:00Z`);
      await phone.waitFor((m) => m.t === "due");
      // An hour later the clock may show the same time again.
      await goTo(maya, new Date(Date.parse(`${at}:00Z`) + 3_600_000).toISOString());
      await phone.hello();
      await work(maya);
      expect(phone.due()).toBe(1);
    }
  });

  it("follows the person to another time zone, without showing the same one again there", async () => {
    const { maya, phone } = await setup("at");
    expect(await nextAt(maya)).toBe("2027-01-04T20:00");
    const abroad = await device(maya, "America/Los_Angeles");
    await abroad.hello();
    await work(maya);
    expect(await nextAt(maya)).toBe("2027-01-04T23:00");
    await goTo(maya, "2027-01-04T23:00:00Z");
    await abroad.waitFor((m) => m.t === "due");
    // 15:00 is still ahead in Honolulu, but this one was already shown.
    await abroad.hello({}, "Pacific/Honolulu");
    await work(maya);
    expect(await nextAt(maya)).toBeNull();
    // A made-up zone changes nothing, and neither does what a device that doesn't know its zone sends.
    for (const zone of ["Mars/Base", "unknown"]) {
      await abroad.hello({}, zone);
      const kept = await runInDurableObject(maya.hub, (_h, s) =>
        s.storage.sql.exec<{ zone: string }>("SELECT zone FROM person").one(),
      );
      expect(kept.zone).toBe("Pacific/Honolulu");
    }
    expect(phone.due()).toBe(1);
  });

  it("counts in UTC while no device has named a zone, and no zone counts as known", async () => {
    const maya = await person("maya");
    const home = await spaceOf(maya);
    const itemId = newId();
    await run(maya, home, todo(itemId, { dueTime: "20:00" }));
    const phone = await device(maya, "unknown");
    await phone.set(home, itemId, "at");
    await work(maya);
    expect(await nextAt(maya)).toBe("2027-01-04T20:00");
    const zones = await runInDurableObject(maya.hub, (_h, s) =>
      s.storage.sql.exec<{ zone: string }>("SELECT zone FROM person").toArray(),
    );
    expect(zones.filter((z) => z.zone !== "")).toEqual([]);
    await goTo(maya, "2027-01-04T19:59:59Z");
    expect(phone.due()).toBe(0);
    await goTo(maya, "2027-01-04T20:00:00Z");
    await phone.waitFor((m) => m.t === "due");
  });
});

describe("a reminder follows its item", () => {
  it("moves with a new date or time, waits while there is none, and comes back", async () => {
    const { maya, home, phone, itemId } = await setup();
    await run(maya, home, edit(itemId, { dueOn: "2027-01-06", dueTime: "12:00" }));
    await pokes(maya);
    expect(await nextAt(maya)).toBe("2027-01-06T16:30");
    await run(maya, home, edit(itemId, { dueOn: null }));
    await pokes(maya);
    expect(await nextAt(maya)).toBeNull();
    await run(maya, home, edit(itemId, { dueOn: "2027-01-07" }));
    await pokes(maya);
    expect(await nextAt(maya)).toBe("2027-01-07T14:00");
    await goTo(maya, "2027-01-04T20:00:00Z");
    expect(phone.due()).toBe(0);
  });

  it("does not fire at once when a date is set whose reminder time has already gone by", async () => {
    const { maya, home, phone, itemId } = await setup();
    // 10:00 in New York. Due 10:15 with 30 minutes before was 9:45.
    await run(maya, home, edit(itemId, { dueTime: "10:15" }));
    await pokes(maya);
    await phone.set(home, itemId, "30m");
    await work(maya);
    expect(phone.due()).toBe(0);
    expect(await nextAt(maya)).toBeNull();
  });

  it("stops when the item is finished, skipped, won't be done or deleted", async () => {
    const on = "2027-01-04";
    for (const change of [
      { type: "item.complete", payload: { on } },
      { type: "item.skip", payload: { on, reason: null } },
      { type: "item.wont", payload: { reason: null } },
      { type: "item.delete", payload: {} },
    ]) {
      const { maya, home, phone, itemId } = await setup();
      await run(maya, home, { ...change, payload: { itemId, ...change.payload } } as Payload);
      await pokes(maya);
      expect(await nextAt(maya)).toBeNull();
      if (change.type === "item.delete") expect(await rows(maya)).toEqual([]);
      await goTo(maya, "2027-01-04T19:30:00Z");
      expect(phone.due()).toBe(0);
    }
  });

  it("comes back when the item is opened again in time, and not when its time has passed", async () => {
    const on = "2027-01-04";
    const { maya, home, phone, itemId } = await setup();
    const tick = { type: "item.complete", payload: { itemId, on } } as Payload;
    const untick = { type: "item.reopen", payload: { itemId, on } } as Payload;
    await run(maya, home, tick);
    await pokes(maya);
    await run(maya, home, untick);
    await pokes(maya);
    expect(await nextAt(maya)).toBe("2027-01-04T19:30");
    await run(maya, home, tick);
    await pokes(maya);
    await goTo(maya, "2027-01-04T19:40:00Z");
    await run(maya, home, untick);
    await pokes(maya);
    expect(phone.due()).toBe(0);
    expect(await nextAt(maya)).toBeNull();
    // Finished for good: it is forgotten a day after its time.
    await run(maya, home, tick);
    await pokes(maya);
    expect(await rows(maya)).toHaveLength(1);
    await goTo(maya, "2027-01-06T12:00:00Z");
    expect(await rows(maya)).toEqual([]);
  });

  it("goes on with a repeating to-do, ticked or skipped", async () => {
    const { maya, home, phone, itemId } = await setup("at", { repeat: { kind: "days", every: 1 } });
    await goTo(maya, "2027-01-04T20:00:00Z");
    await phone.waitFor((m) => m.t === "due");
    await run(maya, home, { type: "item.complete", payload: { itemId, on: "2027-01-04" } });
    await pokes(maya);
    expect(await nextAt(maya)).toBe("2027-01-05T20:00");
    await goTo(maya, "2027-01-05T20:00:00Z");
    await vi.waitFor(() => expect(phone.due()).toBe(2));
    await run(maya, home, {
      type: "item.skip",
      payload: { itemId, on: "2027-01-05", reason: null },
    } as Payload);
    await pokes(maya);
    expect(await nextAt(maya)).toBe("2027-01-06T20:00");
    // Taking the skip back gives the day back, but not a second reminder for it.
    await run(maya, home, { type: "item.unskip", payload: { itemId, on: "2027-01-05" } } as Payload);
    await pokes(maya);
    expect(phone.due()).toBe(2);
  });

  it("goes along to another space, for a goal's steps too, and again to a third", async () => {
    const maya = await person("maya");
    const [home, office, club] = [await spaceOf(maya), await spaceOf(maya), await spaceOf(maya)];
    const phone = await device(maya);
    await phone.hello();
    const [goal, step] = [newId(), newId()];
    await run(maya, home, todo(goal, { kind: "goal", dueTime: null }), todo(step, { parentId: goal }));
    await phone.set(home, step, "30m");
    await work(maya);
    const move = (from: string, to: string) =>
      maya.client.post(`/spaces/${from}/items/${goal}/move`, { moveId: newId(), toSpaceId: to });
    expect((await move(home, office)).status).toBe(200);
    // Before the hub has looked, it moves again.
    expect((await move(office, club)).status).toBe(200);
    await pokes(maya);
    expect(await rows(maya)).toMatchObject([
      { item_id: step, space_id: club, seen: 1, next_at: Date.parse("2027-01-04T19:30:00Z") },
    ]);
    // Back where it began, and deleted there: the old move doesn't send the hub round again.
    expect((await move(club, home)).status).toBe(200);
    await pokes(maya);
    expect((await rows(maya))[0]?.space_id).toBe(home);
    await goTo(maya, "2027-01-04T19:30:00Z");
    expect(await phone.waitFor((m) => m.t === "due")).toMatchObject({ spaceId: home, itemId: step });
    await run(maya, home, { type: "item.delete", payload: { itemId: goal } });
    await pokes(maya);
    expect(await rows(maya)).toEqual([]);
  });

  it("waits while a move is on its way, and stays when the other space refuses it", async () => {
    const { maya, home, itemId } = await setup();
    const office = await spaceOf(maya, "Office");
    const room = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(home));
    const queued = await runInDurableObject(room, (r: SpaceRoom) =>
      without(r, "SPACE_ROOM", () => r.moveOut(newId(), itemId, office, maya.id)),
    );
    expect(queued).toEqual({ ok: true, delivered: false });
    await pokes(maya);
    expect(await rows(maya)).toMatchObject([{ space_id: home, tries: 1 }]);
    vi.setSystemTime(Date.now() + 60_000);
    await runDurableObjectAlarm(room);
    await work(maya);
    expect(await rows(maya)).toMatchObject([{ space_id: office, seen: 1 }]);
  });
});

describe("a reminder when things go wrong", () => {
  it("asks the room right before firing, so a missed poke can't show a finished item", async () => {
    const { maya, home, phone, itemId } = await setup();
    const room = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(home));
    const tick = command({ type: "item.complete", payload: { itemId, on: "2027-01-04" } });
    await runInDurableObject(room, (r: SpaceRoom) =>
      without(r, "USER_HUB", () => r.runCommand(tick, maya.id)),
    );
    await goTo(maya, "2027-01-04T19:30:00Z");
    expect(phone.due()).toBe(0);
    expect((await rows(maya))[0]?.plan).toBe("");
  });

  it("finds a date it missed at the next connect, and at the daily check without one", async () => {
    for (const how of ["connect", "daily"]) {
      const { maya, home, phone, itemId } = await setup("at", { dueOn: "2027-01-20" });
      await run(maya, home, edit(itemId, { dueOn: "2027-01-08" }));
      await new Promise((r) => setTimeout(r, 200));
      // As if that poke never came.
      await runInDurableObject(maya.hub, async (_h, s) => {
        const day = Date.now() + 86_400_000;
        s.storage.sql.exec("UPDATE reminders SET news_at = NULL, check_at = ?", day);
        await s.storage.setAlarm(day);
      });
      if (how === "connect") {
        await phone.hello();
        await work(maya);
      } else await goTo(maya, "2027-01-05T16:00:00Z");
      expect(await nextAt(maya)).toBe("2027-01-08T20:00");
      vi.setSystemTime("2027-01-04T15:00:00Z");
    }
  });

  /** Make every room unreachable for this hub, or reachable again. */
  const cutOff = (who: Person, down: boolean) =>
    runInDurableObject(who.hub, (h) => {
      const agenda = (h as unknown as { agenda: { env: unknown } }).agenda;
      agenda.env = down
        ? {
            ...env,
            SPACE_ROOM: {
              idFromName: () => 0,
              get: () => ({ reminderFacts: () => Promise.reject(new Error("Call the bank")) }),
            },
          }
        : env;
    });

  it("tries a room it can't reach again, fires a little late, and drops one more than an hour late", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { maya, home, phone, itemId } = await setup();
    await cutOff(maya, true);
    await goTo(maya, "2027-01-04T19:30:00Z");
    await goTo(maya, "2027-01-04T19:30:15Z");
    await goTo(maya, "2027-01-04T19:40:00Z");
    expect(phone.due()).toBe(0);
    expect((await rows(maya))[0]?.tries).toBe(3);
    await cutOff(maya, false);
    await goTo(maya, "2027-01-04T20:00:00Z");
    await phone.waitFor((m) => m.t === "due");
    expect(log.mock.calls.length).toBe(3);
    expect(JSON.stringify(log.mock.calls)).not.toMatch(
      new RegExp(`Call the bank|${home}|${maya.id}|${itemId}`),
    );

    await run(maya, home, edit(itemId, { dueTime: "17:00" }));
    await pokes(maya);
    expect(await nextAt(maya)).toBe("2027-01-04T21:30");
    await cutOff(maya, true);
    await goTo(maya, "2027-01-04T21:30:00Z");
    await cutOff(maya, false);
    await goTo(maya, "2027-01-04T22:31:00Z");
    expect(phone.due()).toBe(1);
    expect(await rows(maya)).toMatchObject([{ next_at: null, tries: 0 }]);
  });

  it("asks a room that never answers once a day, after a day of trying more often", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { maya } = await setup("at", { dueOn: "2027-03-01" });
    await cutOff(maya, true);
    const start = Date.now();
    const alarm = () => runInDurableObject(maya.hub, (_h, s) => s.storage.getAlarm()) as Promise<number>;
    const days = [0, 0, 0, 0, 0];
    for (
      let at = await alarm();
      at < start + 5 * 86_400_000 && log.mock.calls.length < 400;
      at = await alarm()
    ) {
      vi.setSystemTime(at);
      const before = log.mock.calls.length;
      await runDurableObjectAlarm(maya.hub);
      days[Math.floor((at - start) / 86_400_000)]! += log.mock.calls.length - before;
    }
    expect(days[1]).toBeGreaterThan(100);
    expect(days.slice(3)).toEqual([1, 1]);
    // It is still there, and back to normal once the room answers.
    await cutOff(maya, false);
    vi.setSystemTime(await alarm());
    await work(maya);
    expect(await rows(maya)).toMatchObject([{ tries: 0, seen: 1 }]);
    expect(await nextAt(maya)).toBe("2027-03-01T20:00");
  });

  it("uses no answer that is older than a choice made while the room was asked", async () => {
    const { maya, home, phone, itemId } = await setup();
    await runInDurableObject(maya.hub, (h) => {
      const { agenda } = h as unknown as {
        agenda: { env: unknown; receive: (msg: InboxClientMessage) => Promise<unknown> };
      };
      const real = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(home));
      const slow = {
        reminderFacts: async (userId: string, ids: string[]) => {
          const facts = await real.reminderFacts(userId, ids);
          const none = { spaceId: home, remind: null, at: new Date().toISOString() };
          await agenda.receive({ t: "remind", zone: NY, set: { [itemId]: none } });
          return facts;
        },
      };
      agenda.env = { ...env, SPACE_ROOM: { idFromName: () => 0, get: () => slow } };
    });
    await goTo(maya, "2027-01-04T19:30:00Z");
    await phone.waitFor((m) => m.t === "reminders" && m.reminders[itemId] === null);
    expect(phone.due()).toBe(0);
  });

  it("keeps the newest choice by the device's own time, whatever order they arrive in", async () => {
    const { maya, home, phone, itemId } = await setup("at");
    // Seconds apart, all within the few minutes a clock may be ahead.
    const base = Date.now() + 1000;
    const t = (n: number) => new Date(base + n * 1000);
    // 10 seconds in: "30 minutes before" arrives and is acknowledged.
    await phone.set(home, itemId, "30m", t(10));
    expect((await rows(maya))[0]).toMatchObject({ choice: "30m" });
    // An older one (made 5 seconds in on a device that was offline) arrives later: it loses, and is told what stands.
    const before = phone.received.length;
    phone.send({
      t: "remind",
      zone: NY,
      set: { [itemId]: { spaceId: home, remind: "1d", at: t(5).toISOString() } },
    });
    await vi.waitFor(() => {
      if (!phone.received.slice(before).some((m) => m.t === "reminders" && m.reminders[itemId] === "30m"))
        throw new Error("not told what stands");
    });
    expect((await rows(maya))[0]).toMatchObject({ choice: "30m" });
    // An older removal loses too.
    const again = phone.received.length;
    phone.send({
      t: "remind",
      zone: NY,
      set: { [itemId]: { spaceId: home, remind: null, at: t(6).toISOString() } },
    });
    await vi.waitFor(() => {
      if (!phone.received.slice(again).some((m) => m.t === "reminders" && m.reminders[itemId] === "30m"))
        throw new Error("not told what stands");
    });
    expect(await rows(maya)).toHaveLength(1);
    // A newer removal wins, and an older choice can't bring the reminder back afterwards.
    await phone.set(home, itemId, null, t(20));
    expect(await rows(maya)).toHaveLength(0);
    const last = phone.received.length;
    phone.send({
      t: "remind",
      zone: NY,
      set: { [itemId]: { spaceId: home, remind: "at", at: t(15).toISOString() } },
    });
    await vi.waitFor(() => {
      if (!phone.received.slice(last).some((m) => m.t === "reminders" && m.reminders[itemId] === null))
        throw new Error("not told what stands");
    });
    expect(await rows(maya)).toHaveLength(0);
    // The same time counts as newer (the same device sending again), and a later one wins.
    await phone.set(home, itemId, "at", t(20));
    expect(await rows(maya)).toHaveLength(1);
    await phone.set(home, itemId, "5m", t(30));
    expect((await rows(maya))[0]).toMatchObject({ choice: "5m" });
  });

  it("keeps the record of choices to a cap, oldest out, whatever is sent", async () => {
    const maya = await person("maya");
    const home = await spaceOf(maya);
    const phone = await device(maya);
    await phone.hello();
    const made = () =>
      runInDurableObject(
        maya.hub,
        (_h, s) => s.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM reminder_made").one().n,
      );
    // A flood of removals for items that never had a reminder, a hundred to a message.
    const first = newId();
    const t0 = Date.now() + 1000;
    phone.send({
      t: "remind",
      zone: NY,
      set: { [first]: { spaceId: home, remind: null, at: new Date(t0).toISOString() } },
    });
    await vi.waitFor(async () => expect(await made()).toBe(1));
    for (let m = 0; m < Math.ceil(MAX_MADE / 100) + 3; m++) {
      vi.setSystemTime(Date.now() + 1000);
      const set = Object.fromEntries(
        Array.from({ length: 100 }, () => [
          newId(),
          { spaceId: home, remind: null, at: new Date().toISOString() },
        ]),
      );
      const before = phone.received.length;
      phone.send({ t: "remind", zone: NY, set });
      await vi.waitFor(() => {
        if (phone.received.length === before) throw new Error("no answer yet");
      });
    }
    expect(await made()).toBeLessThanOrEqual(MAX_MADE);
    expect(await made()).toBeGreaterThan(MAX_MADE - 100);
    // The oldest went, so an older choice for that item is no longer held back. A newer one's record stays.
    const rowsLeft = await runInDurableObject(maya.hub, (_h, s) =>
      s.storage.sql.exec<{ item_id: string }>("SELECT item_id FROM reminder_made").toArray(),
    );
    expect(rowsLeft.some((r) => r.item_id === first)).toBe(false);
  });

  it("still keeps an older choice from bringing a removed reminder back, inside the cap", async () => {
    const { maya, home, phone, itemId } = await setup("at");
    const t = Date.now() + 5000;
    await phone.set(home, itemId, null, new Date(t));
    for (let i = 0; i < 3; i++) await phone.set(home, newId(), null, new Date(t + 1000 + i));
    phone.send({
      t: "remind",
      zone: NY,
      set: { [itemId]: { spaceId: home, remind: "5m", at: new Date(t - 1000).toISOString() } },
    });
    await phone.waitFor((m) => m.t === "reminders" && m.overruled?.[itemId] !== undefined);
    expect(await rows(maya)).toHaveLength(0);
  });

  it("has an index on when each record was made, also on a hub that had the table without one", async () => {
    const maya = await person("maya");
    await runInDurableObject(maya.hub, (_h, s) => {
      s.storage.sql.exec("DROP INDEX IF EXISTS reminder_made_got");
    });
    const phone = await device(maya);
    await phone.hello();
    const index = await runInDurableObject(maya.hub, (_h, s) =>
      s.storage.sql
        .exec<{ name: string }>(
          "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'reminder_made_got'",
        )
        .toArray(),
    );
    expect(index).toHaveLength(1);
  });

  it("names the choice that lost, by when it was made, in its answer", async () => {
    const { home, phone, itemId } = await setup("at");
    const t = Date.now() + 5000;
    await phone.set(home, itemId, "30m", new Date(t));
    const loser = new Date(t - 2000).toISOString();
    phone.send({ t: "remind", zone: NY, set: { [itemId]: { spaceId: home, remind: "1d", at: loser } } });
    const answer = await phone.waitFor((m) => m.t === "reminders" && m.overruled?.[itemId] === loser);
    expect(answer).toMatchObject({ reminders: { [itemId]: "30m" } });
    // A choice that wins says nothing of the kind.
    await phone.set(home, itemId, "5m", new Date(t + 1000));
    expect(phone.received.filter((m) => m.t === "reminders" && m.reminders[itemId] === "5m")).toSatisfy(
      (ms: InboxMessage[]) => ms.every((m) => m.t !== "reminders" || !m.overruled),
    );
  });

  it("is not held by a device whose clock is far ahead for longer than a few minutes", async () => {
    const { maya, home, phone, itemId } = await setup("at");
    await phone.set(home, itemId, "30m", new Date(Date.now() + 365 * 86_400_000));
    // Another device with the right time, a little later.
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await phone.set(home, itemId, "5m", new Date());
    expect((await rows(maya))[0]).toMatchObject({ choice: "5m" });
  });

  it("waits up to a day for an item that isn't in the space yet, and then lets go", async () => {
    const maya = await person("maya");
    const home = await spaceOf(maya);
    const phone = await device(maya);
    const [comes, never] = [newId(), newId()];
    // Set offline at 10:00 for 10:30, and sent at 10:40, before the to-do itself.
    const at = "2027-01-04T15:00:00.000Z";
    vi.setSystemTime("2027-01-04T15:40:00Z");
    const one = { spaceId: home, remind: "at", at };
    expect(await phone.hello({ [comes]: one, [never]: one })).toEqual({ [comes]: "at", [never]: "at" });
    await work(maya);
    expect(phone.due()).toBe(0);
    await run(maya, home, todo(comes, { dueTime: "10:30" }));
    await pokes(maya);
    expect(await phone.waitFor((m) => m.t === "due")).toMatchObject({ itemId: comes });
    await goTo(maya, "2027-01-05T15:00:00Z");
    expect(await rows(maya)).toHaveLength(2);
    await goTo(maya, "2027-01-05T15:55:00Z");
    expect((await rows(maya)).map((r) => r.item_id)).toEqual([comes]);
    await phone.waitFor((m) => m.t === "reminders" && !m.all && m.reminders[never] === null);
  });

  it("has a cap, says which ones didn't fit, and ignores what it can't read", async () => {
    const maya = await person("maya");
    const home = await spaceOf(maya);
    const phone = await device(maya);
    await phone.hello();
    await runInDurableObject(maya.hub, (_h, s) => {
      for (let i = 0; i < MAX_REMINDERS - 1; i++)
        s.storage.sql.exec(
          "INSERT INTO reminders (item_id, space_id, choice, since, set_at, check_at) VALUES (?, ?, 'at', 0, 0, ?)",
          newId(),
          home,
          Date.now() + 1e9,
        );
    });
    const [last, over] = [newId(), newId()].sort() as [string, string];
    const one = { spaceId: home, remind: "at", at: new Date().toISOString() };
    phone.send({ t: "remind", zone: NY, set: { [last]: one, [over]: one } });
    expect(await phone.waitFor((m) => m.t === "reminders" && Boolean(m.full))).toEqual({
      t: "reminders",
      reminders: { [last]: "at" },
      full: [over],
    });
    const many = Object.fromEntries(Array.from({ length: 101 }, () => [newId(), { ...one, remind: null }]));
    for (const set of [
      many,
      { "not-an-id": one },
      { [over]: { ...one, remind: "2d" } },
      { [over]: { ...one, at: "yesterday" } },
      { [over]: { ...one, spaceId: "x".repeat(65) } },
    ])
      phone.send({ t: "remind", zone: NY, set });
    phone.send({ t: "remind", zone: "x".repeat(65), set: { [last]: { ...one, remind: null } } });
    expect(await phone.hello()).toHaveProperty(last);
    expect(await rows(maya)).toHaveLength(MAX_REMINDERS);
  });
});

describe("a reminder is only its owner's", () => {
  it("leaves no trace for another member, and no title in the hub", async () => {
    const { maya, home, phone, itemId } = await setup();
    const sam = await person("sam");
    await join(maya.client, sam.client, home);
    const inbox = await device(sam);
    expect(await inbox.hello()).toEqual({});
    const room = await openSocket(sam.client, home);
    room.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: 0 });
    await room.waitFor((m) => m.t === "events");
    await phone.set(home, itemId, "5m");
    await pokes(maya);
    await goTo(maya, "2027-01-04T19:55:00Z");
    await phone.waitFor((m) => m.t === "due");
    const answers = await Promise.all(
      ["/me", "/spaces", `/spaces/${home}/events?after=0`, "/discover", `/people/${maya.id}`].map(async (p) =>
        (await sam.client.get(p)).text(),
      ),
    );
    expect(answers[2]).toContain(itemId);
    const seen = JSON.stringify([answers, room.received]);
    expect(seen).not.toMatch(/remind|"5m"|"due"/);
    expect(inbox.received.filter((m) => m.t !== "poke" && m.t !== "requests")).toEqual([
      { t: "reminders", reminders: {}, all: true },
    ]);
    // Sam can't put one on Maya's item, or learn anything by trying.
    await inbox.set(home, itemId, "at");
    await work(sam);
    expect(await rows(sam)).toEqual([]);
    expect(inbox.due()).toBe(0);
    const stored = await runInDurableObject(maya.hub, (_h, s) =>
      JSON.stringify(
        ["reminders", "person", "reads"].map((t) => s.storage.sql.exec(`SELECT * FROM ${t}`).toArray()),
      ),
    );
    expect(stored).toContain(itemId);
    expect(stored).not.toContain("Call the bank");
    room.ws.close();
  });

  it("never wakes the room of a space the person isn't in", async () => {
    const maya = await person("maya");
    const phone = await device(maya);
    await phone.hello();
    const asked = vi.spyOn(env.SPACE_ROOM, "idFromName");
    await phone.set("somewhere-else", newId(), "at");
    await work(maya);
    expect(await rows(maya)).toEqual([]);
    expect(asked).not.toHaveBeenCalledWith("somewhere-else");
  });

  it("ends when the person leaves the space or is removed", async () => {
    for (const how of ["leave", "removed", "removed, and the news got lost"]) {
      vi.setSystemTime("2027-01-04T15:00:00Z");
      const maya = await person("maya");
      const sam = await person("sam");
      const home = await spaceOf(maya);
      await join(maya.client, sam.client, home);
      const phone = await device(sam);
      await phone.hello();
      const itemId = newId();
      await run(sam, home, todo(itemId));
      await phone.set(home, itemId, "at");
      await pokes(sam);
      expect(await nextAt(sam)).toBe("2027-01-04T20:00");
      const kept = await rows(sam);
      const room = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(home));
      await room.removeMember(sam.id, how === "leave" ? sam.id : maya.id);
      await pokes(sam);
      await phone.waitFor((m) => m.t === "reminders" && !m.all && m.reminders[itemId] === null);
      expect(await rows(sam)).toEqual([]);
      if (how.includes("lost"))
        await runInDurableObject(sam.hub, async (_h, s) => {
          const [r] = kept as [Row];
          s.storage.sql.exec(
            "INSERT INTO reminders (item_id, space_id, choice, since, set_at, seen, plan, next_at, check_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?)",
            ...[r.item_id, r.space_id, r.choice, r.since, r.set_at, r.plan, r.next_at, r.check_at].map(
              (v) => v ?? null,
            ),
          );
          await s.storage.setAlarm(r.check_at as number);
        });
      await goTo(sam, "2027-01-04T20:00:00Z");
      expect(phone.due()).toBe(0);
      expect(await rows(sam)).toEqual([]);
    }
  });

  it("stays when the item moved away just before the person left", async () => {
    const [maya, sam] = [await person("maya"), await person("sam")];
    const home = await spaceOf(maya);
    await join(maya.client, sam.client, home);
    const office = await spaceOf(sam, "Office");
    const phone = await device(sam);
    await phone.hello();
    const [moved, stayed] = [newId(), newId()];
    await run(sam, home, todo(moved), todo(stayed));
    await phone.set(home, moved, "at");
    await phone.set(home, stayed, "at");
    await pokes(sam);
    const move = { moveId: newId(), toSpaceId: office };
    expect((await sam.client.post(`/spaces/${home}/items/${moved}/move`, move)).status).toBe(200);
    await env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(home)).removeMember(sam.id, sam.id);
    await phone.waitFor((m) => m.t === "poke" || (m.t === "reminders" && m.reminders[stayed] === null));
    await pokes(sam);
    expect(await rows(sam)).toMatchObject([
      { item_id: moved, space_id: office, seen: 1, next_at: Date.parse("2027-01-04T20:00:00Z") },
    ]);
    await phone.waitFor((m) => m.t === "reminders" && !m.all && m.reminders[stayed] === null);
  });

  it("can't be used to find out whether someone else's private item exists", async () => {
    const [maya, sam] = [await person("maya"), await person("sam")];
    const home = await spaceOf(maya);
    await join(maya.client, sam.client, home);
    const [hidden, made] = [newId(), newId()];
    await run(maya, home, todo(hidden, { visibility: "owner" }));
    const room = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(home));
    const facts = await room.reminderFacts(sam.id, [hidden, made]);
    expect(facts[hidden]).toEqual(facts[made]);
    expect(facts[made]).toEqual({ at: "unknown" });
    expect((await room.reminderFacts(maya.id, [hidden]))[hidden]).toMatchObject({ at: "here" });
  });

  it("is erased with the account", async () => {
    const { maya, itemId, home } = await setup();
    expect((await maya.client.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    const left = await runInDurableObject(maya.hub, async (h: UserHub, s) => {
      // News from a space that was slow to hear about it changes nothing.
      await h.poke(home, 99);
      return {
        reminders: s.storage.sql.exec("SELECT * FROM reminders").toArray(),
        person: s.storage.sql.exec("SELECT * FROM person").toArray(),
        alarm: await s.storage.getAlarm(),
      };
    });
    expect(left).toEqual({ reminders: [], person: [], alarm: null });
    expect(itemId).toBeTruthy();
  });
});

describe("the hub's other uses", () => {
  it("adds reminders to a hub that already holds read positions", async () => {
    const maya = await person("maya");
    await runInDurableObject(maya.hub, (_h, s) => {
      s.storage.sql.exec("CREATE TABLE reads (space_id TEXT PRIMARY KEY, seq INTEGER NOT NULL)");
      s.storage.sql.exec("CREATE TABLE erased (id INTEGER PRIMARY KEY CHECK (id = 1))");
      s.storage.sql.exec("INSERT INTO reads VALUES ('space-a', 7)");
    });
    // A poke before anyone connects finds no reminders and fails nothing.
    await maya.hub.poke("space-a", 8);
    await maya.hub.leftSpace("space-a");
    const phone = await device(maya);
    expect(await phone.hello()).toEqual({});
    phone.send({ t: "read", reads: {}, all: true });
    expect(await phone.waitFor((m) => m.t === "reads")).toMatchObject({ reads: { "space-a": 7 } });
  });

  it("counts password tries as before, with an alarm of its own that leaves nothing", async () => {
    const { maya } = await setup();
    const counter = env.USER_HUB.get(env.USER_HUB.idFromName(`signin:${newId()}`));
    for (let i = 0; i < 10; i++) expect(await counter.attempt()).toBe(0);
    expect(await counter.attempt()).toBe(GUESS_WINDOW_MS);
    const alarm = (hub: DurableObjectStub<UserHub>) =>
      runInDurableObject(hub, (_h, s) => s.storage.getAlarm());
    const tables = () =>
      runInDurableObject(counter, (_h, s) =>
        s.storage.sql
          .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table'")
          .toArray()
          .map((t) => t.name)
          .filter((name) => !name.startsWith("_cf_")),
      );
    const mayas = await alarm(maya.hub);
    expect(mayas).toBe(Date.parse("2027-01-04T19:30:00Z"));
    expect(await alarm(counter)).toBe(Date.now() + GUESS_WINDOW_MS);
    // Early, it only sets itself again. At the end of the window it erases everything.
    expect(await runDurableObjectAlarm(counter)).toBe(true);
    expect(await alarm(counter)).toBe(Date.now() + GUESS_WINDOW_MS);
    expect(await tables()).toEqual([]);
    vi.setSystemTime(Date.now() + GUESS_WINDOW_MS);
    expect(await runDurableObjectAlarm(counter)).toBe(true);
    expect(await alarm(counter)).toBeNull();
    expect(await tables()).toEqual([]);
    expect(await runInDurableObject(counter, (_h, s) => [...s.storage.kv.list()])).toEqual([]);
    // One more alarm with nothing left is not mistaken for reminders.
    await runInDurableObject(counter, (h: UserHub) => h.alarm());
    expect(await tables()).toEqual([]);
    expect(await counter.attempt()).toBe(0);
    expect(await alarm(maya.hub)).toBe(mayas);
  });
});

describe("a reminder in an archived space", () => {
  const archive = (archived: boolean) => ({ type: "space.archive", payload: { archived } }) as Payload;

  it("stays quiet, and fires once the space is back if its time is still ahead", async () => {
    const { maya, home, phone, itemId } = await setup();
    await run(maya, home, archive(true));
    await pokes(maya);
    expect(await nextAt(maya)).toBeNull();
    await goTo(maya, "2027-01-04T19:00:00Z");
    await run(maya, home, archive(false));
    await pokes(maya);
    expect(await nextAt(maya)).toBe("2027-01-04T19:30");
    await goTo(maya, "2027-01-04T19:30:00Z");
    await phone.waitFor((m) => m.t === "due");
    expect(phone.due()).toBe(1);
    expect(await rows(maya)).toEqual([expect.objectContaining({ item_id: itemId })]);
  });

  it("does not fire during the archive even when the news of it was lost", async () => {
    const { maya, home, phone } = await setup();
    await runInDurableObject(stubOf(home), (room) =>
      without(room, "USER_HUB", () =>
        room.runCommand(command({ type: "space.archive", payload: { archived: true } }), maya.id),
      ),
    );
    await goTo(maya, "2027-01-04T19:30:00Z");
    expect(phone.due()).toBe(0);
    expect(await stubOf(home).reminderItem(maya.id, (await rows(maya))[0]!.item_id as string)).toMatchObject({
      open: false,
    });
  });

  it("is kept through a long archive, and a time that passed meanwhile is not shown late", async () => {
    const { maya, home, phone, itemId } = await setup("30m", { repeat: { kind: "days", every: 1 } });
    await run(maya, home, archive(true));
    await pokes(maya);
    await goTo(maya, "2027-01-08T20:00:00Z");
    expect(await rows(maya)).toHaveLength(1);
    await run(maya, home, archive(false));
    await pokes(maya);
    expect(phone.due()).toBe(0);
    // The repeating to-do moves on, and its reminder with it.
    await run(maya, home, { type: "item.complete", payload: { itemId, on: "2027-01-08" } } as Payload);
    await pokes(maya);
    expect(await nextAt(maya)).toBe("2027-01-09T19:30");
  });
});
