/**
 * Notifications in this browser (the web app only): turning them on and off, and what to say about it. It talks to
 * the browser through `PushEnv` so the rules can be tested without one. Nothing here asks the browser a question
 * until `enable` is called, which only a button does.
 */

/** What the switch and the offer under a reminder should show. */
export type PushState = {
  kind: /** Not offered at all: this server has no key, or this isn't a web browser. */
    | "hidden"
    /** This browser can't do it. */
    | "unsupported"
    /** The person told the browser no. Only the browser's site settings can undo that. */
    | "blocked"
    /** Never asked, so the offer shows. */
    | "ask"
    /** Allowed once, and turned off here since. */
    | "off"
    | "on";
  /** Something is happening after a press. */
  busy: boolean;
  /** What went wrong the last time, in plain words, or "". */
  error: string;
};

export type Subscription = {
  endpoint: string;
  /** The key it was made for. */
  options?: { applicationServerKey: ArrayBuffer | null };
  toJSON(): { keys?: { p256dh?: string; auth?: string } };
  unsubscribe(): Promise<boolean>;
};
export type Registration = {
  pushManager: {
    getSubscription(): Promise<Subscription | null>;
    subscribe(options: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }): Promise<Subscription>;
  };
};
export type Permission = "default" | "granted" | "denied";

export type PushEnv = {
  /** Service workers, push and notifications are all there. */
  supported(): boolean;
  permission(): Permission;
  requestPermission(): Promise<Permission>;
  /** The service worker, started if it wasn't. */
  register(): Promise<Registration>;
  /** The service worker if it was started before, without starting it. */
  existing(): Promise<Registration | null>;
  api<T>(path: string, init?: { method?: "GET" | "POST"; body?: unknown; as?: string }): Promise<T>;
  /** The device's time zone, for quiet hours, when it says one. */
  zone(): string | undefined;
  /** Who turned notifications on in this browser (one person at a time), kept on the device. */
  owner: { get(): Promise<string | null>; set(id: string): Promise<void>; clear(): Promise<void> };
};

/**
 * Where the service worker may send a tab when a notification is pressed: Activity, Spaces, a space (a message or a
 * reaction) or an item in one (a reminder). Read strictly, since a tab acts on it.
 */
const OPEN = /^\/activity$|^\/spaces(\/[0-9A-Za-z]{1,40}(\?item=[0-9A-Za-z]{1,40})?)?$/;
export const mayOpen = (path: string) => OPEN.test(path);

/** How long signing out waits for the server before it leaves the rest to the browser's own unsubscribe. */
export const LEAVE_WAIT_MS = 3000;

const words = {
  failed: "Couldn't turn on notifications. Try again in a moment.",
  service: "This browser couldn't reach its notification service. Try again later.",
  refused: "This browser can't get notifications from Buildpair. Try another browser.",
  declined: "Notifications are still off. You can turn them on any time.",
  offline: "Couldn't reach Buildpair. Check your connection.",
};

/** base64url to bytes, for the key the browser subscribes with. */
function keyBytes(text: string): Uint8Array {
  const s = text.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

/** Whether a subscription was made for this key. One that doesn't say is taken to be. */
const madeFor = (sub: Subscription, wanted: Uint8Array) => {
  const have = sub.options?.applicationServerKey;
  if (!have) return true;
  const x = new Uint8Array(have);
  return x.length === wanted.length && x.every((v, i) => v === wanted[i]);
};

export function createPush(env: PushEnv) {
  let state: PushState = { kind: "hidden", busy: false, error: "" };
  const listeners = new Set<() => void>();
  const set = (next: Partial<PushState>) => {
    state = { ...state, ...next };
    for (const l of listeners) l();
  };
  /** The server's key for this environment: undefined until asked, null when it has none. */
  let key: string | null | undefined;
  /** Counts presses and refreshes, so an answer that comes after a newer one is not used. */
  let turn = 0;

  async function serverKey(userId: string): Promise<string | null | undefined> {
    if (key !== undefined) return key;
    try {
      key = (await env.api<{ key: string | null }>("/me/push", { as: userId })).key;
    } catch {
      // Not known yet (offline, say): nothing is offered until it is.
      return undefined;
    }
    return key;
  }

  async function current(): Promise<Subscription | null> {
    try {
      return (await (await env.existing())?.pushManager.getSubscription()) ?? null;
    } catch {
      return null;
    }
  }

  /** Tell the server about this browser (again is fine). */
  function save(userId: string, sub: Subscription) {
    const keys = sub.toJSON().keys;
    const body = { endpoint: sub.endpoint, keys, zone: env.zone() };
    return env.api("/me/push", { method: "POST", as: userId, body });
  }

  /** Work out what to show. Never asks the browser anything. */
  async function refresh(userId: string): Promise<void> {
    // Turning it on or off is under way and says how it ended itself. Taking a turn here would leave it busy.
    // Signing out still takes over.
    if (state.busy && userId) return;
    const mine = ++turn;
    if (!userId) return void set({ kind: "hidden", busy: false });
    // Where the server has no key nothing is shown at all, not even that this browser can't.
    const k = await serverKey(userId);
    if (mine !== turn) return;
    if (!k) return void set({ kind: "hidden" });
    if (!env.supported()) return void set({ kind: "unsupported", busy: false });
    const permission = env.permission();
    if (permission === "denied") return void set({ kind: "blocked" });
    const sub = permission === "granted" ? await current() : null;
    if (mine !== turn) return;
    const who = await env.owner.get();
    if (sub && who === userId) {
      const wanted = keyBytes(k);
      if (!madeFor(sub, wanted)) {
        // The server's key changed since: the old subscription can never be sent to. Permission is still
        // granted (a subscription was found), so it is made again for the new key without asking anything.
        const old = sub.endpoint;
        await sub.unsubscribe().catch(() => false);
        void env
          .api("/me/push/remove", { method: "POST", as: userId, body: { endpoint: old } })
          .catch(() => undefined);
        try {
          const fresh = await (await env.register()).pushManager.subscribe({
            userVisibleOnly: true,
            applicationServerKey: wanted,
          });
          await save(userId, fresh);
        } catch {
          if (mine === turn) set({ kind: "off" });
          return;
        }
        if (mine === turn) set({ kind: "on" });
        return;
      }
      set({ kind: "on" });
      // The server may have lost it (a new hub, a key that changed): saying it again puts it back.
      void save(userId, sub).catch(() => undefined);
      return;
    }
    set({ kind: permission === "default" ? "ask" : "off" });
  }

  /** Someone else is signed in now, or the app has just started: a subscription that belongs to another person goes. */
  async function reconcile(userId: string): Promise<void> {
    const who = await env.owner.get();
    const sub = await current();
    // A subscription that isn't known to be this person's goes, including one nobody is recorded for. When the
    // browser can't take it off, the record stays, so this is tried again the next time.
    if (sub && who !== userId) {
      const gone = await sub.unsubscribe().catch(() => false);
      if (gone && who) await env.owner.clear();
    } else if (!sub && who && who !== userId) {
      await env.owner.clear();
    }
    await refresh(userId);
  }

  /** The button. Asks the browser its question (this must run straight from the press), then subscribes. */
  async function enable(userId: string): Promise<void> {
    // Before taking a turn: a second press must not make the first one's end count for nothing.
    if (state.busy || !env.supported() || !key) return;
    const mine = ++turn;
    // Told no already: the browser won't ask again, and neither do we.
    if (env.permission() === "denied") return void set({ kind: "blocked", error: "" });
    set({ busy: true, error: "" });
    const done = (next: Partial<PushState>) => {
      if (mine === turn) set({ busy: false, ...next });
    };
    try {
      const permission = env.permission() === "granted" ? "granted" : await env.requestPermission();
      if (permission === "denied") return done({ kind: "blocked" });
      if (permission !== "granted") return done({ kind: "ask", error: words.declined });
      const reg = await env.register();
      const wanted = keyBytes(key);
      let sub = await reg.pushManager.getSubscription();
      // One made for another key or person is of no use here.
      const who = await env.owner.get();
      if (sub && (who !== userId || !madeFor(sub, wanted))) {
        await sub.unsubscribe().catch(() => false);
        sub = null;
      }
      try {
        sub ??= await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: wanted });
      } catch {
        return done({ kind: "off", error: words.service });
      }
      // The record comes before the server's list, so a failure between them leaves a subscription that is
      // known to be this person's (and is taken off at the next start if need be), never one with no owner.
      await env.owner.set(userId);
      try {
        await save(userId, sub);
      } catch (e) {
        if (
          await sub.unsubscribe().then(
            (r) => r,
            () => false,
          )
        )
          await env.owner.clear();
        const status = (e as { status?: number }).status;
        return done({
          kind: "off",
          error: status === 0 ? words.offline : status === 400 ? words.refused : words.failed,
        });
      }
      done({ kind: "on" });
    } catch {
      done({ error: words.failed });
    }
  }

  /** Take this browser off, here and on the server. The browser's own part never depends on the server. */
  async function disable(userId: string): Promise<void> {
    if (state.busy) return;
    const mine = ++turn;
    set({ busy: true, error: "" });
    await leave(userId);
    if (mine === turn) set({ busy: false, kind: env.permission() === "denied" ? "blocked" : "off" });
  }

  /**
   * Sign-out, and turning it off: first the browser's own subscription, so nothing can reach it from here on, then the
   * server's list. The server is waited for a few seconds at most, and not at all if it can't be reached.
   */
  async function leave(userId?: string): Promise<void> {
    const sub = await current();
    const who = userId ?? (await env.owner.get()) ?? undefined;
    if (!sub) return env.owner.clear();
    const endpoint = sub.endpoint;
    // If the browser can't take it off, who it belongs to is kept, so the next start tries again.
    if (
      await sub.unsubscribe().then(
        (r) => r,
        () => false,
      )
    )
      await env.owner.clear();
    const told = env.api("/me/push/remove", {
      method: "POST",
      body: { endpoint },
      ...(who ? { as: who } : {}),
    });
    await Promise.race([told.catch(() => undefined), new Promise((r) => setTimeout(r, LEAVE_WAIT_MS))]);
  }

  return {
    getState: () => state,
    subscribe(l: () => void) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    refresh,
    reconcile,
    enable,
    disable,
    /** Signing out. The person is the one who is leaving, as the server is asked in their name. */
    leave,
  };
}
