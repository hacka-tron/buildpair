/** Where a person's reminders are kept on the device: a copy of what the server has, and choices not sent yet. */
export const REMINDERS_PREFIX = "reminders:";
export const remindersKey = (userId: string) => `${REMINDERS_PREFIX}${userId}`;
export const remindersUnsentKey = (userId: string) => `reminders-unsent:${userId}`;
