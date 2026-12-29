// Buildpair's service worker. It does notifications and nothing else: no fetch handler, no caching, so a deploy
// reaches everybody at once. It runs only for people who turned notifications on in this browser.

// A new version takes over at once, so what it does is never older than the page that asked for it.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

/**
 * Chrome, Edge and the other Chromium browsers let a push show nothing when a tab is in view. Safari and Firefox
 * count a push that shows nothing against the site and, in Safari, end the subscription after a few. So only
 * Chromium is trusted with that. It says so itself, in `userAgentData` or, older, in its name.
 */
function chromium() {
  const nav = self.navigator || {};
  const brands = nav.userAgentData?.brands || [];
  if (brands.some((b) => /^Chromium$/i.test(b.brand))) return true;
  return /\b(Chrome|Chromium)\//.test(nav.userAgent || "") && !/\b(CriOS|FxiOS)\//.test(nav.userAgent || "");
}

const ID = /^[0-9A-Za-z]{1,40}$/;
/**
 * What this version knows. A summary is what came in quiet hours, told in one when they end. A message or a reaction
 * comes under its space's tag, so a newer one replaces the one that is there.
 */
const KINDS = ["reminder", "request", "invitation", "summary", "message", "reaction"];
/** The kinds that are about one space, and open it. */
const SPACE_KINDS = ["message", "reaction"];
const text = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");

/** What a push says, read defensively. Only our server can make one for this browser, but nothing is trusted. */
function read(event) {
  try {
    const m = event.data ? event.data.json() : null;
    if (!m || typeof m !== "object") return null;
    // A kind from a newer server than this worker: its words are shown, and pressing it opens the start page.
    if (!KINDS.includes(m.k)) {
      const [title, body] = [text(m.title, 100), text(m.body, 300)];
      return title && body ? { kind: "other", title, body, tag: text(m.tag, 100) || "buildpair" } : null;
    }
    const kind = m.k;
    if (!ID.test(text(m.spaceId, 41))) return null;
    const itemId = typeof m.itemId === "string" && ID.test(m.itemId) ? m.itemId : null;
    if (kind === "reminder" && !itemId) return null;
    return {
      kind,
      title: text(m.title, 100) || "Buildpair",
      body: text(m.body, 300),
      tag: text(m.tag, 100) || kind,
      spaceId: m.spaceId,
      itemId,
    };
  } catch {
    return null;
  }
}

/**
 * Where pressing a notification goes: the item, the space of a message or reaction, the Spaces list where join
 * requests wait, or Activity, which has all.
 */
const pathFor = (d) =>
  d.kind === "reminder"
    ? `/spaces/${d.spaceId}?item=${d.itemId}`
    : SPACE_KINDS.includes(d.kind)
      ? `/spaces/${d.spaceId}`
      : d.kind === "request"
        ? "/spaces"
        : "/activity";

self.addEventListener("push", (event) => event.waitUntil(onPush(event)));

async function onPush(event) {
  const message = read(event);
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  // A Buildpair tab in view already shows it inside the app, so in Chromium no notification shows on top of it.
  // Elsewhere it shows anyway (and the tab is told, below, so it doesn't show it too).
  if (chromium() && windows.some((w) => w.visibilityState === "visible")) return;
  // Every push shows something (Safari allows nothing else), so one we can't read still says so.
  const d = message || {
    kind: "reminder",
    title: "Buildpair",
    body: "You have something new.",
    tag: "buildpair",
    spaceId: "",
    itemId: null,
  };
  await self.registration.showNotification(d.title, {
    body: d.body,
    tag: d.tag,
    data:
      message && d.kind !== "other"
        ? { kind: d.kind, spaceId: d.spaceId, itemId: d.itemId }
        : { kind: "other" },
  });
  // Tabs that are hidden would show the reminder later, when they come back into view, and one in view would
  // show it now. It has been shown.
  if (message && d.kind === "reminder")
    for (const w of windows) w.postMessage({ t: "notified", spaceId: d.spaceId, itemId: d.itemId });
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(onClick(event.notification.data || {}));
});

async function onClick(data) {
  const ok =
    data.kind === "reminder"
      ? ID.test(data.spaceId || "") && ID.test(data.itemId || "")
      : SPACE_KINDS.includes(data.kind)
        ? ID.test(data.spaceId || "")
        : KINDS.includes(data.kind);
  const path = ok ? pathFor(data) : "/";
  const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const open = windows.find((w) => new URL(w.url).origin === self.location.origin);
  if (!open) {
    await self.clients.openWindow(path);
    return;
  }
  // The open tab goes there itself, so nothing is lost by a reload.
  await open.focus();
  open.postMessage({ t: "open", path });
}
