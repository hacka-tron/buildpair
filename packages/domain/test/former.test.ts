import type { SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { applyEvents, emptySpace, normalizeSpace } from "../src";

const at = "2026-12-20T09:00:00.000Z";
const joined = (seq: number, userId: string, name: string, role: "owner" | "supporter"): SpaceEvent => ({
  seq,
  type: "member.joined",
  actorId: userId,
  commandId: null,
  at,
  payload: { member: { userId, role, name } },
});
const gone = (seq: number, type: "member.removed" | "member.erased", userId: string): SpaceEvent => ({
  seq,
  type,
  actorId: "maya",
  commandId: null,
  at,
  payload: { userId },
});

const start = () =>
  applyEvents(emptySpace(), [joined(1, "maya", "Maya", "owner"), joined(2, "jordan", "Jordan", "supporter")]);

describe("names of people who left", () => {
  it("keeps the name of someone who left or was removed, but they are not members", () => {
    const s = applyEvents(start(), [gone(3, "member.removed", "jordan")]);
    expect(s.members.jordan).toBeUndefined();
    expect(s.former.jordan).toBe("Jordan");
  });

  it("drops it when they come back, and for good when their account is erased", () => {
    const back = applyEvents(start(), [
      gone(3, "member.removed", "jordan"),
      joined(4, "jordan", "Jo", "supporter"),
    ]);
    expect(back.former.jordan).toBeUndefined();
    const erased = applyEvents(start(), [
      gone(3, "member.removed", "jordan"),
      gone(4, "member.erased", "jordan"),
    ]);
    expect(erased.former.jordan).toBeUndefined();
    expect(applyEvents(start(), [gone(3, "member.erased", "jordan")]).former.jordan).toBeUndefined();
  });

  it("is empty in a saved copy made before this existed", () => {
    const { former: _, ...old } = start();
    expect(normalizeSpace(old as ReturnType<typeof start>).former).toEqual({});
  });
});
