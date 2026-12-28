import { Command, type CommandInput, SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import {
  applyEvents,
  canSee,
  decide,
  decideArrive,
  decideMoveOut,
  decideRemove,
  emptySpace,
  forgetPlan,
  leavesWith,
  newId,
  nextRepeat,
  normalizeSpace,
  readReflection,
  reflectionDue,
  type SpaceState,
  sequence,
  viewFor,
  weekProgress,
} from "../src";

const AT = "2026-10-10T09:00:00.000Z";
const emptySpaceLike = (s: SpaceState): SpaceState => ({ ...s, items: {} });
const cmd = (c: Omit<CommandInput, "id" | "at">) => Command.parse({ id: newId(), at: AT, ...c });

function space(): SpaceState {
  const events: SpaceEvent[] = [
    {
      seq: 1,
      type: "space.created",
      actorId: "maya",
      commandId: null,
      at: AT,
      payload: { name: "Life", purpose: "Family" },
    },
    {
      seq: 2,
      type: "member.joined",
      actorId: "maya",
      commandId: null,
      at: AT,
      payload: { member: { userId: "maya", role: "owner", name: "Maya" } },
    },
    {
      seq: 3,
      type: "member.joined",
      actorId: "maya",
      commandId: null,
      at: AT,
      payload: { member: { userId: "jordan", role: "supporter", name: "Jordan" } },
    },
  ];
  return applyEvents(emptySpace(), events);
}

function run(state: SpaceState, c: Command, actor = "maya") {
  const d = decide(state, c, actor);
  if (!d.ok) throw new Error(d.reason);
  const events = sequence(d.events, state.seq);
  return { state: applyEvents(state, events), events };
}

describe("decide + apply", () => {
  it("creates and completes a to-do, posting a completion line to the chat", () => {
    const itemId = newId();
    let s = run(
      space(),
      cmd({ type: "item.create", payload: { itemId, kind: "todo", title: "Pay rent" } }),
    ).state;
    const r = run(s, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-10" } }));
    s = r.state;
    expect(s.items[itemId]?.status).toBe("done");
    expect(r.events.map((e) => e.type)).toEqual(["item.completed", "message.posted"]);
    expect(s.messages.at(-1)).toMatchObject({ kind: "completion", body: "Pay rent", seq: r.events[1]!.seq });
  });

  it("counts habit check-offs per week and ignores a second check-off on the same day", () => {
    const itemId = newId();
    let s = run(
      space(),
      cmd({ type: "item.create", payload: { itemId, kind: "habit", title: "Gym", timesPerWeek: 4 } }),
    ).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-05" } })).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-07" } })).state;
    const again = decide(s, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-07" } }), "maya");
    expect(again).toEqual({ ok: true, events: [] });
    expect(weekProgress(s.items[itemId]!, "2026-10-10")).toEqual({ done: 2, target: 4 });
    expect(weekProgress(s.items[itemId]!, "2026-10-12")).toEqual({ done: 0, target: 4 });
  });

  it("only lets the item's owner change it, and only members act at all", () => {
    const itemId = newId();
    const s = run(
      space(),
      cmd({ type: "item.create", payload: { itemId, kind: "todo", title: "Dentist" } }),
    ).state;
    expect(
      decide(s, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-10" } }), "jordan"),
    ).toMatchObject({ ok: false });
    expect(
      decide(s, cmd({ type: "message.send", payload: { messageId: newId(), body: "hi" } }), "stranger"),
    ).toMatchObject({ ok: false });
  });

  it("keeps private items out of the chat and away from other members", () => {
    const itemId = newId();
    const r1 = run(
      space(),
      cmd({
        type: "item.create",
        payload: { itemId, kind: "todo", title: "Renew passport", visibility: "owner" },
      }),
    );
    const r2 = run(r1.state, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-10" } }));
    expect(r2.events.map((e) => e.type)).toEqual(["item.completed"]);
    for (const e of [...r1.events, ...r2.events]) {
      expect(canSee(r2.state, "maya", e)).toBe(true);
      expect(canSee(r2.state, "jordan", e)).toBe(false);
    }
    expect(viewFor(r2.state, "jordan").items[itemId]).toBeUndefined();
  });

  it("toggles reactions on and off", () => {
    const messageId = newId();
    let s = run(
      space(),
      cmd({ type: "message.send", payload: { messageId, body: "Flights booked!" } }),
    ).state;
    s = run(s, cmd({ type: "reaction.toggle", payload: { messageId, emoji: "🎉" } }), "jordan").state;
    expect(s.reactions[messageId]).toEqual({ "🎉": ["jordan"] });
    s = run(s, cmd({ type: "reaction.toggle", payload: { messageId, emoji: "🎉" } }), "jordan").state;
    expect(s.reactions[messageId]).toEqual({});
  });

  it("treats a resent message as a no-op and ignores replayed events", () => {
    const messageId = newId();
    const c = cmd({ type: "message.send", payload: { messageId, body: "hello" } });
    const r = run(space(), c);
    expect(decide(r.state, c, "maya")).toEqual({ ok: true, events: [] });
    expect(applyEvents(r.state, r.events)).toBe(r.state);
  });
});

describe("editing, finish days and skips", () => {
  const create = (s: SpaceState, payload: Record<string, unknown>) => {
    const itemId = newId();
    return {
      itemId,
      ...run(
        s,
        cmd({ type: "item.create", payload: { itemId, title: "Thing", kind: "todo", ...payload } } as never),
      ),
    };
  };

  it("records the day a to-do was finished", () => {
    const { itemId, state } = create(space(), { dueOn: "2026-10-01" });
    const done = run(state, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-10" } })).state;
    expect(done.items[itemId]).toMatchObject({ status: "done", doneOn: ["2026-10-10"] });
  });

  it("skipping a habit twice in a day posts once", () => {
    const { itemId, state } = create(space(), { kind: "habit", timesPerWeek: 3 });
    const once = run(state, cmd({ type: "item.skip", payload: { itemId, on: "2026-10-10" } }));
    expect(once.state.items[itemId]?.skippedOn).toEqual(["2026-10-10"]);
    const twice = run(once.state, cmd({ type: "item.skip", payload: { itemId, on: "2026-10-10" } }));
    expect(twice.events).toEqual([]);
  });

  it("edits the title, day and time of a to-do", () => {
    const { itemId, state } = create(space(), { dueOn: "2026-10-12" });
    const edited = run(
      state,
      cmd({
        type: "item.edit",
        payload: { itemId, title: "Dentist", dueOn: "2026-10-16", dueTime: "15:00" },
      }),
    );
    expect(edited.state.items[itemId]).toMatchObject({
      title: "Dentist",
      dueOn: "2026-10-16",
      dueTime: "15:00",
    });
    // Clearing the day clears the time.
    const cleared = run(edited.state, cmd({ type: "item.edit", payload: { itemId, dueOn: null } }));
    expect(cleared.state.items[itemId]).toMatchObject({ dueOn: null, dueTime: null });
  });

  it("an edit that changes nothing produces no event", () => {
    const { itemId, state } = create(space(), { title: "Same" });
    expect(run(state, cmd({ type: "item.edit", payload: { itemId, title: "Same" } })).events).toEqual([]);
  });

  it("refuses edits that don't fit the item", () => {
    const { itemId: habit, state } = create(space(), { kind: "habit", timesPerWeek: 3 });
    expect(
      decide(state, cmd({ type: "item.edit", payload: { itemId: habit, dueOn: "2026-10-16" } }), "maya").ok,
    ).toBe(false);
    const { itemId: todo, state: s2 } = create(state, {});
    expect(
      decide(s2, cmd({ type: "item.edit", payload: { itemId: todo, timesPerWeek: 2 } }), "maya").ok,
    ).toBe(false);
    expect(
      decide(s2, cmd({ type: "item.edit", payload: { itemId: todo, dueTime: "09:00" } }), "maya").ok,
    ).toBe(false);
    expect(
      decide(s2, cmd({ type: "item.edit", payload: { itemId: todo, title: "Mine now" } }), "jordan").ok,
    ).toBe(false);
  });

  it("won't edit a finished item", () => {
    const { itemId, state } = create(space(), {});
    const done = run(state, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-10" } })).state;
    expect(decide(done, cmd({ type: "item.edit", payload: { itemId, title: "New" } }), "maya").ok).toBe(
      false,
    );
  });

  it("changes a habit's times per week", () => {
    const { itemId, state } = create(space(), { kind: "habit", timesPerWeek: 3 });
    const edited = run(state, cmd({ type: "item.edit", payload: { itemId, timesPerWeek: 5 } }));
    expect(edited.state.items[itemId]?.timesPerWeek).toBe(5);
  });

  it("keeps edits to private items from other members", () => {
    const { itemId, state } = create(space(), { visibility: "owner" });
    const { events, state: after } = run(
      state,
      cmd({ type: "item.edit", payload: { itemId, title: "Secret" } }),
    );
    expect(canSee(after, "jordan", events[0]!)).toBe(false);
    expect(canSee(after, "maya", events[0]!)).toBe(true);
  });

  it("reads items saved before times and skips existed", () => {
    const old = { ...space(), seq: 3 };
    const legacy = {
      seq: 4,
      type: "item.created",
      actorId: "maya",
      commandId: null,
      at: AT,
      payload: {
        item: {
          id: newId(),
          kind: "todo",
          title: "Old",
          ownerId: "maya",
          parentId: null,
          visibility: "space",
          status: "open",
          dueOn: null,
          timesPerWeek: null,
          doneOn: [],
          createdAt: AT,
        },
      },
    } as unknown as SpaceEvent;
    const s = applyEvents(old, [legacy]);
    const item = Object.values(s.items)[0]!;
    expect(item.dueTime).toBeNull();
    expect(item.skippedOn).toEqual([]);
  });

  it("refuses a time without a day when creating", () => {
    expect(
      decide(
        space(),
        cmd({
          type: "item.create",
          payload: { itemId: newId(), kind: "todo", title: "x", dueTime: "09:00" },
        }),
        "maya",
      ).ok,
    ).toBe(false);
  });
});

describe("space details", () => {
  it("lets the owner rename and recolor, and ignores no-op edits", () => {
    const s = run(space(), cmd({ type: "space.edit", payload: { name: "Home", color: "teal" } })).state;
    expect(s).toMatchObject({ name: "Home", color: "teal" });
    expect(run(s, cmd({ type: "space.edit", payload: { name: "Home" } })).events).toEqual([]);
  });

  it("won't let a supporter change them", () => {
    expect(decide(space(), cmd({ type: "space.edit", payload: { name: "Mine" } }), "jordan").ok).toBe(false);
  });

  it("keeps a picked color through a rename and can return to automatic and pick again", () => {
    const picked = run(space(), cmd({ type: "space.edit", payload: { color: "teal" } })).state;
    const renamed = run(picked, cmd({ type: "space.edit", payload: { name: "Home" } })).state;
    expect(renamed.color).toBe("teal");
    expect(decide(renamed, cmd({ type: "space.edit", payload: { color: null } }), "jordan").ok).toBe(false);
    const automatic = run(renamed, cmd({ type: "space.edit", payload: { color: null } }));
    expect(automatic.events[0]).toMatchObject({
      type: "space.edited",
      payload: { changes: { color: null } },
    });
    expect(automatic.state.color).toBeNull();
    expect(canSee(automatic.state, "jordan", automatic.events[0]!)).toBe(true);
    expect(run(automatic.state, cmd({ type: "space.edit", payload: { color: null } })).events).toEqual([]);
    expect(run(automatic.state, cmd({ type: "space.edit", payload: { color: "pink" } })).state.color).toBe(
      "pink",
    );
  });

  it("reads old edit events with a color or without one", () => {
    const old = { seq: 4, type: "space.edited", actorId: "maya", commandId: null, at: AT };
    const events = [
      SpaceEvent.parse({ ...old, payload: { changes: { color: "amber" } } }),
      SpaceEvent.parse({ ...old, seq: 5, payload: { changes: { purpose: "Us" } } }),
    ];
    expect(applyEvents(space(), events)).toMatchObject({ color: "amber", purpose: "Us" });
  });

  it("everyone in the space sees the change", () => {
    const { state, events } = run(space(), cmd({ type: "space.edit", payload: { purpose: "Us" } }));
    expect(canSee(state, "jordan", events[0]!)).toBe(true);
  });

  it("reads spaces saved before colors existed", () => {
    const { color: _, ...old } = space();
    expect(normalizeSpace(old as SpaceState).color).toBeNull();
  });
});

describe("a symbol this version doesn't know, in the log", () => {
  // The room reads its log as stored, a device reads it parsed, and both load saved copies. All must agree.
  it("reads the same from a replay as from a saved copy", () => {
    const before = space();
    const event = {
      id: newId(),
      seq: before.seq + 1,
      at: AT,
      actorId: "maya",
      commandId: null,
      type: "space.edited",
      payload: { changes: { name: "Home", symbol: { kind: "emoji", value: "not yet known" } } },
    } as unknown as SpaceEvent;
    const replayed = applyEvents(before, [event]);
    expect(replayed).toMatchObject({ name: "Home", symbol: null });
    expect(normalizeSpace(JSON.parse(JSON.stringify(replayed))).symbol).toEqual(replayed.symbol);
  });
});

describe("a space's symbol", () => {
  const edit = (payload: Record<string, unknown>) => cmd({ type: "space.edit", payload } as never);
  /** A command that skipped the schema, as a hand-made or future client could send it. */
  const raw = (symbol: unknown) =>
    ({ id: newId(), at: AT, type: "space.edit", payload: { symbol } }) as unknown as Command;
  const icon = { kind: "icon", name: "boat" } as const;

  it("starts without one, and the owner picks an icon or an emoji", () => {
    expect(space().symbol).toBeNull();
    const first = run(space(), edit({ symbol: icon }));
    expect(first.state.symbol).toEqual(icon);
    expect(first.events[0]).toMatchObject({ type: "space.edited", payload: { changes: { symbol: icon } } });
    const emoji = { kind: "emoji", value: "💪🏽" } as const;
    expect(run(first.state, edit({ symbol: emoji })).state.symbol).toEqual(emoji);
  });

  it("everyone in the space gets the event", () => {
    const { state, events } = run(space(), edit({ symbol: icon }));
    expect(canSee(state, "jordan", events[0]!)).toBe(true);
    expect(viewFor(state, "jordan").symbol).toEqual(icon);
  });

  it("is for owners only", () => {
    const d = decide(space(), edit({ symbol: icon }), "jordan");
    expect(d.ok).toBe(false);
    expect(decide(space(), edit({ symbol: null }), "jordan").ok).toBe(false);
    expect(decide(space(), edit({ symbol: icon }), "stranger").ok).toBe(false);
  });

  it("ignores a no-op, returns to automatic with null, and keeps color and name untouched", () => {
    const picked = run(space(), edit({ color: "teal", symbol: icon })).state;
    expect(run(picked, edit({ symbol: icon })).events).toEqual([]);
    const renamed = run(picked, edit({ name: "Home" })).state;
    expect(renamed).toMatchObject({ symbol: icon, color: "teal", name: "Home" });
    const auto = run(renamed, edit({ symbol: null }));
    expect(auto.state).toMatchObject({ symbol: null, color: "teal" });
    expect(auto.events[0]).toMatchObject({ payload: { changes: { symbol: null } } });
    expect(run(auto.state, edit({ symbol: null })).events).toEqual([]);
    // Picking the same emoji twice is also nothing.
    const e = run(space(), edit({ symbol: { kind: "emoji", value: "🌿" } })).state;
    expect(run(e, edit({ symbol: { kind: "emoji", value: "🌿" } })).events).toEqual([]);
  });

  const refused: unknown[] = [
    { kind: "icon", name: "rocket" },
    { kind: "icon", name: "" },
    { kind: "icon", name: "😀" },
    { kind: "emoji", value: "house" },
    { kind: "emoji", value: "" },
    { kind: "emoji", value: "a" },
    { kind: "emoji", value: "7" },
    { kind: "emoji", value: "😀😀" },
    { kind: "emoji", value: "🇨🇦🇨🇦" },
    { kind: "emoji", value: "😀​" },
    { kind: "emoji", value: "👩".repeat(30) },
    { kind: "emoji", value: Array(40).fill("😀").join("‍") },
    { kind: "emoji", value: "👍🏽🏽" },
    { kind: "emoji", value: "🏠🏽" },
    { kind: "emoji", value: "😀‍🏠‍🚗‍🍕" },
    { kind: "emoji", value: "🇫🇺" },
    { kind: "emoji", value: "🏴\u{E0068}\u{E0065}\u{E006C}\u{E006C}\u{E006F}\u{E007F}" },
    { kind: "emoji", value: 5 },
    { kind: "mystery", value: "🏠" },
    "🏠",
    "house",
    5,
    [],
    {},
  ];
  it("refuses, in decide itself, anything that is not a listed icon or one emoji", () => {
    for (const symbol of refused) {
      expect(decide(space(), raw(symbol), "maya").ok, JSON.stringify(symbol)).toBe(false);
    }
  });

  it("refuses them at the schema too", () => {
    for (const symbol of refused) {
      expect(Command.safeParse(raw(symbol)).success, JSON.stringify(symbol)).toBe(false);
    }
  });

  it("stores only what was checked", () => {
    const d = decide(space(), raw({ kind: "emoji", value: "🏠", name: "house", extra: 1 }), "maya");
    if (!d.ok) throw new Error(d.reason);
    expect(d.events[0]).toMatchObject({ payload: { changes: { symbol: { kind: "emoji", value: "🏠" } } } });
    expect(JSON.stringify(d.events[0])).not.toContain("extra");
  });

  it("reads old edit events, and old saved copies, without a symbol", () => {
    const old = { seq: 4, type: "space.edited", actorId: "maya", commandId: null, at: AT };
    const events = [
      SpaceEvent.parse({ ...old, payload: { changes: { color: "amber" } } }),
      SpaceEvent.parse({ ...old, seq: 5, payload: { changes: { symbol: icon } } }),
    ];
    expect(applyEvents(space(), events)).toMatchObject({ color: "amber", symbol: icon });
    const { symbol: _, ...before } = space();
    expect(normalizeSpace(before as SpaceState).symbol).toBeNull();
    expect(normalizeSpace({ ...space(), symbol: icon }).symbol).toEqual(icon);
    // A copy that holds something that is not a symbol reads as no symbol.
    expect(normalizeSpace({ ...space(), symbol: { kind: "emoji", value: "zz" } as never }).symbol).toBeNull();
  });
});

describe("a member deleting their account", () => {
  const erased = (s: SpaceState, userId: string): SpaceEvent => ({
    seq: s.seq + 1,
    type: "member.erased",
    actorId: userId,
    commandId: null,
    at: AT,
    payload: { userId },
  });

  it("takes their items, messages and reactions with them and leaves everyone else's", () => {
    const jordansItem = newId();
    const jordansNote = newId();
    const mayasNote = newId();
    let s = space();
    s = run(
      s,
      cmd({
        type: "item.create",
        payload: { itemId: jordansItem, kind: "todo", title: "Run", visibility: "space" },
      }),
      "jordan",
    ).state;
    s = run(
      s,
      cmd({ type: "item.complete", payload: { itemId: jordansItem, on: "2026-10-10" } }),
      "jordan",
    ).state;
    s = run(
      s,
      cmd({ type: "message.send", payload: { messageId: jordansNote, body: "hi" } }),
      "jordan",
    ).state;
    s = run(s, cmd({ type: "message.send", payload: { messageId: mayasNote, body: "hey" } })).state;
    s = run(
      s,
      cmd({ type: "reaction.toggle", payload: { messageId: mayasNote, emoji: "🎉" } }),
      "jordan",
    ).state;
    s = run(s, cmd({ type: "reaction.toggle", payload: { messageId: mayasNote, emoji: "👍" } })).state;
    s = run(s, cmd({ type: "reaction.toggle", payload: { messageId: jordansNote, emoji: "👍" } })).state;

    const after = applyEvents(s, [erased(s, "jordan")]);
    expect(after.members.jordan).toBeUndefined();
    expect(after.members.maya).toBeDefined();
    expect(after.items[jordansItem]).toBeUndefined();
    expect(after.messages.map((m) => m.id)).toEqual([mayasNote]);
    expect(after.reactions).toEqual({ [mayasNote]: { "👍": ["maya"] } });
    expect(
      decide(after, cmd({ type: "message.send", payload: { messageId: newId(), body: "?" } }), "jordan").ok,
    ).toBe(false);
  });

  it("is sent to everyone in the space", () => {
    const s = space();
    const e = erased(s, "jordan");
    expect(canSee(applyEvents(s, [e]), "maya", e)).toBe(true);
  });
});

describe("making an item private or shared after creating it", () => {
  function withGoal() {
    const goalId = newId();
    const stepId = newId();
    let s = run(
      space(),
      cmd({ type: "item.create", payload: { itemId: goalId, kind: "goal", title: "Launch v1" } }),
    ).state;
    s = run(
      s,
      cmd({
        type: "item.create",
        payload: { itemId: stepId, kind: "todo", title: "Ship", parentId: goalId },
      }),
    ).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId: stepId, on: "2026-10-10" } })).state;
    const line = s.messages.at(-1)!;
    s = run(
      s,
      cmd({ type: "reaction.toggle", payload: { messageId: line.id, emoji: "🎉" } }),
      "jordan",
    ).state;
    return { s, goalId, stepId, line };
  }

  it("going private takes the goal's steps, chat lines and reactions off other members' view", () => {
    const { s, goalId, stepId, line } = withGoal();
    const r = run(s, cmd({ type: "item.visibility", payload: { itemId: goalId, visibility: "owner" } }));
    expect(r.events).toHaveLength(1);
    const e = r.events[0]!;
    expect(e.type === "item.visibility" && e.payload).toMatchObject({
      itemIds: [goalId, stepId],
      items: [],
      messages: [],
    });
    // The event names IDs only, so it goes to everyone and their devices drop the items.
    expect(canSee(r.state, "jordan", e)).toBe(true);
    const jordan = viewFor(applyEvents(s, r.events), "jordan");
    expect(jordan.items[goalId]).toBeUndefined();
    expect(jordan.items[stepId]).toBeUndefined();
    expect(jordan.messages.some((m) => m.id === line.id)).toBe(false);
    expect(jordan.reactions[line.id]).toBeUndefined();
    expect(viewFor(r.state, "maya").items[stepId]?.visibility).toBe("owner");
    // Jordan can't react to the hidden line any more.
    expect(
      decide(
        r.state,
        cmd({ type: "reaction.toggle", payload: { messageId: line.id, emoji: "👍" } }),
        "jordan",
      ),
    ).toMatchObject({ ok: false });
  });

  it("going shared again brings back the items, lines and reactions for a device that dropped them", () => {
    const { s, goalId, stepId, line } = withGoal();
    const hidden = run(s, cmd({ type: "item.visibility", payload: { itemId: goalId, visibility: "owner" } }));
    const jordanDevice = viewFor(hidden.state, "jordan");
    const shown = run(
      hidden.state,
      cmd({ type: "item.visibility", payload: { itemId: goalId, visibility: "space" } }),
    );
    const e = shown.events[0]!;
    expect(canSee(shown.state, "jordan", e)).toBe(true);
    const after = viewFor(applyEvents(jordanDevice, shown.events), "jordan");
    expect(after.items[goalId]).toMatchObject({ title: "Launch v1", visibility: "space" });
    expect(after.items[stepId]).toMatchObject({ status: "done", visibility: "space" });
    expect(after.messages.find((m) => m.id === line.id)).toMatchObject({ kind: "completion" });
    expect(after.reactions[line.id]).toEqual({ "🎉": ["jordan"] });
    // The same as a new device that reads the whole log now.
    expect(after.items).toEqual(viewFor(shown.state, "jordan").items);
    expect(after.messages).toEqual(viewFor(shown.state, "jordan").messages);
  });

  it("an item created private and shared later reaches the others whole", () => {
    const itemId = newId();
    let r = run(
      space(),
      cmd({
        type: "item.create",
        payload: { itemId, kind: "habit", title: "Run", timesPerWeek: 3, visibility: "owner" },
      }),
    );
    const created = r.events;
    r = run(r.state, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-09" } }));
    const jordanDevice = viewFor(applyEvents(r.state, []), "jordan");
    expect(jordanDevice.items[itemId]).toBeUndefined();
    const shared = run(r.state, cmd({ type: "item.visibility", payload: { itemId, visibility: "space" } }));
    const after = applyEvents(jordanDevice, shared.events);
    expect(after.items[itemId]).toMatchObject({ doneOn: ["2026-10-09"], visibility: "space" });
    expect(canSee(shared.state, "jordan", created[0]!)).toBe(true);
  });

  it("while private, a shared-again event isn't sent to the others", () => {
    const { s, goalId } = withGoal();
    let r = run(s, cmd({ type: "item.visibility", payload: { itemId: goalId, visibility: "owner" } }));
    r = run(r.state, cmd({ type: "item.visibility", payload: { itemId: goalId, visibility: "space" } }));
    const sharedEvent = r.events[0]!;
    r = run(r.state, cmd({ type: "item.visibility", payload: { itemId: goalId, visibility: "owner" } }));
    // Read later (on a new device), the shared event would carry titles of an item that's private now.
    expect(canSee(r.state, "jordan", sharedEvent)).toBe(false);
    expect(canSee(r.state, "maya", sharedEvent)).toBe(true);
  });

  it("only the owner changes it, steps follow their goal, and no change means no event", () => {
    const { s, goalId, stepId } = withGoal();
    expect(
      decide(s, cmd({ type: "item.visibility", payload: { itemId: goalId, visibility: "owner" } }), "jordan"),
    ).toMatchObject({ ok: false });
    expect(
      decide(s, cmd({ type: "item.visibility", payload: { itemId: stepId, visibility: "owner" } }), "maya"),
    ).toMatchObject({ ok: false, reason: expect.stringContaining("goal") });
    expect(
      decide(s, cmd({ type: "item.visibility", payload: { itemId: goalId, visibility: "space" } }), "maya"),
    ).toEqual({ ok: true, events: [] });
  });

  it("a new step under a private goal is private too", () => {
    const goalId = newId();
    const stepId = newId();
    let s = run(
      space(),
      cmd({
        type: "item.create",
        payload: { itemId: goalId, kind: "goal", title: "Raise", visibility: "owner" },
      }),
    ).state;
    s = run(
      s,
      cmd({
        type: "item.create",
        payload: { itemId: stepId, kind: "todo", title: "Deck", parentId: goalId },
      }),
    ).state;
    expect(s.items[stepId]?.visibility).toBe("owner");
  });

  it("steps go one level deep, under your own goal", () => {
    const { s, goalId, stepId } = withGoal();
    const step = (parentId: string, kind: "todo" | "goal" = "todo") =>
      cmd({ type: "item.create", payload: { itemId: newId(), kind, title: "x", parentId } });
    expect(decide(s, step(goalId, "goal"), "maya")).toMatchObject({ ok: false });
    expect(decide(s, step(stepId), "maya")).toMatchObject({ ok: false });
    expect(decide(s, step(goalId), "jordan")).toMatchObject({ ok: false });
  });

  it("leaves someone else's step alone, from data saved before that was refused", () => {
    const { s, goalId } = withGoal();
    const theirs = newId();
    const created = applyEvents(
      s,
      sequence(
        [
          {
            type: "item.created",
            actorId: "jordan",
            commandId: null,
            at: AT,
            payload: {
              item: {
                id: theirs,
                kind: "todo",
                title: "Jordan's",
                ownerId: "jordan",
                parentId: goalId,
                visibility: "space",
                status: "open",
                dueOn: null,
                dueTime: null,
                timesPerWeek: null,
                doneOn: [],
                skippedOn: [],
                notes: "",
                repeat: null,
                createdAt: AT,
              },
            },
          },
        ],
        s.seq,
      ),
    );
    const r = run(
      created,
      cmd({ type: "item.visibility", payload: { itemId: goalId, visibility: "owner" } }),
    );
    expect(r.state.items[theirs]?.visibility).toBe("space");
  });
});

describe("moving an item to another space", () => {
  const base = { commandId: newId(), at: AT };
  function goal(visibility: "space" | "owner" = "space") {
    const goalId = newId();
    const stepId = newId();
    let s = run(
      space(),
      cmd({ type: "item.create", payload: { itemId: goalId, kind: "goal", title: "Launch", visibility } }),
    ).state;
    s = run(
      s,
      cmd({
        type: "item.create",
        payload: { itemId: stepId, kind: "todo", title: "Ship", parentId: goalId },
      }),
    ).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId: stepId, on: "2026-10-10" } })).state;
    return { s, goalId, stepId };
  }

  it("takes a goal with its steps and their history, and drops them here", () => {
    const { s, goalId, stepId } = goal();
    const out = decideMoveOut(s, goalId, "maya", base);
    if (!out.ok) throw new Error(out.reason);
    expect(out.items.map((i) => i.id)).toEqual([goalId, stepId]);
    const after = applyEvents(s, sequence([out.event], s.seq));
    expect(after.items[goalId]).toBeUndefined();
    expect(after.items[stepId]).toBeUndefined();
    expect(canSee(after, "jordan", sequence([out.event], s.seq)[0]!)).toBe(true);

    const there = space();
    const arrive = decideArrive(there, out.items, "maya", base);
    if (!arrive.ok) throw new Error(arrive.reason);
    const landed = applyEvents(there, sequence(arrive.events, there.seq));
    expect(landed.items[stepId]).toMatchObject({ status: "done", doneOn: ["2026-10-10"], parentId: goalId });
    // The same items can't land twice.
    expect(decideArrive(landed, out.items, "maya", base)).toMatchObject({ ok: false });
  });

  it("keeps a private item's move and arrival to its owner", () => {
    const { s, goalId } = goal("owner");
    const out = decideMoveOut(s, goalId, "maya", base);
    if (!out.ok) throw new Error(out.reason);
    const moved = sequence([out.event], s.seq)[0]!;
    expect(canSee(applyEvents(s, [moved]), "jordan", moved)).toBe(false);
    const there = space();
    const arrive = decideArrive(there, out.items, "maya", base);
    if (!arrive.ok) throw new Error(arrive.reason);
    const [arrived] = sequence(arrive.events, there.seq);
    const landed = applyEvents(there, [arrived!]);
    expect(canSee(landed, "jordan", arrived!)).toBe(false);
    expect(canSee(landed, "maya", arrived!)).toBe(true);
  });

  it("refuses other people's items, steps, non-members and forged owners", () => {
    const { s, goalId, stepId } = goal();
    expect(decideMoveOut(s, goalId, "jordan", base)).toMatchObject({ ok: false });
    expect(decideMoveOut(s, stepId, "maya", base)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("goal"),
    });
    expect(decideMoveOut(s, goalId, "stranger", base)).toMatchObject({ ok: false });
    const out = decideMoveOut(s, goalId, "maya", base);
    if (!out.ok) throw new Error(out.reason);
    expect(decideArrive(space(), out.items, "jordan", base)).toMatchObject({ ok: false });
    expect(decideArrive(space(), out.items, "stranger", base)).toMatchObject({ ok: false });
  });

  it("picks which earlier events leave with the items", () => {
    const { s, goalId, stepId } = goal();
    const ids = new Set([goalId, stepId]);
    const line = s.messages.at(-1)!;
    const posted = {
      seq: line.seq,
      type: "message.posted" as const,
      actorId: "maya",
      commandId: null,
      at: AT,
      payload: { message: line },
    };
    expect(leavesWith(posted, ids, true)).toBe(false);
    expect(leavesWith(posted, ids, false)).toBe(true);
    const done = {
      seq: 9,
      type: "item.completed" as const,
      actorId: "maya",
      commandId: null,
      at: AT,
      payload: { itemId: stepId, on: "2026-10-10" },
    };
    expect(leavesWith(done, ids, true)).toBe(true);
    expect(leavesWith(done, new Set([newId()]), true)).toBe(false);
  });

  it("leaves someone else's old step behind on its own, and takes a private item's lines along", () => {
    const { s, goalId, stepId } = goal();
    const theirs = newId();
    const withTheirs = applyEvents(
      s,
      sequence(
        [
          {
            type: "item.created",
            actorId: "jordan",
            commandId: null,
            at: AT,
            payload: {
              item: {
                ...s.items[stepId]!,
                id: theirs,
                ownerId: "jordan",
                title: "Jordan's",
                status: "open",
                doneOn: [],
              },
            },
          },
        ],
        s.seq,
      ),
    );
    const out = decideMoveOut(withTheirs, goalId, "maya", base);
    if (!out.ok) throw new Error(out.reason);
    expect(out.items.map((i) => i.id)).not.toContain(theirs);
    const after = applyEvents(withTheirs, sequence([out.event], withTheirs.seq));
    expect(after.items[theirs]?.parentId).toBeNull();
    // A shared goal's completion line stays in the chat.
    expect(after.messages.some((m) => m.itemId === stepId)).toBe(true);

    const hidden = run(
      s,
      cmd({ type: "item.visibility", payload: { itemId: goalId, visibility: "owner" } }),
    ).state;
    const privateOut = decideMoveOut(hidden, goalId, "maya", base);
    if (!privateOut.ok) throw new Error(privateOut.reason);
    const gone = applyEvents(hidden, sequence([privateOut.event], hidden.seq));
    expect(gone.messages.some((m) => m.itemId === stepId)).toBe(false);
  });
});

describe("leaving and removing people", () => {
  it("lets a supporter leave and the owner remove one, keeping what they said and hiding their private items", () => {
    const itemId = newId();
    const privateId = newId();
    let s = run(
      space(),
      cmd({ type: "item.create", payload: { itemId, kind: "todo", title: "Shared one" } }),
      "jordan",
    ).state;
    s = run(
      s,
      cmd({
        type: "item.create",
        payload: { itemId: privateId, kind: "todo", title: "Mine", visibility: "owner" },
      }),
      "jordan",
    ).state;
    s = run(s, cmd({ type: "message.send", payload: { messageId: newId(), body: "hello" } }), "jordan").state;
    const out = decideRemove(s, "jordan", "maya", AT);
    if (!out.ok) throw new Error(out.reason);
    const after = applyEvents(s, sequence(out.events, s.seq));
    expect(after.members.jordan).toBeUndefined();
    expect(after.messages.map((m) => m.body)).toEqual(["hello"]);
    expect(viewFor(after, "maya").items[privateId]).toBeUndefined();
    expect(viewFor(after, "maya").items[itemId]).toBeDefined();
    // Once out, they can't change anything.
    expect(
      decide(after, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-10" } }), "jordan"),
    ).toMatchObject({
      ok: false,
    });
    expect(decideRemove(s, "jordan", "jordan", AT)).toMatchObject({ ok: true });
  });

  it("won't let a supporter remove others or anyone remove the owner", () => {
    const s = space();
    expect(decideRemove(s, "maya", "jordan", AT)).toMatchObject({ ok: false });
    expect(decideRemove(s, "maya", "maya", AT)).toMatchObject({ ok: false });
    expect(decideRemove(s, "jordan", "stranger", AT)).toMatchObject({ ok: false });
    expect(decideRemove(s, "nobody", "maya", AT)).toEqual({ ok: true, events: [] });
  });
});

describe("weekly reflections", () => {
  const post = (wins: string, blockers = "", next = "") =>
    cmd({ type: "reflection.post", payload: { messageId: newId(), wins, blockers, next } });

  it("posts a reflection to the chat and reads it back", () => {
    const r = run(space(), post("Shipped the invite flow", "Sick two days", "First 10 users"));
    const message = r.state.messages.at(-1)!;
    expect(message.kind).toBe("reflection");
    expect(readReflection(message)).toEqual({
      wins: "Shipped the invite flow",
      blockers: "Sick two days",
      next: "First 10 users",
    });
    expect(canSee(r.state, "jordan", r.events[0]!)).toBe(true);
  });

  it("needs at least one part, and a resend is a no-op", () => {
    expect(decide(space(), post("", "", ""), "maya")).toMatchObject({ ok: false });
    const c = post("Ran 3 times");
    const r = run(space(), c);
    expect(decide(r.state, c, "maya")).toEqual({ ok: true, events: [] });
  });

  it("is due on weekends for owners with something shared, once a week", () => {
    const itemId = newId();
    let s = run(
      space(),
      cmd({ type: "item.create", payload: { itemId, kind: "goal", title: "Launch" } }),
    ).state;
    const saturday = new Date("2026-10-17T10:00:00");
    const wednesday = new Date("2026-10-14T10:00:00");
    expect(reflectionDue(s, "maya", saturday)).toBe(true);
    expect(reflectionDue(s, "maya", wednesday)).toBe(false);
    expect(reflectionDue(s, "jordan", saturday)).toBe(false);
    s = run(
      s,
      cmd({
        type: "reflection.post",
        payload: { messageId: newId(), wins: "x", blockers: "", next: "" },
        at: "2026-10-16T09:00:00.000Z",
      } as never),
    ).state;
    expect(reflectionDue(s, "maya", saturday)).toBe(false);
  });

  it("refuses a reflection too long to save, counting quotes and line breaks", () => {
    const heavy = '"\n'.repeat(450);
    const c = cmd({
      type: "reflection.post",
      payload: { messageId: newId(), wins: heavy, blockers: heavy, next: heavy },
    });
    expect(decide(space(), c, "maya")).toMatchObject({ ok: false, reason: expect.stringContaining("long") });
  });

  it("doesn't read a broken body as a reflection", () => {
    const r = run(space(), post("ok"));
    const broken = { ...r.state.messages.at(-1)!, body: "not json" };
    expect(readReflection(broken)).toBeNull();
  });
});

describe("taking a tick back, and deleting", () => {
  const todo = (title: string, extra: Partial<CommandInput["payload"]> = {}) => {
    const itemId = newId();
    return { itemId, c: cmd({ type: "item.create", payload: { itemId, kind: "todo", title, ...extra } }) };
  };

  it("reopens a finished to-do and takes its chat line and reactions with it", () => {
    const t = todo("Call the bank");
    let s = run(space(), t.c).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId: t.itemId, on: "2026-10-10" } })).state;
    const line = s.messages.find((m) => m.kind === "completion")!;
    s = run(
      s,
      cmd({ type: "reaction.toggle", payload: { messageId: line.id, emoji: "🎉" } }),
      "jordan",
    ).state;
    s = run(s, cmd({ type: "item.reopen", payload: { itemId: t.itemId, on: "2026-10-10" } })).state;
    expect(s.items[t.itemId]).toMatchObject({ status: "open", doneOn: [] });
    expect(s.messages).toEqual([]);
    expect(s.reactions[line.id]).toBeUndefined();
    // Ticking again works and posts again.
    s = run(s, cmd({ type: "item.complete", payload: { itemId: t.itemId, on: "2026-10-10" } })).state;
    expect(s.items[t.itemId]?.status).toBe("done");
    expect(s.messages).toHaveLength(1);
  });

  it("reopens a won't-do, and takes back only today's tick on a habit", () => {
    const t = todo("Fix the gate");
    let s = run(space(), t.c).state;
    s = run(s, cmd({ type: "item.wont", payload: { itemId: t.itemId, reason: "Moving out" } })).state;
    s = run(s, cmd({ type: "item.reopen", payload: { itemId: t.itemId, on: "2026-10-10" } })).state;
    expect(s.items[t.itemId]?.status).toBe("open");
    expect(s.messages).toEqual([]);

    const habitId = newId();
    s = run(
      s,
      cmd({
        type: "item.create",
        payload: { itemId: habitId, kind: "habit", title: "Gym", timesPerWeek: 3 },
      }),
    ).state;
    for (const on of ["2026-10-09", "2026-10-10"])
      s = run(s, cmd({ type: "item.complete", payload: { itemId: habitId, on } })).state;
    s = run(s, cmd({ type: "item.reopen", payload: { itemId: habitId, on: "2026-10-10" } })).state;
    expect(s.items[habitId]?.doneOn).toEqual(["2026-10-09"]);
    expect(s.messages.filter((m) => m.itemId === habitId)).toHaveLength(1);
  });

  it("does nothing for an open item, and only the owner can reopen or delete", () => {
    const t = todo("Write docs");
    const s = run(space(), t.c).state;
    expect(
      decide(s, cmd({ type: "item.reopen", payload: { itemId: t.itemId, on: "2026-10-10" } }), "maya"),
    ).toEqual({
      ok: true,
      events: [],
    });
    const done = run(
      s,
      cmd({ type: "item.complete", payload: { itemId: t.itemId, on: "2026-10-10" } }),
    ).state;
    expect(
      decide(done, cmd({ type: "item.reopen", payload: { itemId: t.itemId, on: "2026-10-10" } }), "jordan")
        .ok,
    ).toBe(false);
    expect(decide(done, cmd({ type: "item.delete", payload: { itemId: t.itemId } }), "jordan").ok).toBe(
      false,
    );
  });

  it("deletes a goal with its steps, keeping a shared item's chat lines", () => {
    const goalId = newId();
    const stepId = newId();
    let s = run(
      space(),
      cmd({ type: "item.create", payload: { itemId: goalId, kind: "goal", title: "Launch" } }),
    ).state;
    s = run(
      s,
      cmd({
        type: "item.create",
        payload: { itemId: stepId, kind: "todo", title: "Docs", parentId: goalId },
      }),
    ).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId: stepId, on: "2026-10-10" } })).state;
    const { state, events } = run(s, cmd({ type: "item.delete", payload: { itemId: goalId } }));
    expect(state.items).toEqual({});
    expect(state.messages).toHaveLength(1);
    expect(canSee(state, "jordan", events[0]!)).toBe(true);
  });

  it("keeps a private item's delete and reopen to its owner, and takes its lines along", () => {
    const t = todo("See therapist");
    let s = run(space(), t.c).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId: t.itemId, on: "2026-10-10" } })).state;
    s = run(s, cmd({ type: "item.visibility", payload: { itemId: t.itemId, visibility: "owner" } })).state;
    const reopened = run(s, cmd({ type: "item.reopen", payload: { itemId: t.itemId, on: "2026-10-10" } }));
    expect(canSee(reopened.state, "jordan", reopened.events[0]!)).toBe(false);
    const { state, events } = run(s, cmd({ type: "item.delete", payload: { itemId: t.itemId } }));
    expect(state.messages).toEqual([]);
    expect(canSee(state, "jordan", events[0]!)).toBe(false);
    expect(canSee(state, "maya", events[0]!)).toBe(true);
  });

  it("forgets a reopened item's events with it when it leaves the log", () => {
    const e = { seq: 9, type: "item.reopened", actorId: "maya", commandId: null, at: AT } as const;
    expect(
      leavesWith(
        { ...e, payload: { itemId: "a", on: "2026-10-10", messageId: null } } as SpaceEvent,
        new Set(["a"]),
        true,
      ),
    ).toBe(true);
  });
});

describe("review fixes for reopen and delete", () => {
  /** Run commands, keeping the numbered log like a room does. */
  function logOf(...cmds: Command[]) {
    let state = space();
    const log: SpaceEvent[] = [];
    for (const c of cmds) {
      const r = run(state, c);
      state = r.state;
      log.push(...r.events);
    }
    return { state, log };
  }
  /** What the room does on delete: commit, rewrite the log, rebuild from it. */
  function deleteAndRebuild(start: { state: SpaceState; log: SpaceEvent[] }, itemId: string) {
    const r = run(start.state, cmd({ type: "item.delete", payload: { itemId } }));
    const e = r.events[0]!;
    if (e.type !== "item.deleted") throw new Error("no delete");
    const { drop, rewrite } = forgetPlan(
      start.log,
      new Set(e.payload.itemIds),
      e.payload.visibility === "space",
    );
    const byNumber = new Map(rewrite.map((x) => [x.seq, x]));
    const log = [...start.log.filter((x) => !drop.includes(x.seq)).map((x) => byNumber.get(x.seq) ?? x), e];
    return applyEvents(
      space(),
      log.filter((x) => x.seq > 3),
    );
  }

  it("deleting a step keeps its private goal private", () => {
    const goal = newId();
    const step = newId();
    const start = logOf(
      cmd({ type: "item.create", payload: { itemId: goal, kind: "goal", title: "Secret plan" } }),
      cmd({ type: "item.create", payload: { itemId: step, kind: "todo", title: "Step", parentId: goal } }),
      cmd({ type: "item.visibility", payload: { itemId: goal, visibility: "owner" } }),
    );
    const rebuilt = deleteAndRebuild(start, step);
    expect(rebuilt.items[goal]?.visibility).toBe("owner");
    expect(viewFor(rebuilt, "jordan").items[goal]).toBeUndefined();
  });

  it("deleting a step keeps a goal that arrived with it", () => {
    const goal = newId();
    const step = newId();
    const base = { id: goal, kind: "goal", title: "Moved goal", ownerId: "maya", parentId: null } as const;
    const item = (over: object) => ({
      visibility: "space" as const,
      status: "open" as const,
      dueOn: null,
      dueTime: null,
      timesPerWeek: null,
      doneOn: [],
      skippedOn: [],
      notes: "",
      repeat: null,
      createdAt: AT,
      ...base,
      ...over,
    });
    const arrival: SpaceEvent = {
      seq: 4,
      type: "item.arrived",
      actorId: "maya",
      commandId: null,
      at: AT,
      payload: { items: [item({}), item({ id: step, kind: "todo", title: "Step", parentId: goal })] },
    };
    const state = applyEvents(space(), [arrival]);
    const rebuilt = deleteAndRebuild({ state, log: [arrival] }, step);
    expect(rebuilt.items[goal]?.title).toBe("Moved goal");
    expect(rebuilt.items[step]).toBeUndefined();
  });

  it("a line a reopen took back stays gone after the item is deleted", () => {
    const itemId = newId();
    const start = logOf(
      cmd({ type: "item.create", payload: { itemId, kind: "todo", title: "Oops" } }),
      cmd({ type: "item.complete", payload: { itemId, on: "2026-10-10" } }),
      cmd({ type: "item.reopen", payload: { itemId, on: "2026-10-10" } }),
    );
    expect(deleteAndRebuild(start, itemId).messages).toEqual([]);
  });

  it("reopening a habit's day removes that day's line, not another", () => {
    const habitId = newId();
    let s = run(
      space(),
      cmd({
        type: "item.create",
        payload: { itemId: habitId, kind: "habit", title: "Gym", timesPerWeek: 3 },
      }),
    ).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId: habitId, on: "2026-10-09" } })).state;
    const yesterday = s.messages[0]!.id;
    s = run(s, cmd({ type: "item.visibility", payload: { itemId: habitId, visibility: "owner" } })).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId: habitId, on: "2026-10-10" } })).state;
    s = run(s, cmd({ type: "item.visibility", payload: { itemId: habitId, visibility: "space" } })).state;
    s = run(s, cmd({ type: "item.reopen", payload: { itemId: habitId, on: "2026-10-10" } })).state;
    expect(s.messages.map((m) => m.id)).toEqual([yesterday]);
    expect(s.items[habitId]?.doneOn).toEqual(["2026-10-09"]);
  });

  it("a won't-do set while private takes back no older line when reopened", () => {
    const itemId = newId();
    let s = run(
      space(),
      cmd({ type: "item.create", payload: { itemId, kind: "todo", title: "Gate" } }),
    ).state;
    s = run(s, cmd({ type: "item.wont", payload: { itemId, reason: "first" } })).state;
    s = run(s, cmd({ type: "item.reopen", payload: { itemId, on: "2026-10-10" } })).state;
    s = run(s, cmd({ type: "item.skip", payload: { itemId, on: "2026-10-10", reason: "busy" } })).state;
    s = run(s, cmd({ type: "item.visibility", payload: { itemId, visibility: "owner" } })).state;
    s = run(s, cmd({ type: "item.wont", payload: { itemId, reason: null } })).state;
    s = run(s, cmd({ type: "item.visibility", payload: { itemId, visibility: "space" } })).state;
    const before = s.messages.length;
    s = run(s, cmd({ type: "item.reopen", payload: { itemId, on: "2026-10-10" } })).state;
    expect(s.messages).toHaveLength(before);
  });

  it("reopens a habit marked won't do, keeping its ticks", () => {
    const habitId = newId();
    let s = run(
      space(),
      cmd({
        type: "item.create",
        payload: { itemId: habitId, kind: "habit", title: "Gym", timesPerWeek: 3 },
      }),
    ).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId: habitId, on: "2026-10-09" } })).state;
    s = run(s, cmd({ type: "item.wont", payload: { itemId: habitId, reason: null } })).state;
    s = run(s, cmd({ type: "item.reopen", payload: { itemId: habitId, on: "2026-10-10" } })).state;
    expect(s.items[habitId]).toMatchObject({ status: "open", doneOn: ["2026-10-09"] });
  });
});

describe("notes", () => {
  it("keeps notes from creating, changes them with an edit, and reads old items as empty", () => {
    const itemId = newId();
    let s = run(
      space(),
      cmd({
        type: "item.create",
        payload: { itemId, kind: "todo", title: "Call the bank", notes: "Ask for Sam" },
      }),
    ).state;
    expect(s.items[itemId]?.notes).toBe("Ask for Sam");
    s = run(s, cmd({ type: "item.edit", payload: { itemId, notes: "Ask for Sam, ext 204" } })).state;
    expect(s.items[itemId]?.notes).toBe("Ask for Sam, ext 204");
    expect(
      decide(s, cmd({ type: "item.edit", payload: { itemId, notes: "Ask for Sam, ext 204" } }), "maya"),
    ).toEqual({
      ok: true,
      events: [],
    });
    const { notes: _, ...old } = s.items[itemId]!;
    expect(normalizeSpace({ ...s, items: { [itemId]: old as never } }).items[itemId]?.notes).toBe("");
  });
});

describe("repeating to-dos", () => {
  it("finds the next date for each kind of repeat", () => {
    // 2026-10-15 is a Thursday.
    expect(nextRepeat({ kind: "week", days: [1, 4] }, "2026-10-15", "2026-10-15")).toBe("2026-10-19");
    expect(nextRepeat({ kind: "days", every: 3 }, "2026-10-20", "2026-10-15")).toBe("2026-10-21");
    expect(nextRepeat({ kind: "month" }, "2026-01-31", "2026-01-31")).toBe("2026-02-28");
    expect(nextRepeat({ kind: "month" }, "2026-10-15", "2026-10-15")).toBe("2026-11-15");
  });

  it("moves to its next date when ticked or skipped, and Undo puts it back", () => {
    const itemId = newId();
    let s = run(
      space(),
      cmd({
        type: "item.create",
        payload: {
          itemId,
          kind: "todo",
          title: "Bins",
          dueOn: "2026-10-12",
          repeat: { kind: "week", days: [1] },
        },
      }),
    ).state;
    // Ticked late, on Wednesday: the next one is the coming Monday, not the one already gone.
    s = run(s, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-14" } })).state;
    expect(s.items[itemId]).toMatchObject({ status: "open", dueOn: "2026-10-19", doneOn: ["2026-10-14"] });
    expect(s.messages).toHaveLength(1);
    // A second tick the same day changes nothing.
    expect(decide(s, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-14" } }), "maya")).toEqual({
      ok: true,
      events: [],
    });
    s = run(s, cmd({ type: "item.reopen", payload: { itemId, on: "2026-10-14" } })).state;
    expect(s.items[itemId]).toMatchObject({ status: "open", dueOn: "2026-10-12", doneOn: [] });
    expect(s.messages).toEqual([]);
    s = run(s, cmd({ type: "item.skip", payload: { itemId, on: "2026-10-12", reason: null } })).state;
    expect(s.items[itemId]?.dueOn).toBe("2026-10-19");
  });

  it("Undo still works after another device changed notes or the repeat, and an old snapshot loads the same", () => {
    const itemId = newId();
    let s = run(
      space(),
      cmd({
        type: "item.create",
        payload: {
          itemId,
          kind: "todo",
          title: "Bins",
          dueOn: "2026-10-12",
          repeat: { kind: "days", every: 1 },
        },
      }),
    ).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-12" } })).state;
    expect(s.items[itemId]).toMatchObject({ dueOn: "2026-10-13", doneOn: ["2026-10-12"] });
    // A second device edits the notes meanwhile; Undo gives back the date and keeps their notes.
    s = run(s, cmd({ type: "item.edit", payload: { itemId, notes: "Blue bin" } })).state;
    s = run(s, cmd({ type: "item.reopen", payload: { itemId, on: "2026-10-12" } })).state;
    expect(s.items[itemId]).toMatchObject({ dueOn: "2026-10-12", doneOn: [], notes: "Blue bin" });
    // A snapshot saved before rolledFrom, skippedOn and doneOn existed loads, and Undo reads the same.
    let again = run(s, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-12" } })).state;
    const { rolledFrom: _r, ...noRolled } = again;
    const old = normalizeSpace({
      ...noRolled,
      items: { [itemId]: { ...again.items[itemId]!, skippedOn: undefined as never } },
    } as never);
    expect(old.rolledFrom).toEqual({});
    expect(old.items[itemId]?.skippedOn).toEqual([]);
    again = run(again, cmd({ type: "item.reopen", payload: { itemId, on: "2026-10-12" } })).state;
    expect(again.items[itemId]).toMatchObject({ dueOn: "2026-10-12", doneOn: [] });
  });

  it("only to-dos with a date repeat", () => {
    const repeat = { kind: "month" } as const;
    const no = (payload: object) =>
      decide(
        space(),
        cmd({ type: "item.create", payload: { itemId: newId(), title: "x", ...payload } as never }),
        "maya",
      ).ok;
    expect(no({ kind: "todo", repeat })).toBe(false);
    expect(no({ kind: "habit", timesPerWeek: 3, repeat })).toBe(false);
    expect(no({ kind: "todo", dueOn: "2026-10-15", repeat })).toBe(true);
  });
});

describe("repeating to-do review fixes", () => {
  it("keeps a monthly one on its day after a short month", () => {
    const itemId = newId();
    let s = run(
      space(),
      cmd({
        type: "item.create",
        payload: { itemId, kind: "todo", title: "Rent", dueOn: "2026-01-31", repeat: { kind: "month" } },
      }),
    ).state;
    const dates: (string | null | undefined)[] = [];
    for (const on of ["2026-01-31", "2026-02-28", "2026-03-31"]) {
      s = run(s, cmd({ type: "item.complete", payload: { itemId, on } })).state;
      dates.push(s.items[itemId]?.dueOn);
    }
    expect(dates).toEqual(["2026-02-28", "2026-03-31", "2026-04-30"]);
  });

  it("won't skip a repeating to-do that's done today or not due yet", () => {
    const itemId = newId();
    let s = run(
      space(),
      cmd({
        type: "item.create",
        payload: {
          itemId,
          kind: "todo",
          title: "Bins",
          dueOn: "2026-10-19",
          repeat: { kind: "week", days: [1] },
        },
      }),
    ).state;
    const skip = (on: string) =>
      decide(s, cmd({ type: "item.skip", payload: { itemId, on, reason: null } }), "maya");
    expect(skip("2026-10-15").ok).toBe(false);
    s = run(s, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-19" } })).state;
    expect(skip("2026-10-19").ok).toBe(false);
    expect(s.items[itemId]?.dueOn).toBe("2026-10-26");
  });
});

describe("moving a monthly to-do", () => {
  it("repeats on the new day of the month after its date is changed", () => {
    const itemId = newId();
    let s = run(
      space(),
      cmd({
        type: "item.create",
        payload: { itemId, kind: "todo", title: "Rent", dueOn: "2026-01-31", repeat: { kind: "month" } },
      }),
    ).state;
    s = run(
      s,
      cmd({ type: "item.edit", payload: { itemId, dueOn: "2026-02-15", repeat: s.items[itemId]!.repeat } }),
    ).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId, on: "2026-02-15" } })).state;
    expect(s.items[itemId]?.dueOn).toBe("2026-03-15");
  });
});

describe("undoing a skip, and tidying repeating to-do records", () => {
  const DAY = "2026-10-12";
  const make = (opts: { repeat?: boolean; title?: string } = {}) => {
    const itemId = newId();
    const s = run(
      space(),
      cmd({
        type: "item.create",
        payload: {
          itemId,
          kind: "todo",
          title: opts.title ?? "Bins",
          dueOn: DAY,
          ...(opts.repeat === false ? {} : { repeat: { kind: "days", every: 1 } }),
        } as never,
      }),
    ).state;
    return { itemId, s };
  };
  const skip = (s: SpaceState, itemId: string, on = DAY, actor = "maya") =>
    run(s, cmd({ type: "item.skip", payload: { itemId, on, reason: "busy" } }), actor);
  const unskip = (s: SpaceState, itemId: string, on = DAY, actor = "maya") =>
    decide(s, cmd({ type: "item.unskip", payload: { itemId, on } }), actor);
  const apply = (s: SpaceState, d: ReturnType<typeof decide>) => {
    if (!d.ok) throw new Error(d.reason);
    return applyEvents(s, sequence(d.events, s.seq));
  };

  it("gives the old date back and takes the chat line away", () => {
    const { itemId, s } = make();
    const skipped = skip(s, itemId).state;
    expect(skipped.items[itemId]).toMatchObject({ dueOn: "2026-10-13", skippedOn: [DAY] });
    expect(skipped.messages.filter((m) => m.kind === "skip")).toHaveLength(1);
    const d = unskip(skipped, itemId);
    expect(d.ok && d.events.map((e) => e.type)).toEqual(["item.unskipped"]);
    const back = apply(skipped, d);
    expect(back.items[itemId]).toMatchObject({ dueOn: DAY, skippedOn: [] });
    expect(back.messages.filter((m) => m.kind === "skip")).toEqual([]);
    // Skipping again after the undo works as the first time did.
    expect(skip(back, itemId).state.items[itemId]?.dueOn).toBe("2026-10-13");
  });

  it("undoes a skip of a one-off to-do too", () => {
    const { itemId, s } = make({ repeat: false });
    const skipped = skip(s, itemId).state;
    expect(skipped.items[itemId]).toMatchObject({ dueOn: DAY, skippedOn: [DAY] });
    expect(apply(skipped, unskip(skipped, itemId)).items[itemId]).toMatchObject({
      dueOn: DAY,
      skippedOn: [],
    });
  });

  it("does nothing when tapped twice, or for a day that wasn't skipped", () => {
    const { itemId, s } = make();
    const skipped = skip(s, itemId).state;
    const once = apply(skipped, unskip(skipped, itemId));
    expect(unskip(once, itemId)).toEqual({ ok: true, events: [] });
    // A forged day names no skip, so nothing happens and no date comes from the command.
    expect(unskip(skipped, itemId, "2020-01-01")).toEqual({ ok: true, events: [] });
    expect(unskip(skipped, itemId, "2099-01-01")).toEqual({ ok: true, events: [] });
  });

  it("refuses once the item changed meanwhile, so it never invents a date", () => {
    const { itemId, s } = make();
    const skipped = skip(s, itemId).state;
    // Ticked on another device (the next one is now done).
    const ticked = run(skipped, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-13" } })).state;
    expect(unskip(ticked, itemId).ok).toBe(false);
    // The date was edited.
    const edited = run(skipped, cmd({ type: "item.edit", payload: { itemId, dueOn: "2026-10-20" } })).state;
    expect(unskip(edited, itemId).ok).toBe(false);
    // Skipped again, so the first skip is no longer the latest change.
    const twice = skip(skipped, itemId, "2026-10-13").state;
    expect(unskip(twice, itemId).ok).toBe(false);
    // The tick is taken back: the skip can be undone again.
    const reopened = run(ticked, cmd({ type: "item.reopen", payload: { itemId, on: "2026-10-13" } })).state;
    expect(apply(reopened, unskip(reopened, itemId)).items[itemId]?.dueOn).toBe(DAY);
    // One-off to-do finished after the skip.
    const one = make({ repeat: false });
    const oneSkipped = skip(one.s, one.itemId).state;
    const done = run(oneSkipped, cmd({ type: "item.wont", payload: { itemId: one.itemId } })).state;
    expect(unskip(done, one.itemId).ok).toBe(false);
  });

  it("refuses someone else, and an item that is gone", () => {
    const { itemId, s } = make();
    const skipped = skip(s, itemId).state;
    const other = unskip(skipped, itemId, DAY, "jordan");
    expect(other.ok).toBe(false);
    const gone = run(skipped, cmd({ type: "item.delete", payload: { itemId } })).state;
    expect(unskip(gone, itemId).ok).toBe(false);
    expect(gone.skippedFrom[itemId]).toBeUndefined();
    expect(unskip(skipped, itemId, DAY, "stranger").ok).toBe(false);
  });

  it("agrees on the same log whether replayed whole or from a saved copy, and from commands sent in a row", () => {
    const { itemId, s } = make();
    const a = skip(s, itemId);
    const d = unskip(a.state, itemId);
    const all = [...a.events, ...(d.ok ? d.events : [])];
    const log = sequence(all, s.seq);
    const whole = applyEvents(s, log);
    const saved = normalizeSpace(JSON.parse(JSON.stringify(applyEvents(s, log.slice(0, 1)))));
    expect(applyEvents(saved, log.slice(1))).toEqual(whole);
    expect(whole.items[itemId]).toMatchObject({ dueOn: DAY, skippedOn: [] });
  });

  it("sends the undo of a private item's skip to its owner alone", () => {
    const { itemId, s } = make({ title: "Therapy" });
    let p = run(s, cmd({ type: "item.visibility", payload: { itemId, visibility: "owner" } })).state;
    p = skip(p, itemId).state;
    expect(p.messages.filter((m) => m.kind === "skip")).toEqual([]);
    const d = unskip(p, itemId);
    if (!d.ok) throw new Error(d.reason);
    const [e] = sequence(d.events, p.seq);
    const after = apply(p, d);
    expect(e?.type).toBe("item.unskipped");
    expect(canSee(after, "maya", e!)).toBe(true);
    expect(canSee(after, "jordan", e!)).toBe(false);
    expect(JSON.stringify(viewFor(after, "jordan"))).not.toContain(itemId);
  });

  it("forgets the unskip with the item when it moves or is deleted", () => {
    const { itemId, s } = make();
    const a = skip(s, itemId);
    const d = unskip(a.state, itemId);
    if (!d.ok) throw new Error(d.reason);
    const log = sequence([...a.events, ...d.events], s.seq);
    const e = log.find((x) => x.type === "item.unskipped")!;
    expect(leavesWith(e, new Set([itemId]), true)).toBe(true);
    // The skip line it took back goes with it, even when chat lines about shared items stay.
    const plan = forgetPlan(log, new Set([itemId]), true);
    expect(plan.drop).toContain(e.seq);
    const line = log.find((x) => x.type === "message.posted")!;
    expect(plan.drop).toContain(line.seq);
  });

  // A command made at the time the device thought it was (a device can be offline, or have a wrong clock).
  const at = (when: string, c: Omit<CommandInput, "id" | "at">) =>
    Command.parse({ id: newId(), at: when, ...c });
  const tick = (s: SpaceState, itemId: string, on: string, when = `${on}T09:00:00.000Z`) =>
    run(s, at(when, { type: "item.complete", payload: { itemId, on } }));
  const doneLines = (s: SpaceState) => s.messages.filter((m) => m.kind === "completion").length;

  it("puts the date the room worked out in the event, so a device without the record gets it too", () => {
    const { itemId, s } = make();
    const skipped = skip(s, itemId).state;
    const d = unskip(skipped, itemId);
    if (!d.ok) throw new Error(d.reason);
    const [e] = sequence(d.events, skipped.seq);
    expect(e).toMatchObject({ type: "item.unskipped", payload: { dueOn: DAY } });
    // The other member's device got the skip too, but a copy of theirs may hold no record of it.
    const bare = applyEvents(skipped, [e!]);
    const noRecord = applyEvents({ ...skipped, skippedFrom: {} }, [e!]);
    expect(noRecord.items[itemId]).toMatchObject({ dueOn: DAY, skippedOn: [] });
    expect(noRecord.items[itemId]).toEqual(bare.items[itemId]);
    expect(noRecord.messages).toEqual(bare.messages);
  });

  it("keeps a week of ticks and skips for a repeating to-do and drops what is older", () => {
    const { itemId, s: start } = make();
    let s = start;
    for (let n = 12; n <= 20; n++) s = tick(s, itemId, `2026-10-${n}`).state;
    const week = ["14", "15", "16", "17", "18", "19", "20"].map((n) => `2026-10-${n}`);
    expect(s.items[itemId]?.doneOn).toEqual(week);
    expect(Object.keys(s.rolledFrom[itemId] ?? {})).toEqual(week);
    expect(Object.keys(s.tickLines[itemId] ?? {}).sort()).toEqual(week);
    // What a person sees is the same: Undo of today's tick brings back its date and the one before.
    const back = run(s, cmd({ type: "item.reopen", payload: { itemId, on: "2026-10-20" } })).state;
    expect(back.items[itemId]).toMatchObject({ dueOn: "2026-10-20", doneOn: week.slice(0, -1) });
    // Skips are kept the same way.
    let k = s;
    for (let n = 21; n <= 29; n++)
      k = run(
        k,
        at(`2026-10-${n}T09:00:00.000Z`, {
          type: "item.skip",
          payload: { itemId, on: `2026-10-${n}`, reason: null },
        }),
      ).state;
    expect(k.items[itemId]?.skippedOn).toEqual(
      ["23", "24", "25", "26", "27", "28", "29"].map((n) => `2026-10-${n}`),
    );
    expect(Object.keys(k.skippedFrom[itemId] ?? {})).toEqual(k.items[itemId]!.skippedOn);
  });

  it("keeps at least the last two ticks however long ago they were", () => {
    const { itemId, s } = make();
    let k = tick(s, itemId, "2026-10-12").state;
    k = tick(k, itemId, "2026-10-13").state;
    k = tick(k, itemId, "2026-12-01").state;
    expect(k.items[itemId]?.doneOn).toEqual(["2026-10-13", "2026-12-01"]);
  });

  it("records a tick made offline and synced after later ones, with its line, without moving the date", () => {
    const { itemId, s } = make();
    // The laptop ticks Tuesday and Wednesday; then the phone's Monday tick (made on Monday) arrives.
    let k = tick(s, itemId, "2026-10-13").state;
    k = tick(k, itemId, "2026-10-14").state;
    const dueBefore = k.items[itemId]?.dueOn;
    const late = tick(k, itemId, "2026-10-12");
    expect(late.events.map((e) => e.type)).toEqual(["item.completed", "message.posted"]);
    expect(late.state.items[itemId]).toMatchObject({
      dueOn: dueBefore,
      doneOn: ["2026-10-12", "2026-10-13", "2026-10-14"],
    });
    expect(doneLines(late.state)).toBe(3);
    // Undo of that tick takes only its own line and leaves the date alone.
    const undone = run(late.state, cmd({ type: "item.reopen", payload: { itemId, on: "2026-10-12" } })).state;
    expect(undone.items[itemId]).toMatchObject({ dueOn: dueBefore, doneOn: ["2026-10-13", "2026-10-14"] });
    expect(doneLines(undone)).toBe(2);
  });

  it("still records a tick for a day older than everything kept, and posts its line", () => {
    const { itemId, s } = make();
    let k = tick(s, itemId, "2026-11-18").state;
    k = tick(k, itemId, "2026-11-19").state;
    const dueBefore = k.items[itemId]?.dueOn;
    // A tick for a day far older than the time it is sent at (a made-up or very stale day).
    const late = tick(k, itemId, "2026-10-12", "2026-11-19T10:00:00.000Z");
    expect(late.events.map((e) => e.type)).toEqual(["item.completed", "message.posted"]);
    expect(late.state.items[itemId]?.dueOn).toBe(dueBefore);
    expect(late.state.items[itemId]?.doneOn).toEqual(["2026-11-18", "2026-11-19"]);
    expect(doneLines(late.state)).toBe(3);
  });

  it("lets today's tick work after a device with its clock ahead ticked two future days", () => {
    const { itemId, s } = make();
    let k = tick(s, itemId, "2026-10-20").state;
    k = tick(k, itemId, "2026-10-21").state;
    const dueBefore = k.items[itemId]?.dueOn;
    k = tick(k, itemId, "2026-10-12").state;
    expect(k.items[itemId]?.doneOn).toEqual(["2026-10-12", "2026-10-20", "2026-10-21"]);
    expect(k.items[itemId]?.dueOn).toBe(dueBefore);
    // It is ticked for the day, and Undo works.
    const back = run(k, cmd({ type: "item.reopen", payload: { itemId, on: "2026-10-12" } })).state;
    expect(back.items[itemId]?.doneOn).toEqual(["2026-10-20", "2026-10-21"]);
    expect(doneLines(back)).toBe(2);
  });

  it("keeps moving after a clock was ahead and the date was set back", () => {
    const { itemId, s } = make();
    let k = tick(s, itemId, "2026-11-10").state;
    k = run(k, cmd({ type: "item.edit", payload: { itemId, dueOn: "2026-10-13" } })).state;
    k = tick(k, itemId, "2026-10-13").state;
    const next = k.items[itemId]?.dueOn ?? "";
    expect(next > "2026-10-13").toBe(true);
    k = tick(k, itemId, next).state;
    expect((k.items[itemId]?.dueOn ?? "") > next).toBe(true);
  });

  it("loads an old log right when a batch ends while the item is private", () => {
    const { itemId, s } = make();
    const events: SpaceEvent[] = [];
    let room = s;
    const step = (c: Parameters<typeof cmd>[0]) => {
      const r = run(room, cmd(c));
      room = r.state;
      events.push(...r.events);
    };
    step({ type: "item.complete", payload: { itemId, on: DAY } });
    step({ type: "item.visibility", payload: { itemId, visibility: "owner" } });
    const split = events.length;
    step({ type: "item.visibility", payload: { itemId, visibility: "space" } });
    step({ type: "item.reopen", payload: { itemId, on: DAY } });
    // An untick from before it carried its date.
    const old = events.map((e) => {
      if (e.type !== "item.reopened") return e;
      const { dueOn: _, ...payload } = e.payload;
      return { ...e, payload };
    });
    let device = viewFor(s, "jordan");
    for (const batch of [old.slice(0, split), old.slice(split)])
      device = viewFor(
        applyEvents(
          device,
          batch.filter((e) => canSee(room, "jordan", e)),
        ),
        "jordan",
      );
    expect(device.items[itemId]?.dueOn).toBe(room.items[itemId]?.dueOn);
  });

  it("gives another member the right date after tick, private, shared again and untick", () => {
    const { itemId, s } = make();
    let room = s;
    let device = viewFor(s, "jordan");
    const both = (c: Parameters<typeof cmd>[0]) => {
      const r = run(room, cmd(c));
      room = r.state;
      device = viewFor(
        applyEvents(
          device,
          r.events.filter((e) => canSee(room, "jordan", e)),
        ),
        "jordan",
      );
    };
    both({ type: "item.complete", payload: { itemId, on: DAY } });
    both({ type: "item.visibility", payload: { itemId, visibility: "owner" } });
    both({ type: "item.visibility", payload: { itemId, visibility: "space" } });
    both({ type: "item.reopen", payload: { itemId, on: DAY } });
    expect(device.items[itemId]?.dueOn).toBe(room.items[itemId]?.dueOn);
  });

  it("gives the same date to the room, a live device and a fresh device after tick, share and untick", () => {
    const { itemId, s } = make();
    let room = run(s, cmd({ type: "item.visibility", payload: { itemId, visibility: "owner" } })).state;
    let live = viewFor(room, "jordan");
    const step = (c: Parameters<typeof cmd>[0]) => {
      const r = run(room, cmd(c));
      room = r.state;
      live = viewFor(
        applyEvents(
          live,
          r.events.filter((e) => canSee(room, "jordan", e)),
        ),
        "jordan",
      );
      return r.events;
    };
    step({ type: "item.complete", payload: { itemId, on: DAY } });
    step({ type: "item.visibility", payload: { itemId, visibility: "space" } });
    const events = step({ type: "item.reopen", payload: { itemId, on: DAY } });
    expect(events[0]).toMatchObject({ type: "item.reopened", payload: { dueOn: DAY } });
    expect(room.items[itemId]?.dueOn).toBe(DAY);
    expect(live.items[itemId]?.dueOn).toBe(DAY);
    expect(viewFor(room, "jordan").items[itemId]?.dueOn).toBe(DAY);
  });

  it("uses the date in the untick event, and its own record only for an old event", () => {
    const { itemId, s } = make();
    const ticked = tick(s, itemId, DAY).state;
    const event = (dueOn?: string | null) => ({
      seq: ticked.seq + 1,
      type: "item.reopened" as const,
      actorId: "maya",
      commandId: null,
      at: AT,
      payload: { itemId, on: DAY, messageId: null, ...(dueOn === undefined ? {} : { dueOn }) },
    });
    // The event's date wins over what the device remembers.
    expect(applyEvents(ticked, [event("2026-01-01")]).items[itemId]?.dueOn).toBe("2026-01-01");
    // The room had no date to give back: the device keeps the item's date, even if it has a record.
    expect(applyEvents(ticked, [event(null)]).items[itemId]?.dueOn).toBe(ticked.items[itemId]?.dueOn);
    // An old event has no date, so the device's record is used as before.
    expect(applyEvents(ticked, [event()]).items[itemId]?.dueOn).toBe(DAY);
  });

  it("puts the room's date in the untick, none for a date it no longer has, and never trusts the command", () => {
    const { itemId, s } = make();
    const ticked = tick(s, itemId, DAY).state;
    const d = decide(
      ticked,
      cmd({ type: "item.reopen", payload: { itemId, on: DAY, dueOn: "2000-01-01" } as never }),
      "maya",
    );
    expect(d.ok && d.events[0]).toMatchObject({ payload: { dueOn: DAY } });
    // A late tick gave no date back (nothing was recorded), a one-off has none to give.
    const { rolledFrom: _r, ...rest } = ticked;
    const trimmed = { ...rest, rolledFrom: {} } as SpaceState;
    const late = decide(trimmed, cmd({ type: "item.reopen", payload: { itemId, on: DAY } }), "maya");
    expect(late.ok && late.events[0]).toMatchObject({ payload: { dueOn: null } });
    const one = make({ repeat: false });
    const done = tick(one.s, one.itemId, DAY).state;
    const o = decide(done, cmd({ type: "item.reopen", payload: { itemId: one.itemId, on: DAY } }), "maya");
    expect(o.ok && o.events[0]?.payload).not.toHaveProperty("dueOn");
  });

  it("drops what a removed person's items left behind, and what a person can't see", () => {
    const itemId = newId();
    let s = run(
      space(),
      cmd({
        type: "item.create",
        payload: { itemId, kind: "todo", title: "Bins", dueOn: DAY, repeat: { kind: "days", every: 1 } },
      }),
      "jordan",
    ).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId, on: DAY } }), "jordan").state;
    s = run(
      s,
      cmd({ type: "item.skip", payload: { itemId, on: "2026-10-13", reason: null } }),
      "jordan",
    ).state;
    expect(s.rolledFrom[itemId]).toBeDefined();
    const erased = applyEvents(s, [
      {
        seq: s.seq + 1,
        type: "member.erased",
        actorId: "jordan",
        commandId: null,
        at: AT,
        payload: { userId: "jordan" },
      },
    ]);
    for (const records of [erased.rolledFrom, erased.tickLines, erased.skippedFrom])
      expect(records[itemId]).toBeUndefined();
    // Someone who can't see a private item holds no records of it either.
    const own = make();
    let p = run(
      own.s,
      cmd({ type: "item.visibility", payload: { itemId: own.itemId, visibility: "owner" } }),
    ).state;
    p = tick(p, own.itemId, DAY).state;
    p = skip(p, own.itemId, "2026-10-13").state;
    expect(p.rolledFrom[own.itemId]).toBeDefined();
    const theirs = viewFor(p, "jordan");
    expect(theirs.skippedFrom[own.itemId]).toBeUndefined();
    expect(theirs.tickLines[own.itemId]).toBeUndefined();
    expect(viewFor(p, "maya").rolledFrom[own.itemId]).toBeDefined();
  });

  it("trims a long list that arrives with a moved item", () => {
    const { itemId, s } = make();
    const item = s.items[itemId]!;
    const days = Array.from({ length: 30 }, (_, n) => `2026-09-${String(n + 1).padStart(2, "0")}`);
    const arrived = applyEvents(emptySpaceLike(s), [
      {
        seq: s.seq + 1,
        type: "item.arrived",
        actorId: "maya",
        commandId: null,
        at: "2026-10-10T09:00:00.000Z",
        payload: { items: [{ ...item, doneOn: days, skippedOn: days }] },
      },
    ]);
    expect(arrived.items[itemId]?.doneOn).toEqual(days.slice(-2));
    expect(arrived.items[itemId]?.skippedOn).toEqual(days.slice(-2));
  });

  const makeHabit = () => {
    const itemId = newId();
    const payload = { itemId, kind: "habit" as const, title: "Run", timesPerWeek: 3 };
    return { itemId, s: run(space(), cmd({ type: "item.create", payload })).state };
  };
  const skipLines = (s: SpaceState) => s.messages.filter((m) => m.kind === "skip").map((m) => m.body);

  it("keeps every tick and skip day of a habit", () => {
    const { itemId, s: start } = makeHabit();
    let s = start;
    for (let n = 10; n <= 19; n++) {
      s = tick(s, itemId, `2026-10-${n}`).state;
      s = run(
        s,
        at(`2026-10-${n}T10:00:00.000Z`, {
          type: "item.skip",
          payload: { itemId, on: `2026-10-${n}`, reason: null },
        }),
      ).state;
    }
    expect(s.items[itemId]?.doneOn).toHaveLength(10);
    expect(s.items[itemId]?.skippedOn).toHaveLength(10);
    // What Undo needs is kept for a week, as for a repeating to-do. An older skip stays, and says so.
    expect(Object.keys(s.skippedFrom[itemId] ?? {})).toEqual(
      ["13", "14", "15", "16", "17", "18", "19"].map((n) => `2026-10-${n}`),
    );
    expect(unskip(s, itemId, "2026-10-12")).toEqual({
      ok: false,
      reason: "That skip is too old to take back.",
    });
    expect(unskip(s, itemId, "2026-10-13").ok).toBe(true);
  });

  it("undoes a habit's skip with only the line it posted", () => {
    const { itemId, s } = makeHabit();
    const say = (k: SpaceState, on: string, reason: string) =>
      run(k, cmd({ type: "item.skip", payload: { itemId, on, reason } })).state;
    let k = say(s, "2026-10-11", "rain");
    k = say(k, DAY, "tired");
    k = run(k, cmd({ type: "item.update", payload: { itemId, body: "Back soon" } })).state;
    const back = apply(k, unskip(k, itemId));
    expect(back.items[itemId]).toEqual({ ...k.items[itemId], skippedOn: ["2026-10-11"] });
    expect(back.messages).toEqual(k.messages.filter((m) => m.body !== "tired"));
    expect(back.messages).toHaveLength(k.messages.length - 1);
    // It can be skipped, and undone, again.
    const again = say(back, DAY, "still tired");
    expect(skipLines(apply(again, unskip(again, itemId)))).toEqual(["rain"]);
  });

  it("lets nobody else undo a habit's skip, and does nothing the second time or from a second device", () => {
    const { itemId, s } = makeHabit();
    const skipped = skip(s, itemId).state;
    expect(unskip(skipped, itemId, DAY, "jordan")).toMatchObject({ ok: false });
    expect(unskip(skipped, itemId, DAY, "stranger")).toMatchObject({ ok: false });
    const first = unskip(skipped, itemId);
    expect(first.ok && first.events).toHaveLength(1);
    expect(unskip(apply(skipped, first), itemId)).toEqual({ ok: true, events: [] });
  });

  it("undoes a habit's skip after an edit or a tick and keeps those, but not once the habit is closed", () => {
    const { itemId, s } = makeHabit();
    let k = skip(s, itemId).state;
    k = run(k, cmd({ type: "item.edit", payload: { itemId, title: "Jog", timesPerWeek: 2 } })).state;
    k = tick(k, itemId, DAY).state;
    const back = apply(k, unskip(k, itemId));
    expect(back.items[itemId]).toMatchObject({ title: "Jog", timesPerWeek: 2, doneOn: [DAY], skippedOn: [] });
    expect(doneLines(back)).toBe(1);
    const closed = run(k, cmd({ type: "item.wont", payload: { itemId, reason: null } })).state;
    expect(unskip(closed, itemId)).toEqual({
      ok: false,
      reason: "This habit has changed since you skipped it, so the skip can't be taken back.",
    });
  });

  it("undoes a private habit's skip, which posted no line, for its owner alone", () => {
    const { itemId, s } = makeHabit();
    const p = run(s, cmd({ type: "item.visibility", payload: { itemId, visibility: "owner" } })).state;
    const skipped = skip(p, itemId).state;
    expect(skipLines(skipped)).toEqual([]);
    const d = unskip(skipped, itemId);
    if (!d.ok) throw new Error(d.reason);
    const [e] = sequence(d.events, skipped.seq);
    expect(e).toMatchObject({ type: "item.unskipped", payload: { dueOn: null, messageId: null } });
    const after = apply(skipped, d);
    expect(after.items[itemId]?.skippedOn).toEqual([]);
    expect(after.messages).toEqual(skipped.messages);
    expect(canSee(after, "jordan", e!)).toBe(false);
    expect(viewFor(skipped, "jordan").skippedFrom[itemId]).toBeUndefined();
  });

  it("refuses to undo a habit's skip once it moved to another space, and forgets the record here", () => {
    const { itemId, s } = makeHabit();
    const skipped = skip(s, itemId).state;
    expect(skipped.skippedFrom[itemId]).toBeDefined();
    const base = { commandId: newId(), at: AT };
    const out = decideMoveOut(skipped, itemId, "maya", base);
    if (!out.ok) throw new Error(out.reason);
    const here = applyEvents(skipped, sequence([out.event], skipped.seq));
    expect(here.skippedFrom[itemId]).toBeUndefined();
    expect(unskip(here, itemId).ok).toBe(false);
    const other = space();
    const arrive = decideArrive(other, out.items, "maya", base);
    if (!arrive.ok) throw new Error(arrive.reason);
    const there = applyEvents(other, sequence(arrive.events, other.seq));
    expect(there.items[itemId]?.skippedOn).toEqual([DAY]);
    expect(unskip(there, itemId)).toEqual({ ok: false, reason: "That skip is too old to take back." });
  });

  it("refuses a habit's skip a saved copy has no record of, and still applies the room's undo to it", () => {
    const { itemId, s } = makeHabit();
    const skipped = skip(s, itemId).state;
    // What an app from before habits kept a record holds after the same events.
    const old = normalizeSpace(JSON.parse(JSON.stringify({ ...skipped, skippedFrom: {} })));
    expect(unskip(old, itemId)).toEqual({ ok: false, reason: "That skip is too old to take back." });
    const d = unskip(skipped, itemId);
    expect(apply(old, d)).toEqual(apply(skipped, d));
  });

  it("reads a copy saved before skippedFrom existed, and says so for a skip it has no record of", () => {
    const { itemId, s } = make();
    const skipped = skip(s, itemId).state;
    const { skippedFrom: _skippedFrom, ...old } = skipped;
    const n = normalizeSpace(old as never);
    expect(n.skippedFrom).toEqual({});
    expect(unskip(n, itemId, DAY).ok).toBe(false);
  });
});
