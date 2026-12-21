import { env, evictDurableObject, runInDurableObject, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { PROTOCOL_VERSION } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { addressKey } from "../src/app";
import { MAX_TYPING_PER_WINDOW, TYPING_WINDOW_MS } from "../src/space-room";
import { command, join, openSocket, signIn } from "./helpers";

describe("rate limits", () => {
  it("slows down sign-in attempts from one address", async () => {
    const ip = `203.0.113.${Math.floor(Math.random() * 250) + 1}`;
    const attempt = () =>
      SELF.fetch("http://localhost:8787/api/auth/sign-in/email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:8081",
          "cf-connecting-ip": ip,
        },
        body: JSON.stringify({ email: `nobody-${newId()}@example.com`, password: "wrong password here" }),
      });
    // The limit counts in fixed one-minute windows, so attempts that straddle a minute boundary get two
    // allowances. Within two windows at most 40 pass, so the 41st attempt is always refused.
    const statuses: number[] = [];
    for (let i = 0; i < 41; i++) statuses.push((await attempt()).status);
    expect(statuses.slice(0, 20)).not.toContain(429);
    expect(statuses).toContain(429);
  });

  it("says in words how to go on when an address is stopped", async () => {
    const ip = `203.0.113.${Math.floor(Math.random() * 250) + 1}`;
    let stopped: Response | undefined;
    for (let i = 0; i < 41 && !stopped; i++) {
      const res = await SELF.fetch("http://localhost:8787/api/auth/email-otp/verify-email", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:8081",
          "cf-connecting-ip": ip,
        },
        body: JSON.stringify({
          email: `nobody-${newId()}@example.com`,
          otp: "000000",
          password: "some password",
        }),
      });
      if (res.status === 429) stopped = res;
    }
    expect(await stopped?.json()).toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: expect.stringContaining("Wait a minute"),
    });
  });

  it("slows down one person's changes, over HTTPS and the socket, without touching anyone else", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const { id: spaceId } = (await (
      await maya.post("/spaces", { name: "Life", purpose: "Family" })
    ).json()) as {
      id: string;
    };
    const send = () =>
      maya.post(`/spaces/${spaceId}/commands`, {
        commands: [command({ type: "message.send", payload: { messageId: newId(), body: "hi" } })],
      });
    // Fixed one-minute windows here too: within two windows at most 240 pass.
    let limited = false;
    for (let i = 0; i < 241 && !limited; i++) limited = (await send()).status === 429;
    expect(limited).toBe(true);

    const socket = await openSocket(maya, spaceId);
    socket.send({ t: "hello", v: PROTOCOL_VERSION, afterSeq: 0 });
    const cmd = command({ type: "message.send", payload: { messageId: newId(), body: "again" } });
    socket.send({ t: "cmd", cmd });
    const answer = await socket.waitFor(
      (m) => (m.t === "reject" || m.t === "ack" || m.t === "busy") && m.id === cmd.id,
    );
    // Over the limit the change is kept for later, not refused.
    expect(answer).toMatchObject({ t: "busy", reason: expect.stringContaining("Wait a minute") });
    // A change that already landed can still be resent (a reconnect does that) and is acknowledged.
    const earlier = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as {
      events: { commandId: string | null; type: string }[];
    };
    const landed = earlier.events.find((e) => e.type === "message.posted")!.commandId!;
    socket.send({
      t: "cmd",
      cmd: { ...command({ type: "message.send", payload: { messageId: newId(), body: "x" } }), id: landed },
    });
    await socket.waitFor((m) => m.t === "ack" && m.id === landed);
    socket.ws.close();
    expect((await jordan.post("/spaces", { name: "Mine", purpose: "Mine" })).status).toBe(201);
  });

  it("counts IPv6 callers by their /64", () => {
    expect(addressKey("203.0.113.9")).toBe("203.0.113.9");
    expect(addressKey("2001:db8:1234:5678:aaaa:bbbb:cccc:dddd")).toBe("2001:db8:1234:5678::/64");
    expect(addressKey("2001:0DB8:1234:5678::1")).toBe("2001:db8:1234:5678::/64");
    expect(addressKey("2001:db8::1")).toBe("2001:db8:0:0::/64");
    expect(addressKey("::1")).toBe("0:0:0:0::/64");
  });

  it("counts IPv4-mapped callers by their IPv4 address in every spelling", () => {
    for (const ip of [
      "::ffff:1.2.3.4",
      "::FFFF:0102:0304",
      "0:0:0:0:0:ffff:1.2.3.4",
      "0000:0000:0000:0000:0000:FFFF:0102:0304",
      "0:0::ffff:102:304",
    ]) {
      expect(addressKey(ip)).toBe(addressKey("1.2.3.4"));
    }
    expect(addressKey("::ffff:1.2.3.5")).toBe("1.2.3.5");
    expect(addressKey("::ffff:0:ffff")).toBe("0.0.255.255");
    expect(addressKey("::ffff:ffff:0")).toBe("255.255.0.0");
  });

  it("keeps other IPv6 addresses grouped by /64, even with an IPv4 tail", () => {
    expect(addressKey("::1.2.3.4")).toBe("0:0:0:0::/64");
    expect(addressKey("::fffe:102:304")).toBe("0:0:0:0::/64");
    expect(addressKey("::ffff:0:1.2.3.4")).toBe("0:0:0:0::/64");
    expect(addressKey("0:0:0:1:0:ffff:1.2.3.4")).toBe("0:0:0:1::/64");
    expect(addressKey("2001:db8:1234:5678::1.2.3.4")).toBe("2001:db8:1234:5678::/64");
  });

  it("leaves malformed addresses alone", () => {
    for (const ip of [
      "::ffff:1.2.3.256",
      "::ffff:1.2.3",
      "::ffff:01.2.3.4",
      "::ffff:102:10000",
      "::ffff::102:304",
      "0:0:0:0:0:0:ffff:102:304",
      "1:2:3:4:5:6:7:8:9::1",
      "::ffff:102:304]/path",
      "::ffff:102:304\n",
    ]) {
      expect(addressKey(ip)).toBe(ip);
    }
  });

  it("limits typing per connection across hibernation while still delivering commands", async () => {
    const maya = await signIn(`maya-${newId()}@example.com`);
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const { id: spaceId } = (await (
      await maya.post("/spaces", { name: "Life", purpose: "Family" })
    ).json()) as {
      id: string;
    };
    await join(maya, jordan, spaceId);
    const noisy = await openSocket(maya, spaceId);
    const calm = await openSocket(maya, spaceId);
    const observer = await openSocket(jordan, spaceId);
    const typingCount = () => observer.received.filter((m) => m.t === "typing").length;
    const post = async (socket: typeof noisy) => {
      const cmd = command({ type: "message.send", payload: { messageId: newId(), body: "hi" } });
      socket.send({ t: "cmd", cmd });
      await socket.waitFor((m) => m.t === "ack" && m.id === cmd.id);
      // The broadcast follows all earlier typing notices from this socket.
      await observer.waitFor((m) => m.t === "events" && m.events.some((e) => e.commandId === cmd.id));
    };
    try {
      for (let i = 0; i < MAX_TYPING_PER_WINDOW + 5; i++) noisy.send({ t: "typing" });
      await post(noisy);
      expect(typingCount()).toBe(MAX_TYPING_PER_WINDOW);

      const room = env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));
      await evictDurableObject(room);
      noisy.send({ t: "typing" });
      await post(noisy);
      expect(typingCount()).toBe(MAX_TYPING_PER_WINDOW);

      calm.send({ t: "typing" });
      await post(calm);
      expect(typingCount()).toBe(MAX_TYPING_PER_WINDOW + 1);

      // Age the saved window without waiting ten seconds in the test.
      await runInDurableObject(room, (_room, state) => {
        const socket = state
          .getWebSockets()
          .find((s) => s.deserializeAttachment().typing?.count === MAX_TYPING_PER_WINDOW)!;
        const info = socket.deserializeAttachment();
        info.typing.start = Date.now() - TYPING_WINDOW_MS;
        socket.serializeAttachment(info);
      });
      noisy.send({ t: "typing" });
      await post(noisy);
      expect(typingCount()).toBe(MAX_TYPING_PER_WINDOW + 2);
    } finally {
      noisy.ws.close();
      calm.ws.close();
      observer.ws.close();
    }
  });
});
