import { ARCHIVED, newId } from "@buildpair/domain";
import { describe, expect, it } from "vitest";
import { MemoryStorage, SpaceSync } from "../src";
import { FakeRoom, FakeTransport, settle } from "./fake-server";

describe("a change made offline before the space was archived", () => {
  it("is refused with the reason once, and not sent again", async () => {
    const room = new FakeRoom(["maya", "jordan"]);
    const transport = new FakeTransport(room, "jordan");
    const jordan = new SpaceSync("space-1", "jordan", new MemoryStorage(), transport);
    await jordan.start();
    await settle();
    transport.goOffline();
    const sent = jordan.dispatch({ type: "message.send", payload: { messageId: newId(), body: "hi" } });
    expect(sent.ok).toBe(true);

    room.commit([
      {
        type: "space.archived",
        actorId: "maya",
        commandId: null,
        at: "2026-12-28T10:00:00.000Z",
        payload: { archived: true },
      },
    ]);
    transport.goOnline();
    await settle();

    const now = jordan.getSnapshot();
    expect(now.error).toEqual({ commandId: sent.ok ? sent.id : "", reason: ARCHIVED });
    expect(now.pendingIds.size).toBe(0);
    expect(now.view.messages).toEqual([]);
    expect(now.view.archived).toBe(true);
    expect(jordan.dispatch({ type: "message.send", payload: { messageId: newId(), body: "x" } })).toEqual({
      ok: false,
      reason: ARCHIVED,
    });
  });
});
