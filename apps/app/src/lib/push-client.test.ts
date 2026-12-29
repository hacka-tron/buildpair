import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createPush,
  LEAVE_WAIT_MS,
  mayOpen,
  type Permission,
  type PushEnv,
  type Subscription,
} from "./push-client";

const KEY = "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"; // gitleaks:allow (the public example of RFC 8291)

/** A browser that does what the real one does, and notes every question put to it. */
function browser(over: Partial<{ permission: Permission; supported: boolean; key: string | null }> = {}) {
  const log: string[] = [];
  const calls: { path: string; body?: unknown; as?: string }[] = [];
  let n = 0;
  const b = {
    permission: over.permission ?? "default",
    supported: over.supported ?? true,
    key: over.key === undefined ? KEY : over.key,
    owner: null as string | null,
    sub: null as (Subscription & { gone: boolean }) | null,
    answer: ((): unknown => ({ ok: true })) as (path: string) => unknown,
    asks: "granted" as Permission,
    subscribeFails: false,
    unsubscribeFails: false,
    /** The key a new subscription is made for, as the browser reports it. null: the browser doesn't say. */
    madeFor: null as ArrayBuffer | null,
    log,
    calls,
  };
  const make = () => {
    const sub = {
      endpoint: `https://fcm.googleapis.com/fcm/send/${++n}`,
      gone: false,
      options: { applicationServerKey: b.madeFor },
      toJSON: () => ({ keys: { p256dh: "pub", auth: "auth" } }),
      unsubscribe: async () => {
        log.push("unsubscribe");
        if (b.unsubscribeFails) return false;
        sub.gone = true;
        if (b.sub === sub) b.sub = null;
        return true;
      },
    };
    return sub;
  };
  const reg = {
    pushManager: {
      getSubscription: async () => b.sub,
      subscribe: async (opts?: { applicationServerKey?: Uint8Array }) => {
        log.push("subscribe");
        if (opts?.applicationServerKey) log.push(`for:${opts.applicationServerKey.length}`);
        if (b.subscribeFails) throw new Error("push service error");
        b.sub = make();
        return b.sub;
      },
    },
  };
  const env: PushEnv = {
    supported: () => b.supported,
    permission: () => b.permission,
    requestPermission: async () => {
      log.push("ask");
      b.permission = b.asks;
      return b.asks;
    },
    register: async () => {
      log.push("register");
      return reg;
    },
    existing: async () => reg,
    api: (async (path: string, init?: { body?: unknown; as?: string }) => {
      calls.push({ path, body: init?.body, as: init?.as });
      if (path === "/me/push" && !init?.body) return { key: b.key };
      const out = b.answer(path);
      if (out instanceof Error) throw out;
      return out;
    }) as PushEnv["api"],
    zone: () => "Europe/Berlin",
    owner: {
      get: async () => b.owner,
      set: async (id) => {
        b.owner = id;
      },
      clear: async () => {
        b.owner = null;
      },
    },
  };
  return { b, env, push: createPush(env) };
}
const error = (status: number) => Object.assign(new Error("x"), { status });

afterEach(() => vi.useRealTimers());

describe("what is offered", () => {
  it("nothing where the server has no key, and the browser is never asked anything", async () => {
    const { b, push } = browser({ key: null });
    await push.refresh("maya");
    expect(push.getState().kind).toBe("hidden");
    expect(b.log).toEqual([]);
  });

  it("says plainly when the browser can't, and when it was told no", async () => {
    const a = browser({ supported: false });
    await a.push.refresh("maya");
    expect(a.push.getState().kind).toBe("unsupported");
    // Where the server has no key it is not even said.
    const off = browser({ supported: false, key: null });
    await off.push.refresh("maya");
    expect(off.push.getState().kind).toBe("hidden");
    const d = browser({ permission: "denied" });
    await d.push.refresh("maya");
    expect(d.push.getState().kind).toBe("blocked");
    await d.push.enable("maya");
    expect(d.b.log).toEqual([]);
  });

  it("offers on a browser that has never been asked, without asking it", async () => {
    const { b, push } = browser();
    await push.refresh("maya");
    expect(push.getState()).toMatchObject({ kind: "ask", busy: false, error: "" });
    expect(b.log).toEqual([]);
    expect(b.calls.map((c) => c.path)).toEqual(["/me/push"]);
  });

  it("is off, not offered again, where it was allowed and then switched off", async () => {
    const { push } = browser({ permission: "granted" });
    await push.refresh("maya");
    expect(push.getState().kind).toBe("off");
  });

  it("shows nothing for nobody signed in", async () => {
    const { push } = browser();
    await push.refresh("");
    expect(push.getState().kind).toBe("hidden");
  });
});

describe("turning it on", () => {
  it("asks the browser only now, then subscribes with the server's key and tells the server", async () => {
    const { b, push } = browser();
    await push.refresh("maya");
    await push.enable("maya");
    expect(b.log).toEqual(["ask", "register", "subscribe", "for:65"]);
    expect(b.calls.at(-1)).toEqual({
      path: "/me/push",
      body: { endpoint: b.sub!.endpoint, keys: { p256dh: "pub", auth: "auth" }, zone: "Europe/Berlin" },
      as: "maya",
    });
    expect(b.owner).toBe("maya");
    expect(push.getState()).toMatchObject({ kind: "on", busy: false, error: "" });
  });

  it("a second press while the browser asks, or while it is turned off, changes nothing", async () => {
    const { b, env, push } = browser();
    await push.refresh("maya");
    let answer = (_: Permission) => {};
    env.requestPermission = () => new Promise((r) => (answer = r));
    const first = push.enable("maya");
    await push.enable("maya");
    await push.disable("maya");
    expect(push.getState()).toMatchObject({ kind: "ask", busy: true });
    b.permission = "granted";
    answer("granted");
    await first;
    expect(push.getState()).toEqual({ kind: "on", busy: false, error: "" });

    const off = push.disable("maya");
    await push.enable("maya");
    await push.disable("maya");
    await off;
    expect(push.getState()).toEqual({ kind: "off", busy: false, error: "" });
    expect(b.calls.filter((c) => c.path === "/me/push/remove")).toHaveLength(1);
  });

  it("a refresh while turning it on or off leaves that alone, so the switch is not left busy", async () => {
    const { b, env, push } = browser();
    await push.refresh("maya");
    let answer = (_: Permission) => {};
    env.requestPermission = () => new Promise((r) => (answer = r));
    const first = push.enable("maya");
    // Opening a space's people refreshes, while the browser still asks.
    await push.refresh("maya");
    b.permission = "granted";
    answer("granted");
    await first;
    expect(push.getState()).toEqual({ kind: "on", busy: false, error: "" });

    const off = push.disable("maya");
    await push.refresh("maya");
    await off;
    expect(push.getState()).toEqual({ kind: "off", busy: false, error: "" });
    // Afterwards a refresh works as before.
    await push.refresh("maya");
    expect(push.getState()).toEqual({ kind: "off", busy: false, error: "" });
  });

  it("stays off, and says so, when the question is dismissed", async () => {
    const { b, push } = browser();
    b.asks = "default";
    await push.refresh("maya");
    await push.enable("maya");
    expect(b.log).toEqual(["ask"]);
    expect(push.getState().kind).toBe("ask");
    expect(push.getState().error).toMatch(/still off/);
  });

  it("is blocked when the answer is no, and then nothing more is asked", async () => {
    const { b, push } = browser();
    b.asks = "denied";
    await push.refresh("maya");
    await push.enable("maya");
    expect(push.getState().kind).toBe("blocked");
    await push.enable("maya");
    expect(b.log).toEqual(["ask"]);
  });

  it("takes the subscription back when the server refuses it, and says why", async () => {
    const { b, push } = browser();
    b.answer = () => error(400);
    await push.refresh("maya");
    await push.enable("maya");
    expect(b.log).toContain("unsubscribe");
    expect(b.sub).toBeNull();
    expect(b.owner).toBeNull();
    expect(push.getState().kind).toBe("off");
    expect(push.getState().error).toMatch(/can't get notifications/);
  });

  it("says so when the browser's own notification service can't be reached", async () => {
    const { b, push } = browser();
    b.subscribeFails = true;
    await push.refresh("maya");
    await push.enable("maya");
    expect(push.getState().error).toMatch(/notification service/);
    expect(b.owner).toBeNull();
  });

  it("says so when Buildpair can't be reached, and leaves nothing behind", async () => {
    const { b, push } = browser();
    b.answer = () => error(0);
    await push.refresh("maya");
    await push.enable("maya");
    expect(push.getState().error).toMatch(/Check your connection/);
    expect(b.sub).toBeNull();
  });
});

describe("turning it off, signing out and another person", () => {
  async function on() {
    const t = browser();
    await t.push.refresh("maya");
    await t.push.enable("maya");
    t.b.calls.length = 0;
    t.b.log.length = 0;
    return t;
  }

  it("takes the browser's own subscription off first, then tells the server", async () => {
    const { b, push } = await on();
    const endpoint = b.sub!.endpoint;
    await push.disable("maya");
    expect(b.log).toEqual(["unsubscribe"]);
    expect(b.calls).toEqual([{ path: "/me/push/remove", body: { endpoint }, as: "maya" }]);
    expect(b.owner).toBeNull();
    expect(push.getState().kind).toBe("off");
  });

  it("signing out works when the server can't be reached", async () => {
    const { b, push } = await on();
    b.answer = () => error(0);
    await push.leave("maya");
    expect(b.sub).toBeNull();
    expect(b.owner).toBeNull();
  });

  it("signing out doesn't wait long for a server that doesn't answer", async () => {
    const { b, push } = await on();
    vi.useFakeTimers();
    b.answer = () => new Promise(() => undefined);
    let done = false;
    void push.leave("maya").then(() => (done = true));
    await vi.advanceTimersByTimeAsync(LEAVE_WAIT_MS - 1);
    expect(done).toBe(false);
    await vi.advanceTimersByTimeAsync(2);
    expect(done).toBe(true);
    expect(b.sub).toBeNull();
  });

  it("signing out with nothing turned on does nothing to the server", async () => {
    const { b, push } = browser();
    await push.leave("maya");
    expect(b.calls).toEqual([]);
  });

  it("a subscription made for someone else is taken off when another person is here", async () => {
    const { b, push } = await on();
    // Maya's session ended while the app was closed. Jordan signs in on this browser.
    await push.reconcile("jordan");
    expect(b.sub).toBeNull();
    expect(b.owner).toBeNull();
    expect(push.getState().kind).toBe("off");
    // And Jordan turning it on gets a subscription of their own.
    await push.enable("jordan");
    expect(b.owner).toBe("jordan");
    expect(b.calls.at(-1)).toMatchObject({ path: "/me/push", as: "jordan" });
  });

  it("a subscription that is the person's own is kept, and told to the server again", async () => {
    const { b, push } = await on();
    const sub = b.sub;
    await push.reconcile("maya");
    expect(b.sub).toBe(sub);
    expect(push.getState().kind).toBe("on");
    expect(b.calls.some((c) => c.path === "/me/push" && c.body)).toBe(true);
  });

  it("a subscription that belongs to another person is never reused on enable", async () => {
    const { b, push } = await on();
    const old = b.sub!.endpoint;
    b.owner = "someone-else";
    await push.enable("maya");
    expect(b.sub!.endpoint).not.toBe(old);
    expect(b.owner).toBe("maya");
  });

  it("is recorded as the person's before the server hears of it", async () => {
    const { b, push } = browser();
    const seen: (string | null)[] = [];
    b.answer = (path) => {
      if (path === "/me/push") seen.push(b.owner);
      return { ok: true };
    };
    await push.refresh("maya");
    await push.enable("maya");
    expect(seen).toEqual(["maya"]);
    // A server that refuses: nothing is left, owner included.
    const f = browser();
    f.b.answer = () => error(500);
    await f.push.refresh("maya");
    await f.push.enable("maya");
    expect(f.b.sub).toBeNull();
    expect(f.b.owner).toBeNull();
  });

  it("a subscription nobody is recorded for is taken off at start", async () => {
    const { b, push } = await on();
    b.owner = null;
    await push.reconcile("maya");
    expect(b.sub).toBeNull();
    expect(push.getState().kind).toBe("off");
  });

  it("when the browser can't take a subscription off, the record stays and the next start tries again", async () => {
    const { b, push } = await on();
    b.unsubscribeFails = true;
    await push.leave("maya");
    expect(b.sub).not.toBeNull();
    expect(b.owner).toBe("maya");
    // Jordan signs in later: still there, still Maya's, so it is tried again (and fails again here).
    await push.reconcile("jordan");
    expect(b.sub).not.toBeNull();
    expect(b.owner).toBe("maya");
    b.unsubscribeFails = false;
    await push.reconcile("jordan");
    expect(b.sub).toBeNull();
    expect(b.owner).toBeNull();
  });
});

describe("a key that changed", () => {
  const other = () => new Uint8Array(65).fill(7).buffer as ArrayBuffer;

  it("makes the subscription again for the new key, without asking, when permission is still granted", async () => {
    const { b, push } = browser();
    b.madeFor = other();
    await push.refresh("maya");
    await push.enable("maya");
    const first = b.sub!.endpoint;
    expect(push.getState().kind).toBe("on");
    // The subscription now on the browser is one made for the old key, and the person is the owner.
    b.sub!.options = { applicationServerKey: other() };
    b.madeFor = null;
    b.log.length = 0;
    b.calls.length = 0;
    await push.refresh("maya");
    expect(b.log).toEqual(["unsubscribe", "register", "subscribe", "for:65"]);
    expect(b.log).not.toContain("ask");
    expect(b.sub!.endpoint).not.toBe(first);
    expect(push.getState().kind).toBe("on");
    expect(b.calls.map((c) => c.path).sort()).toEqual(["/me/push", "/me/push/remove"]);
  });

  it("shows off when the new one can't be made", async () => {
    const { b, push } = browser();
    await push.refresh("maya");
    await push.enable("maya");
    b.sub!.options = { applicationServerKey: other() };
    b.subscribeFails = true;
    await push.refresh("maya");
    expect(push.getState().kind).toBe("off");
  });

  it("leaves a subscription made for the same key alone", async () => {
    const { b, push } = browser();
    b.madeFor = Uint8Array.from(atob(`${KEY.replace(/-/g, "+").replace(/_/g, "/")}=`), (c) => c.charCodeAt(0))
      .buffer as ArrayBuffer;
    await push.refresh("maya");
    await push.enable("maya");
    b.log.length = 0;
    await push.refresh("maya");
    expect(b.log).toEqual([]);
    expect(push.getState().kind).toBe("on");
  });
});

describe("where a pressed notification may take a tab", () => {
  const A = "01JZ8Q2V9W3X4Y5Z6A7B8C9D0A";
  it("to Activity, Spaces, a space, or an item in one", () => {
    for (const path of ["/activity", "/spaces", `/spaces/${A}`, `/spaces/${A}?item=${A}`])
      expect(mayOpen(path)).toBe(true);
  });
  it("nowhere else", () => {
    for (const path of [
      "/",
      "//evil.example",
      `/spaces/${A}/x`,
      "/spaces/../x",
      `/spaces/${A}?item=`,
      "/profile",
      `/spaces/${A}?x=1`,
    ])
      expect(mayOpen(path)).toBe(false);
  });
});
