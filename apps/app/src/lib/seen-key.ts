/** Where how far a person has looked at Activity is kept on the device: a copy of what the server has, and what isn't sent yet. */
export const SEEN_PREFIX = "seen:";
export const seenKey = (userId: string) => `${SEEN_PREFIX}${userId}`;
export const seenUnsentKey = (userId: string) => `seen-unsent:${userId}`;
