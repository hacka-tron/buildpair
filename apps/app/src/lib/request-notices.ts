// On its own, with no imports: the Spaces list listens as it loads, and it and use-space.ts import each other
// in a circle (through transport.ts), so neither can be counted on to be ready first.

const requestListeners = new Set<(spaceId?: string) => void>();
/**
 * Runs `fn` when the inbox says who's waiting to join a space changed (with its ID), and after every
 * (re)connect (with none, since any may have changed).
 */
export function onRequestsChanged(fn: (spaceId?: string) => void) {
  requestListeners.add(fn);
  return () => requestListeners.delete(fn);
}
export const requestsChanged = (spaceId?: string) => {
  for (const fn of requestListeners) fn(spaceId);
};
