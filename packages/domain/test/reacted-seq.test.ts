import { Command, type CommandInput, type SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import {
  applyEvents,
  decide,
  emptySpace,
  newId,
  normalizeSpace,
  type SpaceState,
  sequence,
  viewFor,
} from "../src";

const AT = "2026-10-10T09:00:00.000Z";
const cmd = (c: Omit<CommandInput, "id" | "at">) => Command.parse({ id: newId(), at: AT, ...c });
const member = (seq: number, userId: string, role: "owner" | "supporter"): SpaceEvent => ({
  seq,
  type: "member.joined",
  actorId: "maya",
  commandId: null,
  at: AT,
  payload: { member: { userId, role, name: userId } },
});

function space(): SpaceState {
  return applyEvents(emptySpace(), [
    {
      seq: 1,
      type: "space.created",
      actorId: "maya",
      commandId: null,
      at: AT,
      payload: { name: "Life", purpose: "" },
    },
    member(2, "maya", "owner"),
    member(3, "jordan", "supporter"),
    member(4, "sam", "supporter"),
  ]);
}

function run(state: SpaceState, c: Command, actor = "maya") {
  const d = decide(state, c, actor);
  if (!d.ok) throw new Error(d.reason);
  const events = sequence(d.events, state.seq);
  return { state: applyEvents(state, events), events };
}

const react = (s: SpaceState, messageId: string, emoji: string, actor: string) =>
  run(s, cmd({ type: "reaction.toggle", payload: { messageId, emoji } }), actor).state;

function withNote(viaItem = false) {
  const messageId = newId();
  let s = space();
  if (viaItem) {
    const itemId = newId();
    s = run(s, cmd({ type: "item.create", payload: { itemId, kind: "todo", title: "x" } })).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId, on: "2026-10-10" } })).state;
    return { s, messageId: s.messages.at(-1)!.id, itemId };
  }
  s = run(s, cmd({ type: "message.send", payload: { messageId, body: "hi" } })).state;
  return { s, messageId, itemId: "" };
}

describe("reactedSeq", () => {
  it("records the sequence number of each person's latest reaction", () => {
    let { s, messageId } = withNote();
    s = react(s, messageId, "🎉", "jordan");
    const first = s.seq;
    expect(s.reactedSeq[messageId]).toEqual({ jordan: first });
    s = react(s, messageId, "👍", "sam");
    s = react(s, messageId, "👍", "jordan");
    expect(s.reactedSeq[messageId]).toEqual({ jordan: s.seq, sam: s.seq - 1 });
  });

  it("removes the entry when the person takes their last reaction back, and keeps it while one is left", () => {
    let { s, messageId } = withNote();
    s = react(s, messageId, "🎉", "jordan");
    s = react(s, messageId, "👍", "jordan");
    s = react(s, messageId, "🎉", "jordan");
    expect(s.reactedSeq[messageId]?.jordan).toBeDefined();
    s = react(s, messageId, "👍", "jordan");
    expect(s.reactedSeq[messageId]).toBeUndefined();
  });

  it("is the same applied one event at a time, in a batch, or replayed", () => {
    const { s: base, messageId } = withNote();
    const r1 = run(base, cmd({ type: "reaction.toggle", payload: { messageId, emoji: "🎉" } }), "jordan");
    const r2 = run(r1.state, cmd({ type: "reaction.toggle", payload: { messageId, emoji: "👍" } }), "sam");
    const events = [...r1.events, ...r2.events];
    const oneByOne = events.reduce((st, e) => applyEvents(st, [e]), base);
    expect(oneByOne.reactedSeq).toEqual(r2.state.reactedSeq);
    expect(applyEvents(base, events).reactedSeq).toEqual(r2.state.reactedSeq);
    // Events at or below the current number change nothing.
    expect(applyEvents(r2.state, events)).toEqual(r2.state);
  });

  it("goes with the message when a line is taken back", () => {
    let { s, messageId, itemId } = withNote(true);
    s = react(s, messageId, "🎉", "maya");
    expect(s.reactedSeq[messageId]).toBeDefined();
    s = run(s, cmd({ type: "item.reopen", payload: { itemId, on: "2026-10-10" } })).state;
    expect(s.reactedSeq[messageId]).toBeUndefined();
  });

  it("goes with a person who erases their account, and with their messages", () => {
    let { s, messageId } = withNote();
    s = react(s, messageId, "🎉", "jordan");
    s = react(s, messageId, "🎉", "sam");
    const mine = newId();
    s = run(s, cmd({ type: "message.send", payload: { messageId: mine, body: "yo" } }), "jordan").state;
    s = react(s, mine, "👍", "sam");
    const erased: SpaceEvent = {
      seq: s.seq + 1,
      type: "member.erased",
      actorId: "jordan",
      commandId: null,
      at: AT,
      payload: { userId: "jordan" },
    };
    const after = applyEvents(s, [erased]);
    expect(Object.keys(after.reactedSeq[messageId] ?? {})).toEqual(["sam"]);
    expect(after.reactedSeq[mine]).toBeUndefined();
  });

  it("is left out of other people's view of a private item, as reactions are", () => {
    // The completion line of a private item is visible to its owner only; a reaction on it can only be theirs.
    let { s, messageId, itemId } = withNote(true);
    s = react(s, messageId, "🎉", "maya");
    s = run(s, cmd({ type: "item.visibility", payload: { itemId, visibility: "owner" } })).state;
    expect(viewFor(s, "maya").reactedSeq[messageId]).toBeDefined();
    const jordan = viewFor(s, "jordan");
    expect(jordan.reactions[messageId]).toBeUndefined();
    expect(jordan.reactedSeq[messageId]).toBeUndefined();
    expect(Object.keys(jordan.reactedSeq)).toEqual([]);
  });

  it("is dropped when an item goes private, and with a private item's lines when it is deleted", () => {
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
        payload: { itemId: stepId, kind: "todo", title: "Ship", parentId: goalId },
      }),
    ).state;
    s = run(s, cmd({ type: "item.complete", payload: { itemId: stepId, on: "2026-10-10" } })).state;
    const line = s.messages.at(-1)!;
    s = react(s, line.id, "🎉", "jordan");
    const priv = run(s, cmd({ type: "item.visibility", payload: { itemId: goalId, visibility: "owner" } }));
    expect(viewFor(priv.state, "jordan").reactedSeq[line.id]).toBeUndefined();
    expect(viewFor(priv.state, "maya").reactedSeq[line.id]).toEqual({ jordan: expect.any(Number) });
    // Shared again: a device that dropped it gets the reaction but no position, so it counts as seen there.
    const device = viewFor(priv.state, "jordan");
    const shown = run(
      priv.state,
      cmd({ type: "item.visibility", payload: { itemId: goalId, visibility: "space" } }),
    );
    const after = viewFor(applyEvents(device, shown.events), "jordan");
    expect(after.reactions[line.id]).toBeDefined();
    expect(after.reactedSeq[line.id]).toBeUndefined();
  });

  it("is made for a copy saved before it existed", () => {
    const { reactedSeq: _, ...old } = space();
    const s = normalizeSpace(old as SpaceState);
    expect(s.reactedSeq).toEqual({});
    // An old copy keeps working: a new reaction gets an entry, an old one has none (counts as seen).
    let { s: t, messageId } = withNote();
    t = react(t, messageId, "🎉", "jordan");
    const { reactedSeq: __, ...saved } = t;
    const restored = normalizeSpace(saved as SpaceState);
    expect(restored.reactedSeq[messageId]).toBeUndefined();
    expect(restored.reactions[messageId]).toBeDefined();
    const next = react(restored, messageId, "👍", "sam");
    expect(next.reactedSeq[messageId]).toEqual({ sam: next.seq });
  });
});
