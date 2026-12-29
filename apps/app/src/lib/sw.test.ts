import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";

const source = readFileSync(join(__dirname, "../../public/sw.js"), "utf8");
const A = "01JZ8Q2V9W3X4Y5Z6A7B8C9D0A";
const B = "01JZ8Q2V9W3X4Y5Z6A7B8C9D0B";

type Win = {
  url: string;
  visibilityState: string;
  focus: ReturnType<typeof vi.fn>;
  postMessage: ReturnType<typeof vi.fn>;
};
const win = (over: Partial<Win> = {}): Win => ({
  url: "https://app.buildpair.app/spaces",
  visibilityState: "hidden",
  focus: vi.fn(async () => undefined),
  postMessage: vi.fn(),
  ...over,
});

/** The worker, run with a stand-in for what a browser gives it. */
const CHROME = {
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  userAgentData: { brands: [{ brand: "Chromium" }, { brand: "Google Chrome" }] },
};
const SAFARI = {
  userAgent:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
};
const FIREFOX = {
  userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:133.0) Gecko/20100101 Firefox/133.0",
};
const IOS_CHROME = {
  userAgent:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1",
};

function worker(windows: Win[] = [], navigator: object = CHROME) {
  const handlers = new Map<string, (e: unknown) => void>();
  const shown: { title: string; options: { body: string; tag: string; data: unknown } }[] = [];
  const opened: string[] = [];
  const self = {
    navigator,
    location: { origin: "https://app.buildpair.app" },
    addEventListener: (name: string, fn: (e: unknown) => void) => handlers.set(name, fn),
    skipWaiting: vi.fn(),
    clients: {
      claim: vi.fn(async () => undefined),
      matchAll: async () => windows,
      openWindow: async (url: string) => void opened.push(url),
    },
    registration: {
      showNotification: async (title: string, options: { body: string; tag: string; data: unknown }) =>
        void shown.push({ title, options }),
    },
  };
  runInNewContext(source, { self, URL, JSON });
  const run = async (name: string, event: object) => {
    let pending: Promise<unknown> = Promise.resolve();
    handlers.get(name)?.({ ...event, waitUntil: (p: Promise<unknown>) => (pending = p) });
    await pending;
  };
  const push = (data: unknown) =>
    run("push", {
      data: data === undefined ? null : { json: () => (typeof data === "string" ? JSON.parse(data) : data) },
    });
  return { handlers, shown, opened, run, push, self };
}
const reminder = {
  k: "reminder",
  title: "Reminder",
  body: "Call the bank is due today 3:00 PM",
  tag: `reminder:${A}`,
  spaceId: B,
  itemId: A,
};
const request = {
  k: "request",
  title: "Join request",
  body: "Someone asks to join Builders",
  tag: `request:${B}`,
  spaceId: B,
};

describe("the service worker", () => {
  it("does notifications only: no fetch handler, no caching", () => {
    const w = worker();
    expect([...w.handlers.keys()].sort()).toEqual(["activate", "install", "notificationclick", "push"]);
    expect(source.replace(/\/\/.*$/gm, "")).not.toMatch(/\bcaches\b|\bfetch\b|importScripts|localStorage/);
  });

  it("shows a reminder with its words, and tells tabs that are out of view it was shown", async () => {
    const hidden = win();
    const w = worker([hidden]);
    await w.push(reminder);
    expect(w.shown).toEqual([
      {
        title: "Reminder",
        options: {
          body: "Call the bank is due today 3:00 PM",
          tag: `reminder:${A}`,
          data: { kind: "reminder", spaceId: B, itemId: A },
        },
      },
    ]);
    expect(hidden.postMessage).toHaveBeenCalledWith({ t: "notified", spaceId: B, itemId: A });
  });

  it("shows a join request, without telling tabs anything", async () => {
    const hidden = win();
    const w = worker([hidden]);
    await w.push(request);
    expect(w.shown[0]).toMatchObject({
      title: "Join request",
      options: { data: { kind: "request", spaceId: B } },
    });
    expect(hidden.postMessage).not.toHaveBeenCalled();
  });

  it("shows an invitation and the summary after quiet hours", async () => {
    const w = worker([win()]);
    await w.push({ ...request, k: "invitation", title: "Invitation", body: "Someone invites you to Life" });
    await w.push({ ...request, k: "summary", title: "While you were away", body: "2 join requests in Life" });
    expect(w.shown).toMatchObject([
      { title: "Invitation", options: { data: { kind: "invitation", spaceId: B } } },
      { title: "While you were away", options: { data: { kind: "summary", spaceId: B } } },
    ]);
  });

  it("shows a message and a reaction under their space's tag, so a newer one replaces the one that is there", async () => {
    const w = worker([win()]);
    const message = {
      k: "message",
      title: "Jordan in Life",
      body: "Go go go",
      tag: `messages:${B}`,
      spaceId: B,
    };
    await w.push(message);
    await w.push({ ...message, title: "Jordan and Sam in Life", body: "4 new messages" });
    await w.push({
      k: "reaction",
      title: "Life",
      body: "Alex and 4 others reacted 🔥",
      tag: `reactions:${B}`,
      spaceId: B,
    });
    expect(w.shown).toEqual([
      {
        title: "Jordan in Life",
        options: {
          body: "Go go go",
          tag: `messages:${B}`,
          data: { kind: "message", spaceId: B, itemId: null },
        },
      },
      {
        title: "Jordan and Sam in Life",
        options: {
          body: "4 new messages",
          tag: `messages:${B}`,
          data: { kind: "message", spaceId: B, itemId: null },
        },
      },
      {
        title: "Life",
        options: {
          body: "Alex and 4 others reacted 🔥",
          tag: `reactions:${B}`,
          data: { kind: "reaction", spaceId: B, itemId: null },
        },
      },
    ]);
  });

  it("shows nothing for a message when a Buildpair tab is in view in Chromium, also one showing another space", async () => {
    const w = worker([win({ url: `https://app.buildpair.app/spaces/${A}`, visibilityState: "visible" })]);
    await w.push({ k: "message", title: "Jordan in Life", body: "Hi", tag: `messages:${B}`, spaceId: B });
    expect(w.shown).toEqual([]);
  });

  it("shows the words of a kind it doesn't know yet, cut to size, and nothing else of it", async () => {
    const w = worker([]);
    await w.push({
      k: "later",
      title: "Jordan in Life",
      body: "Go go go",
      spaceId: "../x",
      path: "//evil.example",
    });
    expect(w.shown).toEqual([
      { title: "Jordan in Life", options: { body: "Go go go", tag: "buildpair", data: { kind: "other" } } },
    ]);
  });

  it("shows nothing when a Buildpair tab is in view, since the app shows it", async () => {
    const w = worker([win(), win({ visibilityState: "visible" })]);
    await w.push(reminder);
    expect(w.shown).toEqual([]);
  });

  it("shows it anyway in a browser that isn't Chromium, and tells every tab so the app doesn't show it too", async () => {
    for (const nav of [SAFARI, FIREFOX, IOS_CHROME]) {
      const inView = win({ visibilityState: "visible" });
      const hidden = win();
      const w = worker([hidden, inView], nav);
      await w.push(reminder);
      expect(w.shown).toHaveLength(1);
      expect(inView.postMessage).toHaveBeenCalledWith({ t: "notified", spaceId: B, itemId: A });
      expect(hidden.postMessage).toHaveBeenCalledWith({ t: "notified", spaceId: B, itemId: A });
    }
  });

  it("still keeps quiet for a tab in view in Chrome and Edge, by its brands or by its name", async () => {
    const edge = {
      userAgent:
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
    };
    for (const nav of [CHROME, edge]) {
      const w = worker([win({ visibilityState: "visible" })], nav);
      await w.push(reminder);
      expect(w.shown).toEqual([]);
    }
  });

  it("still shows something for a push it can't read, because every push has to", async () => {
    for (const bad of [
      undefined,
      "not json",
      { k: "other" },
      { k: "reminder", spaceId: "../x", itemId: A },
      { k: "reminder", spaceId: B },
      5,
    ]) {
      const w = worker([]);
      await w.push(bad as never);
      expect(w.shown).toHaveLength(1);
      expect(w.shown[0]!.options.data).toEqual({ kind: "other" });
    }
  });

  it("cuts what is too long, and never lets a number or object in as text", async () => {
    const w = worker([]);
    await w.push({ ...reminder, title: "t".repeat(500), body: { x: 1 } });
    expect(w.shown[0]!.title).toHaveLength(100);
    expect(w.shown[0]!.options.body).toBe("");
  });

  describe("pressing a notification", () => {
    const click = (w: ReturnType<typeof worker>, data: unknown) => {
      const closed = vi.fn();
      return w.run("notificationclick", { notification: { close: closed, data } }).then(() => closed);
    };

    it("opens the item in a new tab when none is open", async () => {
      const w = worker([]);
      const closed = await click(w, { kind: "reminder", spaceId: B, itemId: A });
      expect(closed).toHaveBeenCalled();
      expect(w.opened).toEqual([`/spaces/${B}?item=${A}`]);
    });

    it("opens the requests for a join request", async () => {
      const w = worker([]);
      await click(w, { kind: "request", spaceId: B });
      expect(w.opened).toEqual(["/spaces"]);
    });

    it("opens the space for a message or a reaction", async () => {
      for (const kind of ["message", "reaction"]) {
        const w = worker([]);
        await click(w, { kind, spaceId: B, itemId: null });
        expect(w.opened).toEqual([`/spaces/${B}`]);
        const open = win();
        await click(worker([open]), { kind, spaceId: B });
        expect(open.postMessage).toHaveBeenCalledWith({ t: "open", path: `/spaces/${B}` });
      }
    });

    it("opens Activity, where invitations wait, for an invitation and for the summary", async () => {
      for (const kind of ["invitation", "summary"]) {
        const w = worker([]);
        await click(w, { kind, spaceId: B });
        expect(w.opened).toEqual(["/activity"]);
        const open = win();
        await click(worker([open]), { kind, spaceId: B });
        expect(open.postMessage).toHaveBeenCalledWith({ t: "open", path: "/activity" });
      }
    });

    it("brings an open tab there instead of making another", async () => {
      const open = win();
      const w = worker([win({ url: "https://evil.example/" }), open]);
      await click(w, { kind: "reminder", spaceId: B, itemId: A });
      expect(w.opened).toEqual([]);
      expect(open.focus).toHaveBeenCalled();
      expect(open.postMessage).toHaveBeenCalledWith({ t: "open", path: `/spaces/${B}?item=${A}` });
    });

    it("goes to the start page for anything it doesn't understand", async () => {
      for (const data of [
        {},
        null,
        { kind: "reminder", spaceId: "../../x", itemId: A },
        { kind: "x" },
        { kind: "message", spaceId: "../x" },
        { kind: "reaction" },
      ]) {
        const w = worker([]);
        await click(w, data);
        expect(w.opened).toEqual(["/"]);
      }
    });
  });

  it("takes over at once", async () => {
    const w = worker();
    await w.run("install", {});
    await w.run("activate", {});
    expect(w.self.skipWaiting).toHaveBeenCalled();
    expect(w.self.clients.claim).toHaveBeenCalled();
  });
});
