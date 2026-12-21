import type { ServerMessage } from "@buildpair/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: { path: string; body?: unknown; as?: string }[] = [];
let respond: (path: string, body?: unknown) => unknown = () => ({});

vi.mock("./config", () => ({ API_URL: "http://api.test" }));
vi.mock("./spaces", () => ({ markSpaceGone: vi.fn() }));
vi.mock("partysocket", () => ({
  WebSocket: class extends EventTarget {
    close() {}
  },
}));
vi.mock("./api", () => {
  class ApiError extends Error {
    constructor(
      readonly status: number,
      readonly code: string,
      message: string,
    ) {
      super(message);
    }
  }
  return {
    ApiError,
    api: async (path: string, init?: { body?: unknown; as?: string }) => {
      calls.push({ path, body: init?.body, as: init?.as });
      await new Promise((r) => setTimeout(r, Math.random() * 5));
      const out = respond(path, init?.body);
      if (out instanceof Error) throw out;
      return out;
    },
  };
});

const { setLive, spaceTransport } = await import("./transport");
const { ApiError } = await import("./api");

const ID = (n: number) => `01JZ8Q2V9W3X4Y5Z6A7B8C9D${String(n).padStart(2, "0")}`;
const cmd = (n: number) => ({
  id: ID(n),
  at: "2026-10-16T09:00:00.000Z",
  type: "message.send" as const,
  payload: { messageId: ID(n + 50), body: `m${n}` },
});
const flush = () => new Promise((r) => setTimeout(r, 60));

function open() {
  const got: ServerMessage[] = [];
  const handlers = { onOpen: vi.fn(), onClose: vi.fn(), onMessage: (m: ServerMessage) => got.push(m) };
  const c = spaceTransport.connect("s1", handlers, "maya");
  return { c, got, handlers };
}

describe("syncing a space that isn't on screen", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("opens at once and sends changes over HTTPS one at a time, in order", async () => {
    respond = (path, body) =>
      path.endsWith("/commands")
        ? {
            results: [
              { ok: true, seq: Number((body as { commands: { id: string }[] }).commands[0]!.id.slice(-2)) },
            ],
          }
        : {};
    const { c, got, handlers } = open();
    await flush();
    expect(handlers.onOpen).toHaveBeenCalledTimes(1);
    for (const n of [1, 2, 3, 4]) c.send({ t: "cmd", cmd: cmd(n) });
    await flush();
    expect(calls.map((x) => (x.body as { commands: { id: string }[] }).commands[0]!.id)).toEqual(
      [1, 2, 3, 4].map(ID),
    );
    expect(got.map((m) => m.t === "ack" && m.seq)).toEqual([1, 2, 3, 4]);
    c.close();
  });

  it("says whose changes it carries, and keeps them when someone else is signed in", async () => {
    respond = () => new ApiError(401, "other_person", "Someone else is signed in here now.");
    const { c, got } = open();
    await flush();
    c.send({ t: "hello", v: 12, afterSeq: 0 });
    c.send({ t: "cmd", cmd: cmd(1) });
    await flush();
    expect(calls.map((x) => x.as)).toEqual(["maya", "maya"]);
    expect(got).toEqual([]);
    c.close();
  });

  it("catches up in batches until the room says there's no more", async () => {
    respond = (path) => {
      const after = Number(new URL(`http://x${path}`).searchParams.get("after"));
      return { after, upTo: after + 500, more: after < 1000, events: [] };
    };
    const { c, got } = open();
    await flush();
    c.send({ t: "hello", v: 7, afterSeq: 0 });
    await flush();
    expect(got.map((m) => m.t === "events" && m.upTo)).toEqual([500, 1000, 1500]);
    c.close();
  });

  it("catches up beyond fifty batches", async () => {
    respond = (path) => {
      const after = Number(new URL(`http://x${path}`).searchParams.get("after"));
      return { after, upTo: after + 500, more: after < 25_500, events: [] };
    };
    const { c, got } = open();
    try {
      c.send({ t: "hello", v: 7, afterSeq: 0 });
      await vi.waitFor(() => expect(got).toHaveLength(52));
      expect(got.at(-1)).toMatchObject({ t: "events", upTo: 26_000 });
    } finally {
      c.close();
    }
  });

  it("stops catching up when a batch doesn't advance the cursor", async () => {
    respond = () => ({ after: 10, upTo: 10, more: calls.length < 3, events: [] });
    const { c } = open();
    try {
      c.send({ t: "hello", v: 7, afterSeq: 10 });
      await flush();
      expect(calls).toHaveLength(1);
    } finally {
      c.close();
    }
  });

  it("stops an old catch-up when its HTTPS session is replaced", async () => {
    let finish!: (batch: unknown) => void;
    const pending = new Promise((resolve) => {
      finish = resolve;
    });
    let first = true;
    respond = () => {
      if (first) {
        first = false;
        return pending;
      }
      return { after: 500, upTo: 600, more: false, events: [] };
    };
    const { c, got } = open();
    try {
      c.send({ t: "hello", v: 7, afterSeq: 0 });
      await flush();
      setLive("s1", true);
      setLive("s1", false);
      finish({ after: 0, upTo: 500, more: true, events: [] });
      await flush();
      expect(calls).toHaveLength(1);
      expect(got).toEqual([]);
      c.send({ t: "hello", v: 7, afterSeq: 500 });
      await flush();
      expect(got).toEqual([{ t: "events", after: 500, upTo: 600, events: [] }]);
    } finally {
      c.close();
    }
  });

  it("keeps the replacement HTTPS session open when an old request fails", async () => {
    let fail!: (reason: Error) => void;
    const pending = new Promise((_resolve, reject) => {
      fail = reject;
    });
    respond = () => pending;
    const { c, got, handlers } = open();
    try {
      c.send({ t: "cmd", cmd: cmd(1) });
      await flush();
      setLive("s1", true);
      setLive("s1", false);
      await flush();
      const closed = handlers.onClose.mock.calls.length;
      fail(new ApiError(0, "offline", "Couldn't reach Buildpair."));
      await flush();
      expect(handlers.onClose).toHaveBeenCalledTimes(closed);
      respond = () => ({ results: [{ ok: true, seq: 2 }] });
      c.send({ t: "cmd", cmd: cmd(2) });
      await flush();
      expect(got).toEqual([{ t: "ack", id: ID(2), seq: 2 }]);
    } finally {
      c.close();
    }
  });

  it("keeps the socket live until the last screen closes", async () => {
    setLive("s1", true);
    setLive("s1", true);
    const { c, handlers } = open();
    try {
      setLive("s1", false);
      await flush();
      expect(handlers.onOpen).not.toHaveBeenCalled();
      expect(handlers.onClose).not.toHaveBeenCalled();
      setLive("s1", false);
      await flush();
      expect(handlers.onOpen).toHaveBeenCalledTimes(1);
      expect(handlers.onClose).toHaveBeenCalledTimes(1);
    } finally {
      c.close();
      setLive("s1", false);
    }
  });

  it("doesn't notify listeners when a live connection is explicitly stopped", () => {
    setLive("s1", true);
    const { c, handlers } = open();
    try {
      c.close();
      expect(handlers.onClose).not.toHaveBeenCalled();
    } finally {
      setLive("s1", false);
    }
  });

  it("keeps a change the room is too busy for, and goes offline (then retries) when unreachable", async () => {
    respond = () => new ApiError(429, "too_many_requests", "Wait a minute.");
    const { c, got, handlers } = open();
    await flush();
    c.send({ t: "cmd", cmd: cmd(9) });
    await flush();
    expect(got).toEqual([{ t: "busy", id: ID(9), reason: "Wait a minute." }]);
    respond = () => new ApiError(0, "offline", "Couldn't reach Buildpair.");
    c.send({ t: "cmd", cmd: cmd(10) });
    await flush();
    expect(handlers.onClose).toHaveBeenCalledTimes(1);
    c.close();
  });

  it("stops at a failed change, so nothing after it goes out first", async () => {
    let first = true;
    respond = (path) => {
      if (!path.endsWith("/commands")) return {};
      if (first) {
        first = false;
        return new ApiError(503, "server_error", "Something failed on our side.");
      }
      return { results: [{ ok: false, reason: "That item no longer exists." }] };
    };
    const { c, got, handlers } = open();
    await flush();
    c.send({ t: "cmd", cmd: cmd(21) });
    c.send({ t: "cmd", cmd: cmd(22) });
    await flush();
    expect(calls.filter((x) => x.path.endsWith("/commands"))).toHaveLength(1);
    expect(got).toEqual([]);
    expect(handlers.onClose).toHaveBeenCalledTimes(1);
    c.close();
  });
});
