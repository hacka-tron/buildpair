import { Command, type CommandInput, type SpaceEvent, STICKER_IDS } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { applyEvents, canSee, decide, emptySpace, newId, type SpaceState, sequence } from "../src";

const T0 = Date.parse("2026-12-22T09:00:00.000Z");
const cmd = (c: Omit<CommandInput, "id" | "at">) =>
  Command.parse({ id: newId(), at: new Date(T0).toISOString(), ...c });
const joined = (seq: number, userId: string, name: string, role: "owner" | "supporter"): SpaceEvent => ({
  seq,
  type: "member.joined",
  actorId: userId,
  commandId: null,
  at: new Date(T0).toISOString(),
  payload: { member: { userId, role, name } },
});
const space = (): SpaceState =>
  applyEvents(emptySpace(), [joined(1, "maya", "Maya", "owner"), joined(2, "jordan", "Jordan", "supporter")]);
function run(state: SpaceState, c: Command, actor: string) {
  const d = decide(state, c, actor);
  if (!d.ok) throw new Error(d.reason);
  const events = sequence(d.events, state.seq);
  return { state: applyEvents(state, events), events };
}

describe("cheer stickers", () => {
  it("post a sticker line that every member can see, storing only the ID", () => {
    const messageId = newId();
    const { state, events } = run(
      space(),
      cmd({ type: "sticker.send", payload: { messageId, sticker: "proud" } }),
      "jordan",
    );
    expect(state.messages).toMatchObject([
      { id: messageId, authorId: "jordan", kind: "sticker", body: "proud", itemId: null },
    ]);
    for (const who of ["maya", "jordan"]) expect(canSee(state, who, events[0]!)).toBe(true);
  });

  it("accepts all six and refuses any other ID", () => {
    for (const sticker of STICKER_IDS)
      expect(
        decide(space(), cmd({ type: "sticker.send", payload: { messageId: newId(), sticker } }), "maya").ok,
      ).toBe(true);
    expect(
      Command.safeParse({
        id: newId(),
        type: "sticker.send",
        at: new Date(T0).toISOString(),
        payload: { messageId: newId(), sticker: "party" },
      }).success,
    ).toBe(false);
    // decide holds the rule too, for a command that got past the schema.
    const bad = {
      ...cmd({ type: "sticker.send", payload: { messageId: newId(), sticker: "proud" } }),
    } as Command;
    (bad.payload as { sticker: string }).sticker = "party";
    expect(decide(space(), bad, "maya")).toMatchObject({ ok: false });
  });

  it("refuses a stranger and treats a resend as a no-op", () => {
    const messageId = newId();
    const c = cmd({ type: "sticker.send", payload: { messageId, sticker: "lets-go" } });
    expect(decide(space(), c, "stranger")).toMatchObject({ ok: false });
    const r = run(space(), c, "maya");
    expect(decide(r.state, c, "maya")).toEqual({ ok: true, events: [] });
  });

  it("takes reactions, and goes when its author is erased", () => {
    const messageId = newId();
    let s = run(
      space(),
      cmd({ type: "sticker.send", payload: { messageId, sticker: "ship-it" } }),
      "maya",
    ).state;
    s = run(s, cmd({ type: "reaction.toggle", payload: { messageId, emoji: "❤️" } }), "jordan").state;
    expect(s.reactions[messageId]).toEqual({ "❤️": ["jordan"] });
    const after = applyEvents(s, [
      {
        seq: s.seq + 1,
        type: "member.erased",
        actorId: "maya",
        commandId: null,
        at: new Date(T0).toISOString(),
        payload: { userId: "maya" },
      } as SpaceEvent,
    ]);
    expect(after.messages.some((m) => m.id === messageId)).toBe(false);
    expect(after.reactions[messageId]).toBeUndefined();
  });
});
