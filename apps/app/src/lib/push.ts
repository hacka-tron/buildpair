import type { PushState } from "./push-client";

/**
 * Notifications in a browser (see push.web.ts). Phones have their own kind, which comes later, so here nothing
 * is offered and every call does nothing.
 */
const hidden: PushState = { kind: "hidden", busy: false, error: "" };

export const usePush = (): PushState => hidden;
export const refreshPush = async (_userId: string): Promise<void> => undefined;
export const reconcilePush = async (_userId: string): Promise<void> => undefined;
export const enablePush = async (_userId: string): Promise<void> => undefined;
export const disablePush = async (_userId: string): Promise<void> => undefined;
/** Sign-out: nothing to take off. */
export const leavePush = async (_userId?: string): Promise<void> => undefined;
/** Messages from the service worker (none here). Returns what stops listening. */
export const listenToNotifications =
  (_open: (path: string) => void): (() => void) =>
  () =>
    undefined;
