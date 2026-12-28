import type { Command, SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import {
  ARCHIVED,
  applyEvents,
  decide,
  decideArrive,
  decideMoveOut,
  decideRemove,
  emptySpace,
  newId,
  normalizeSpace,
  type SpaceState,
  sequence,
} from "../src";

const at = "2026-12-28T10:00:00.000Z";
const base = { actorId: "maya", commandId: null, at };

function space(): SpaceState {
  return applyEvents(
    emptySpace(),
    sequence(
      [
        { ...base, type: "space.created", payload: { name: "Life", purpose: "Family" } },
        {
          ...base,
          type: "member.joined",
          payload: { member: { userId: "maya", role: "owner", name: "Maya" } },
        },
        {
          ...base,
          type: "member.joined",
          payload: { member: { userId: "jordan", role: "supporter", name: "Jordan" } },
        },
      ],
      0,
    ),
  );
}

const cmd = (type: Command["type"], payload: object) => ({ id: newId(), at, type, payload }) as Command;
const run = (state: SpaceState, command: Command, actor = "maya") => {
  const d = decide(state, command, actor);
  if (!d.ok) throw new Error(d.reason);
  return applyEvents(state, sequence(d.events, state.seq));
};
const archive = (archived: boolean) => cmd("space.archive", { archived });

describe("archiving a space", () => {
  const itemId = newId();
  const stepId = newId();
  const theirs = newId();
  const messageId = newId();
  const full = () => {
    let s = space();
    s = run(
      s,
      cmd("item.create", { itemId, kind: "goal", title: "Launch", visibility: "space", parentId: null }),
    );
    s = run(
      s,
      cmd("item.create", {
        itemId: stepId,
        kind: "todo",
        title: "Docs",
        visibility: "space",
        parentId: itemId,
      }),
    );
    s = run(
      s,
      cmd("item.create", {
        itemId: theirs,
        kind: "todo",
        title: "Swim",
        visibility: "space",
        parentId: null,
      }),
      "jordan",
    );
    return run(s, cmd("message.send", { messageId, body: "hi" }));
  };

  it("is for the owner only, both ways, and saying what is already so makes no event", () => {
    const s = full();
    expect(decide(s, archive(true), "jordan")).toMatchObject({ ok: false });
    expect(decide(s, archive(true), "stranger")).toMatchObject({ ok: false });
    expect(decide(s, archive(false), "maya")).toEqual({ ok: true, events: [] });
    const closed = run(s, archive(true));
    expect(closed.archived).toBe(true);
    expect(decide(closed, archive(true), "maya")).toEqual({ ok: true, events: [] });
    expect(decide(closed, archive(false), "jordan")).toMatchObject({ ok: false });
    expect(run(closed, archive(false))).toMatchObject({ archived: false, items: s.items });
  });

  it("refuses every other change, for the owner and a supporter alike", () => {
    const closed = run(full(), archive(true));
    const on = "2026-12-28";
    const others: Command[] = [
      cmd("item.create", { itemId: newId(), kind: "todo", title: "x", visibility: "owner", parentId: null }),
      cmd("item.edit", { itemId, title: "x" }),
      cmd("item.visibility", { itemId, visibility: "space" }),
      cmd("space.edit", { name: "x" }),
      cmd("item.complete", { itemId, on }),
      cmd("item.reopen", { itemId, on }),
      cmd("item.skip", { itemId: stepId, on, reason: null }),
      cmd("item.unskip", { itemId: stepId, on }),
      cmd("item.wont", { itemId, reason: null }),
      cmd("item.update", { itemId, body: "x" }),
      cmd("message.send", { messageId: newId(), body: "x" }),
      cmd("sticker.send", { messageId: newId(), sticker: "nice" }),
      cmd("reflection.post", { messageId: newId(), wins: "x", blockers: "", next: "" }),
      cmd("reaction.toggle", { messageId, emoji: "👍" }),
      cmd("nudge.send", { messageId: newId(), targetId: "jordan" }),
      cmd("nudge.undo", { messageId }),
      cmd("nudge.ending", { text: "x" }),
    ];
    for (const c of others) {
      expect(decide(closed, c, "maya"), c.type).toEqual({ ok: false, reason: ARCHIVED });
      expect(decide(closed, c, "jordan"), c.type).toEqual({ ok: false, reason: ARCHIVED });
    }
  });

  it("still lets a person delete or hide their own item, and only their own", () => {
    const closed = run(full(), archive(true));
    expect(run(closed, cmd("item.delete", { itemId: theirs }), "jordan").items[theirs]).toBeUndefined();
    const hidden = run(closed, cmd("item.visibility", { itemId: theirs, visibility: "owner" }), "jordan");
    expect(hidden.items[theirs]?.visibility).toBe("owner");
    expect(decide(closed, cmd("item.delete", { itemId }), "jordan")).toMatchObject({ ok: false });
    expect(
      decide(closed, cmd("item.visibility", { itemId: theirs, visibility: "owner" }), "maya"),
    ).toMatchObject({ ok: false });
  });

  it("still lets people leave or be removed", () => {
    const closed = run(full(), archive(true));
    expect(decideRemove(closed, "jordan", "jordan", at).ok).toBe(true);
    expect(decideRemove(closed, "jordan", "maya", at).ok).toBe(true);
  });

  it("moves nothing in or out", () => {
    const s = full();
    const closed = run(s, archive(true));
    const where = { commandId: newId(), at };
    expect(decideMoveOut(closed, itemId, "maya", where)).toMatchObject({ ok: false });
    const item = { ...s.items[itemId]!, id: newId() };
    expect(decideArrive(closed, [item], "maya", where)).toMatchObject({ ok: false });
    expect(decideArrive(s, [item], "maya", where)).toMatchObject({ ok: true });
  });

  it("reads a log and a saved copy from before archiving existed as open", () => {
    expect(full().archived).toBe(false);
    const { archived: _, ...old } = full();
    expect(normalizeSpace(old as SpaceState).archived).toBe(false);
    expect(normalizeSpace(run(full(), archive(true))).archived).toBe(true);
    const event = { ...base, seq: 99, type: "space.archived", payload: { archived: true } } as SpaceEvent;
    expect(applyEvents(old as SpaceState, [event]).archived).toBe(true);
  });
});
