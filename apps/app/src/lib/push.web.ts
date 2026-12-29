import { useSyncExternalStore } from "react";
import { api } from "./api";
import { createPush, type PushEnv, type Registration } from "./push-client";
import { kvStorage } from "./storage";
import { shownAsNotification } from "./ticks";
import { knownZone } from "./zone";

const OWNER = "push-owner";

const supported = () =>
  typeof navigator !== "undefined" &&
  typeof window !== "undefined" &&
  "serviceWorker" in navigator &&
  "PushManager" in window &&
  "Notification" in window;

const env: PushEnv = {
  supported,
  permission: () => Notification.permission,
  requestPermission: () => Notification.requestPermission(),
  register: async () => {
    await navigator.serviceWorker.register("/sw.js");
    return (await navigator.serviceWorker.ready) as unknown as Registration;
  },
  existing: async () =>
    ((await navigator.serviceWorker.getRegistration("/")) as unknown as Registration) ?? null,
  api,
  zone: knownZone,
  owner: {
    get: () => kvStorage.get(OWNER),
    set: (id) => kvStorage.set(OWNER, id),
    clear: () => kvStorage.remove(OWNER),
  },
};

const push = createPush(env);

export const usePush = () => useSyncExternalStore(push.subscribe, push.getState, push.getState);
export const refreshPush = push.refresh;
export const reconcilePush = push.reconcile;
export const enablePush = push.enable;
export const disablePush = push.disable;
export const leavePush = push.leave;

/** What the service worker may tell a tab, read strictly. */
const OPEN = /^\/activity$|^\/spaces(\/[0-9A-Za-z]{1,40}\?item=[0-9A-Za-z]{1,40})?$/;
const ID = /^[0-9A-Za-z]{1,40}$/;

/**
 * Listen to the service worker: a notification was pressed and this tab should go there (`open` gets the path), or a
 * notification showed a reminder, so it isn't shown again here. Returns what stops listening.
 */
export function listenToNotifications(open: (path: string) => void): () => void {
  if (!supported()) return () => undefined;
  const onMessage = (e: MessageEvent) => {
    const m = e.data as { t?: unknown; path?: unknown; spaceId?: unknown; itemId?: unknown } | null;
    if (!m || typeof m !== "object") return;
    if (m.t === "open" && typeof m.path === "string" && OPEN.test(m.path)) open(m.path);
    else if (m.t === "notified" && typeof m.spaceId === "string" && typeof m.itemId === "string")
      if (ID.test(m.spaceId) && ID.test(m.itemId))
        shownAsNotification({ spaceId: m.spaceId, itemId: m.itemId });
  };
  navigator.serviceWorker.addEventListener("message", onMessage);
  return () => navigator.serviceWorker.removeEventListener("message", onMessage);
}
