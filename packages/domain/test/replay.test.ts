import { Command, type Item, type Message, type SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { applyEvent, applyEvents, decide, emptySpace, type SpaceState } from "../src";

// ---- helpers -------------------------------------------------------------------------------------------------

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ulid = (n: number) => {
  let s = "";
  for (let v = n + 1; s.length < 26; v = Math.floor(v / 32)) s = ALPHABET[v % 32]! + s;
  return s;
};

/** A small seeded random source (mulberry32), so every run makes the same logs. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (n: number) => Math.floor(next() * n),
    pick: <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!,
    chance: (p: number) => next() < p,
  };
}

function deepFreeze<T>(x: T): T {
  if (x && typeof x === "object" && !Object.isFrozen(x)) {
    Object.freeze(x);
    for (const v of Object.values(x)) deepFreeze(v);
  }
  return x;
}

/** Every object reachable from `x`. */
function objects(x: unknown, into = new Set<object>()): Set<object> {
  if (x && typeof x === "object" && !into.has(x)) {
    into.add(x);
    for (const v of Object.values(x)) objects(v, into);
  }
  return into;
}

const clock = (globalThis as unknown as { performance: { now(): number } }).performance;

const reduce = (state: SpaceState, events: readonly SpaceEvent[]) => events.reduce(applyEvent, state);

/** Both ways must agree on values and on key order. */
function same(a: SpaceState, b: SpaceState) {
  expect(a).toEqual(b);
  expect(JSON.stringify(a)).toBe(JSON.stringify(b));
}

// ---- a random log ---------------------------------------------------------------------------------------------

const PEOPLE = ["amy", "ben", "cat", "dan"].map((n) => n.padEnd(8, "-"));
const EMOJI = ["👍", "❤️", "🔥", "😂"];
const day = (d: number) => new Date(Date.UTC(2026, 0, 1) + d * 864e5).toISOString().slice(0, 10);

/**
 * Makes a valid log by asking `decide` for random commands of every kind from several people, applying what it
 * allows with `applyEvent`, and now and then adding events `decide` never makes (erase, leave, moved, arrived,
 * a goal made shared, old events with fields missing).
 */
function makeLog(seed: number, steps: number): SpaceEvent[] {
  const r = rng(seed);
  let n = 0;
  const id = () => ulid(seed * 100000 + n++);
  let s = emptySpace();
  const log: SpaceEvent[] = [];
  let d = 0;
  const at = () => new Date(Date.UTC(2026, 0, 1, 8) + d * 864e5 + n * 1000).toISOString();
  const put = (e: Record<string, unknown>) => {
    const ev = { commandId: null, at: at(), ...e, seq: s.seq + 1 } as SpaceEvent;
    s = applyEvent(s, ev);
    log.push(ev);
  };
  put({ actorId: PEOPLE[0], type: "space.created", payload: { name: "Home", purpose: "Stuff" } });
  for (const [i, u] of PEOPLE.slice(0, 3).entries()) {
    put({
      actorId: u,
      type: "member.joined",
      payload: { member: { userId: u, role: i ? "supporter" : "owner", name: `Person ${i}` } },
    });
  }
  const items = () => Object.values(s.items);
  const itemId = () => (items().length && r.chance(0.95) ? r.pick(items()).id : id());
  const msgId = () => (s.messages.length && r.chance(0.9) ? r.pick(s.messages).id : id());

  for (let step = 0; step < steps; step++) {
    if (r.chance(0.15)) d += r.int(3);
    const actor = r.pick(Object.keys(s.members).length ? Object.keys(s.members) : PEOPLE);
    const rare = r.next();
    if (rare < 0.01 && Object.keys(s.members).length > 2) {
      const who = r.pick(Object.keys(s.members).filter((u) => u !== PEOPLE[0]));
      put({
        actorId: who,
        type: r.chance(0.5) ? "member.removed" : "member.erased",
        payload: { userId: who },
      });
      continue;
    }
    if (rare < 0.02) {
      const who = r.pick(PEOPLE);
      put({
        actorId: who,
        type: "member.joined",
        payload: { member: { userId: who, role: "supporter", name: `Back ${n}` } },
      });
      continue;
    }
    if (rare < 0.03 && items().length) {
      const it = r.pick(items());
      const ids = [
        it.id,
        ...items()
          .filter((i) => i.parentId === it.id)
          .map((i) => i.id),
      ];
      put({ actorId: it.ownerId, type: "item.moved", payload: { itemIds: ids, visibility: it.visibility } });
      continue;
    }
    if (rare < 0.045) {
      // Items arriving from another space, and an old item saved before several fields existed.
      const old = {
        id: id(),
        kind: "todo",
        title: "Old one",
        ownerId: actor,
        parentId: null,
        visibility: "space",
        status: "open",
        dueOn: day(d),
        timesPerWeek: null,
        createdAt: at(),
      } as unknown as Item;
      const arrived = {
        ...old,
        id: id(),
        kind: "todo",
        repeat: { kind: "days", every: 2 },
        dueTime: null,
        notes: "n",
        doneOn: [day(d - 12), day(d - 10), day(d - 3)],
        skippedOn: [day(d - 11), day(d - 1)],
      } as Item;
      if (r.chance(0.5)) put({ actorId: actor, type: "item.created", payload: { item: old } });
      else put({ actorId: actor, type: "item.arrived", payload: { items: [old, arrived] } });
      continue;
    }
    if (rare < 0.055) {
      // An old reopen (no dueOn) and an unskip made by hand, on whatever exists.
      if (items().length) {
        const it = r.pick(items());
        put({
          actorId: it.ownerId,
          type: r.chance(0.5) ? "item.reopened" : "item.unskipped",
          payload: r.chance(0.5)
            ? { itemId: it.id, on: day(d), messageId: s.messages.length ? msgId() : null }
            : { itemId: it.id, on: day(d), dueOn: it.dueOn, messageId: null },
        });
      }
      continue;
    }
    if (rare < 0.065 && items().length) {
      // A private goal made shared, carrying its lines and reactions, as a room does.
      const it = r.pick(items());
      const lines = s.messages.slice(-3).map((m) => ({ ...m, id: id(), seq: 0 }) as Message);
      put({
        actorId: it.ownerId,
        type: "item.visibility",
        payload: {
          itemIds: [it.id],
          visibility: "space",
          items: [{ ...it, visibility: "space" }],
          messages: lines,
          reactions: Object.fromEntries(lines.map((m) => [m.id, { "👍": [actor] }])),
        },
      });
      continue;
    }
    const kind = r.pick(["todo", "todo", "habit", "goal"] as const);
    const types = [
      [
        "item.create",
        {
          itemId: id(),
          kind,
          title: `Thing ${n}`,
          parentId: r.chance(0.2) && items().length ? r.pick(items()).id : null,
          visibility: r.chance(0.2) ? "owner" : "space",
          dueOn: kind === "habit" ? null : day(d + r.int(5)),
          timesPerWeek: kind === "habit" ? 1 + r.int(7) : null,
          repeat:
            kind === "todo" && r.chance(0.5)
              ? r.pick([
                  { kind: "days", every: 1 + r.int(3) },
                  { kind: "week", days: [1, 3, 5] },
                  { kind: "month" },
                ])
              : null,
          notes: r.chance(0.3) ? "notes" : "",
        },
      ],
      [
        "item.edit",
        {
          itemId: itemId(),
          ...(r.chance(0.5) ? { title: `Renamed ${n}` } : { notes: `n${n}` }),
          ...(r.chance(0.3) ? { dueOn: day(d + r.int(9)) } : {}),
        },
      ],
      [
        "space.edit",
        r.pick([
          { name: `Home ${n}` },
          { purpose: `P ${n}` },
          { color: "teal" },
          { color: null },
          { symbol: { kind: "icon", name: "leaf" } },
          { symbol: { kind: "emoji", value: "💪" } },
          { symbol: null },
        ]),
      ],
      ["item.visibility", { itemId: itemId(), visibility: r.pick(["space", "owner"]) }],
      ["item.complete", { itemId: itemId(), on: day(d - r.int(3)) }],
      ["item.complete", { itemId: itemId(), on: day(d) }],
      ["item.complete", { itemId: itemId(), on: day(d) }],
      ["item.reopen", { itemId: itemId(), on: day(d - r.int(3)) }],
      ["item.reopen", { itemId: itemId(), on: day(d) }],
      ["item.delete", { itemId: itemId() }],
      ["item.skip", { itemId: itemId(), on: day(d + r.int(2)), reason: r.chance(0.5) ? "busy" : null }],
      ["item.unskip", { itemId: itemId(), on: day(d) }],
      ["item.wont", { itemId: itemId(), reason: null }],
      ["item.update", { itemId: itemId(), body: `Update ${n}` }],
      ["message.send", { messageId: id(), body: `Hello ${n}` }],
      ["message.send", { messageId: id(), body: `Hello ${n}` }],
      ["message.send", { messageId: id(), body: `Hello ${n}` }],
      ["reflection.post", { messageId: id(), wins: "w", blockers: "", next: "" }],
      ["nudge.send", { messageId: id(), targetId: r.pick(PEOPLE) }],
      ["nudge.undo", { messageId: s.messages.filter((m) => m.kind === "nudge").at(-1)?.id ?? msgId() }],
      ["nudge.undo", { messageId: s.messages.filter((m) => m.kind === "nudge").at(-1)?.id ?? msgId() }],
      ["nudge.send", { messageId: id(), targetId: r.pick(PEOPLE) }],
      ["nudge.ending", { text: r.pick(["", "owes a coffee"]) }],
      ["reaction.toggle", { messageId: msgId(), emoji: r.pick(EMOJI) }],
      ["reaction.toggle", { messageId: msgId(), emoji: r.pick(EMOJI) }],
    ] as const;
    const [type, payload] = r.pick(types);
    const parsed = Command.safeParse({ id: id(), at: at(), type, payload });
    if (!parsed.success) continue;
    const out = decide(s, parsed.data, actor);
    if (!out.ok) continue;
    for (const e of out.events) put({ ...e, commandId: r.chance(0.9) ? parsed.data.id : null });
  }
  return log;
}

const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];

describe("applyEvents is the same as applying one event at a time", () => {
  it("makes logs that use every event type", () => {
    const seen = new Set<string>();
    for (const seed of SEEDS) for (const e of makeLog(seed, 700)) seen.add(e.type);
    expect([...seen].sort()).toEqual(
      [
        "item.arrived",
        "item.completed",
        "item.created",
        "item.deleted",
        "item.edited",
        "item.moved",
        "item.reopened",
        "item.skipped",
        "item.unskipped",
        "item.visibility",
        "item.wont",
        "member.erased",
        "member.joined",
        "member.removed",
        "message.posted",
        "nudge.ending",
        "nudge.undone",
        "reaction.toggled",
        "space.created",
        "space.edited",
      ].sort(),
    );
  });

  it.each(SEEDS)("seed %i, from the start and from earlier results, at many cut points", (seed) => {
    const log = deepFreeze(makeLog(seed, 700));
    const rand = rng(seed + 99);
    const cuts = [0, 1, 2, ...Array.from({ length: 30 }, () => rand.int(log.length)), log.length];
    for (const from of cuts) {
      // The start is a state reached the slow way, frozen all the way down, so a change to it throws.
      const start = deepFreeze(reduce(emptySpace(), log.slice(0, from)));
      for (const to of [from, from + 1, from + 2, log.length, from + rand.int(log.length - from + 1)]) {
        const events = log.slice(from, to);
        same(applyEvents(start, events), reduce(start, events));
      }
    }
    // Also in several batches in a row, each continuing from the last result.
    let a = emptySpace();
    let b = emptySpace();
    for (let i = 0; i < log.length; i += 1 + rand.int(60)) {
      const chunk = log.slice(i, i + 1 + rand.int(60));
      a = applyEvents(a, chunk);
      b = reduce(b, chunk);
      same(a, b);
    }
  });

  it("ignores events at or below the current number, like applyEvent", () => {
    const log = deepFreeze(makeLog(3, 200));
    const done = applyEvents(emptySpace(), log);
    same(applyEvents(done, log), done);
    expect(applyEvents(done, log)).toBe(done);
    expect(applyEvents(done, [])).toBe(done);
  });
});

describe("applyEvents never changes anything it was given or returned earlier", () => {
  it("leaves the start, the events and their payloads untouched (frozen all the way down)", () => {
    for (const seed of SEEDS) {
      const log = deepFreeze(makeLog(seed, 500));
      const start = deepFreeze(emptySpace());
      expect(() => applyEvents(start, log)).not.toThrow();
      expect(start).toEqual(emptySpace());
    }
  });

  it("gives back a new state object whenever it applied anything", () => {
    const log = deepFreeze(makeLog(2, 100));
    let s = emptySpace();
    for (const e of log) {
      const next = applyEvents(s, [e]);
      expect(next).not.toBe(s);
      s = next;
    }
  });

  it("keeps a result safe to continue from: later runs never change it", () => {
    for (const seed of SEEDS) {
      const log = makeLog(seed, 500);
      const half = log.length >> 1;
      const first = applyEvents(emptySpace(), log.slice(0, half));
      const before = JSON.stringify(first);
      const continued = applyEvents(first, log.slice(half));
      expect(JSON.stringify(first)).toBe(before);
      // The result of the second run is again safe: freezing the first result makes any change to it throw.
      deepFreeze(first);
      expect(() => applyEvents(first, log.slice(half))).not.toThrow();
      same(continued, reduce(first, log.slice(half)));
    }
  });

  it("two runs from the same start share no collection that could still be changed", () => {
    for (const seed of SEEDS) {
      const log = deepFreeze(makeLog(seed, 400));
      const start = deepFreeze(reduce(emptySpace(), log.slice(0, 150)));
      const x = applyEvents(start, log.slice(150));
      const y = applyEvents(start, log.slice(150));
      const inX = objects(x);
      for (const o of objects(y)) if (inX.has(o)) expect(Object.isFrozen(o)).toBe(true);
      // Changing one result in place does not show in the other.
      const copy = JSON.stringify(y);
      for (const k of Object.keys(x.items)) delete x.items[k];
      x.messages.length = 0;
      expect(JSON.stringify(y)).toBe(copy);
    }
  });

  it("does not hand out arrays or items taken from an event's payload where they could be changed", () => {
    const log = makeLog(5, 600);
    const frozenLog = deepFreeze(log);
    const result = applyEvents(emptySpace(), frozenLog);
    const fromEvents = new Set<object>();
    for (const e of frozenLog) objects(e, fromEvents);
    for (const o of objects(result)) if (fromEvents.has(o)) expect(Object.isFrozen(o)).toBe(true);
    // Changing the result in place must not throw on a shared frozen object only if it is not shared at the top.
    expect(fromEvents.has(result.messages)).toBe(false);
    expect(fromEvents.has(result.items)).toBe(false);
  });
});

describe("replaying a long log takes time in step with its length", () => {
  const chatLog = (count: number): SpaceEvent[] => {
    const log: SpaceEvent[] = [];
    let seq = 0;
    const at = "2026-03-01T10:00:00.000Z";
    const base = { commandId: null, at, actorId: PEOPLE[0]! };
    const put = (e: object) => log.push({ ...base, ...e, seq: ++seq } as SpaceEvent);
    put({ type: "member.joined", payload: { member: { userId: PEOPLE[0], role: "owner", name: "A" } } });
    for (let i = 0; i < count / 4; i++) {
      const item = ulid(10_000_000 + i);
      const msg = ulid(i);
      const dayN = day(i % 50);
      put({
        type: "item.created",
        payload: {
          item: {
            id: item,
            kind: "todo",
            title: "t",
            ownerId: PEOPLE[0],
            parentId: null,
            visibility: "space",
            status: "open",
            dueOn: dayN,
            dueTime: null,
            timesPerWeek: null,
            doneOn: [],
            skippedOn: [],
            notes: "",
            repeat: { kind: "days", every: 1 },
            createdAt: at,
          },
        },
      });
      put({ type: "item.completed", commandId: ulid(20_000_000 + i), payload: { itemId: item, on: dayN } });
      put({
        type: "message.posted",
        payload: {
          message: {
            id: msg,
            seq: 0,
            authorId: PEOPLE[0],
            kind: "chat",
            body: "x",
            itemId: null,
            createdAt: at,
          },
        },
      });
      put({
        type: "reaction.toggled",
        payload: { messageId: msg, emoji: "👍", userId: PEOPLE[0], on: true },
      });
    }
    return deepFreeze(log);
  };
  const best = (log: SpaceEvent[]) => {
    let min = Infinity;
    for (let i = 0; i < 3; i++) {
      const t = clock.now();
      applyEvents(emptySpace(), log);
      min = Math.min(min, clock.now() - t);
    }
    return min;
  };

  it("4 times the events cost about 4 times, far below what copying everything each time costs", () => {
    const small = chatLog(2_500);
    const large = chatLog(10_000);
    best(small); // warm up
    const ratio = best(large) / best(small);
    // Linear is 4 (up to 7 on a busy machine). Copying the collections each time measured 43 to 49.
    expect(ratio).toBeLessThan(15);
  }, 60_000);
});
