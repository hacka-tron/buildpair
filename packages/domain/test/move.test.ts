import type { SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { newId, privateLines } from "../src";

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
