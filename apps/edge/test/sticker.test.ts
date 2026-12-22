import { newId } from "@buildpair/domain";
import type { SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { type Client, command, join, signIn } from "./helpers";

type Batch = { events: SpaceEvent[] };
const run = (who: Client, spaceId: string, ...cmds: ReturnType<typeof command>[]) =>
  who.post(`/spaces/${spaceId}/commands`, { commands: cmds });
const log = async (who: Client, spaceId: string) =>
  JSON.stringify(((await (await who.get(`/spaces/${spaceId}/events?after=0`)).json()) as Batch).events);

describe("cheer stickers in a space", () => {
  it("reach every member as the ID alone, and the room refuses what it shouldn't", async () => {
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const maya = await signIn(`maya-${newId()}@example.com`);
    const { id } = (await (await jordan.post("/spaces", { name: "Cheers", purpose: "Testing" })).json()) as {
      id: string;
    };
    await join(jordan, maya, id);
    const line = newId();
    const ok = await run(
      jordan,
      id,
      command({ type: "sticker.send", payload: { messageId: line, sticker: "proud" } }),
    );
    expect(ok.status).toBe(200);
    for (const who of [jordan, maya]) {
      const events = await log(who, id);
      expect(events).toContain(line);
      expect(events).toContain('"kind":"sticker"');
      expect(events).toContain('"body":"proud"');
      expect(events).not.toContain("Proud of you");
    }
    // An ID this version doesn't know is refused.
    const bad = await run(
      jordan,
      id,
      command({ type: "sticker.send", payload: { messageId: newId(), sticker: "party" } } as never),
    );
    expect(bad.status === 200 ? JSON.stringify(await bad.json()) : "refused").toMatch(/isn.t valid/i);
    expect(await log(jordan, id)).not.toContain("party");
    // A stranger can't send into the space or read its stickers.
    const stranger = await signIn(`stranger-${newId()}@example.com`);
    const out = await run(
      stranger,
      id,
      command({ type: "sticker.send", payload: { messageId: newId(), sticker: "lets-go" } }),
    );
    expect(JSON.stringify(await out.json())).toContain('"ok":false');
    expect((await stranger.get(`/spaces/${id}/events?after=0`)).status).toBeGreaterThanOrEqual(400);
  });
});
