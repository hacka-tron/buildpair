/** The rules behind adding someone you know: who is suggested, what a typed ID is, what counts on the bell. */

/** The letters an ID is made of (the same as the server's): no 0, O, 1, I or L. */
const CODE = /^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$/;

/**
 * A typed Buildpair ID as it's written, or null. Read the way the server reads it: any case, with or without
 * "BP", dashes of any kind and spaces.
 */
export function readBuildpairId(typed: string): string | null {
  let code = typed.toUpperCase().replace(/[\s\p{Pd}]/gu, "");
  if (code.length === 14 && code.startsWith("BP")) code = code.slice(2);
  return CODE.test(code) ? `BP-${code.slice(0, 4)}-${code.slice(4, 8)}-${code.slice(8)}` : null;
}

/** Someone is typing an ID that isn't whole yet (or has a letter no ID has). */
export const startsAsId = (typed: string) => /^\s*bp[\s\p{Pd}]/iu.test(typed);

export interface Suggestion {
  userId: string;
  name: string;
  /** The names of your other spaces they're in. */
  spaces: string[];
}

interface MemberView {
  name: string;
  members: Record<string, { userId: string; name: string }>;
}

/**
 * People you share another space with who can be invited to this one: not yourself, not anyone already here,
 * not anyone you blocked, and not anyone you're already waiting for. Made from the member lists the app has,
 * so there is no search on the server. Nobody is suggested until this space's own members are known.
 */
export function suggestions(input: {
  spaceId: string;
  userId: string;
  spaces: readonly { id: string; name: string }[];
  views: Record<string, MemberView | undefined>;
  blocked: ReadonlySet<string>;
  waiting?: ReadonlySet<string>;
}): Suggestion[] {
  const here = input.views[input.spaceId]?.members;
  if (!here?.[input.userId]) return [];
  const found = new Map<string, Suggestion>();
  for (const s of input.spaces) {
    const view = input.views[s.id];
    // Only a space you're really in: the server asks the same.
    if (s.id === input.spaceId || !view?.members[input.userId]) continue;
    for (const m of Object.values(view.members)) {
      const id = m.userId;
      if (id === input.userId || here[id] || input.blocked.has(id) || input.waiting?.has(id)) continue;
      const got = found.get(id) ?? { userId: id, name: m.name.trim() || "Someone", spaces: [] };
      got.spaces.push(view.name || s.name);
      found.set(id, got);
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

export const matchesName = (name: string, typed: string) =>
  name.toLocaleLowerCase().includes(typed.trim().toLocaleLowerCase());

/** "In Ship v1", "In Ship v1 and Life", "In Ship v1 and 2 more". */
export function knownFrom(spaces: readonly string[]): string {
  if (spaces.length <= 2) return `In ${spaces.join(" and ")}`;
  return `In ${spaces[0]} and ${spaces.length - 1} more`;
}

/** The open invitations to show: a block made just now hides one before the server's list says so. */
export const openInvitations = <T extends { fromUserId?: string }>(
  list: readonly T[],
  blocked: ReadonlySet<string>,
): T[] => list.filter((i) => !i.fromUserId || !blocked.has(i.fromUserId));

/** When the newest open invitation was sent, on the server's clock (0 with none). */
export const newestInvitation = (list: readonly { sentAt: number }[]) =>
  list.reduce((newest, i) => Math.max(newest, i.sentAt), 0);

/**
 * Whether an invitation came after this person last looked at Activity. It is measured against the same mark
 * as join requests, and with none yet it is not new.
 */
export const isNewInvitation = (sentAt: number, seenRequests: number | undefined) =>
  seenRequests !== undefined && sentAt > seenRequests;

/**
 * Whether pressing Enter sends what was typed as an ID. Never when it matches someone's name, and never for
 * twelve plain letters, which may well be a name ("Sandra Meyers"): without BP, a dash or a digit, only the
 * Invite button beside the ID sends it.
 */
export function sendsOnEnter(typed: string, matchesSomeone: boolean): boolean {
  if (matchesSomeone || !readBuildpairId(typed)) return false;
  return /[\d\p{Pd}]/u.test(typed) || typed.replace(/\s/g, "").length === 14;
}

/**
 * How far Activity marks join requests and invitations as seen. Nowhere while the invitations couldn't be
 * read, since one nobody saw would be passed over for good.
 */
export const seenUpTo = (invitationsRead: boolean, requestsAt: number, invitedAt: number) =>
  invitationsRead ? Math.max(requestsAt, invitedAt) : undefined;

/** The quiet line under an invitation. An older server doesn't say who invited, so nothing is said about it. */
export function invitationNote(from: string, fromOwner: boolean | undefined): string {
  const untold = `${from} is not told if you say no.`;
  return fromOwner === false ? `If you join, the owner still has to say yes. ${untold}` : untold;
}
