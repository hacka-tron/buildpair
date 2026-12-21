import type { SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { forgetPlan, newId, privateLines } from "../src";

const at = "2026-12-20T10:00:00.000Z";
let seq = 0;
const base = { commandId: null, at };
const line = (itemId: string | null, id = newId()) =>
  ({
    ...base,
    seq: ++seq,
    type: "message.posted",
    actorId: "maya",
    payload: {
      message: { id, seq: 0, authorId: "maya", kind: "update", body: "x", itemId, createdAt: at },
    },
  }) as SpaceEvent;
const react = (messageId: string) =>
  ({
    ...base,
    seq: ++seq,
    type: "reaction.toggled",
    actorId: "jordan",
    payload: { messageId, emoji: "👍", userId: "jordan", on: true },
  }) as SpaceEvent;
const reopened = (itemId: string, messageId: string | null) =>
  ({
    ...base,
    seq: ++seq,
    type: "item.reopened",
    actorId: "maya",
    payload: { itemId, on: "2026-12-20", messageId },
  }) as SpaceEvent;

describe("privateLines", () => {
  it("returns the lines about the items and reactions on them, in log order", () => {
    const mine = newId();
    const other = newId();
    const a = line(mine);
    const b = line(other);
    const c = line(mine);
    const log = [a, b, react(a.type === "message.posted" ? a.payload.message.id : ""), c];
    expect(privateLines(log, new Set([mine])).map((e) => e.seq)).toEqual([a.seq, log[2]!.seq, c.seq]);
  });

  it("leaves out a line a reopen took back, and its reactions, and chat that isn't about the items", () => {
    const mine = newId();
    const gone = line(mine);
    const goneId = gone.type === "message.posted" ? gone.payload.message.id : "";
    const kept = line(mine);
    const log = [gone, react(goneId), reopened(mine, goneId), kept, line(null)];
    expect(privateLines(log, new Set([mine])).map((e) => e.seq)).toEqual([kept.seq]);
  });

  it("returns nothing for items with no lines", () => {
    expect(privateLines([line(newId())], new Set([newId()]))).toEqual([]);
  });
});

describe("forgetPlan keeps who-went-private notices", () => {
  const vis = (itemIds: string[], visibility: "owner" | "space", extra: object = {}) =>
    ({
      ...base,
      seq: ++seq,
      type: "item.visibility",
      actorId: "maya",
      payload: { itemIds, visibility, items: [], messages: [], reactions: {}, ...extra },
    }) as SpaceEvent;
  const created = (id: string) =>
    ({
      ...base,
      seq: ++seq,
      type: "item.created",
      actorId: "maya",
      payload: { item: { id } },
    }) as unknown as SpaceEvent;
  const rewritten = (plan: ReturnType<typeof forgetPlan>, e: SpaceEvent) =>
    plan.rewrite.find((r) => r.seq === e.seq);

  it("keeps the latest 'went private' notice with only IDs, and drops the rest", () => {
    const [goal, step] = [newId(), newId()];
    const first = vis([goal, step], "owner");
    const shared = vis([goal, step], "space", { items: [{ id: goal }, { id: step }] });
    const latest = vis([goal, step], "owner");
    const plan = forgetPlan([created(goal), first, shared, latest], new Set([goal, step]), false);
    expect(plan.drop).toContain(first.seq);
    expect(plan.drop).toContain(shared.seq);
    expect(plan.drop).not.toContain(latest.seq);
    expect(rewritten(plan, latest)?.payload).toEqual({
      itemIds: [goal, step],
      visibility: "owner",
      items: [],
      messages: [],
      reactions: {},
    });
  });

  it("empties content an older notice might carry", () => {
    const id = newId();
    const old = vis([id], "owner", {
      items: [{ id, title: "T" }],
      messages: [{ id: "m" }],
      reactions: { m: {} },
    });
    const plan = forgetPlan([old], new Set([id]), false);
    expect(rewritten(plan, old)?.payload).toMatchObject({
      itemIds: [id],
      items: [],
      messages: [],
      reactions: {},
    });
  });

  it("keeps nothing for an item that was private from the start, or last went shared", () => {
    const [a, b] = [newId(), newId()];
    const toShared = vis([b], "owner");
    const back = vis([b], "space", { items: [{ id: b }] });
    const plan = forgetPlan([created(a), toShared, back], new Set([a, b]), true);
    expect(plan.rewrite).toEqual([]);
    expect(plan.drop).toEqual(expect.arrayContaining([toShared.seq, back.seq]));
  });

  it("names a step alone next to the goal that stays", () => {
    const [goal, step] = [newId(), newId()];
    const e = vis([goal, step], "owner");
    const plan = forgetPlan([e], new Set([step]), false);
    expect(rewritten(plan, e)?.payload).toMatchObject({ itemIds: [goal, step] });
  });
});
