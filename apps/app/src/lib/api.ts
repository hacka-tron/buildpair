import type { SpaceColor, SpaceSymbol } from "@buildpair/protocol";
import { authHeaders } from "./auth";
import { API_URL } from "./config";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/**
 * Who the screen on show was drawn for: "" when nobody was signed in, undefined before the first draw. Requests
 * that don't say whose they are name this person, so a tab left open for someone who signed out is refused
 * once another person is signed in, instead of acting as them.
 */
let drawnForPerson: string | undefined;
export function drawnFor(userId: string | undefined) {
  drawnForPerson = userId;
}

/** The person the screens were drawn for ("" when nobody is signed in). What is kept on the device for them is theirs alone. */
export const drawnPerson = () => drawnForPerson ?? "";

/** The same name for calls that don't go through `api()` (Better Auth's profile update), as fetch options. */
export function asQuery(): { query: { as: string } } | undefined {
  return drawnForPerson === undefined ? undefined : { query: { as: drawnForPerson } };
}

/** The one way feature code talks to the API: JSON in, JSON out, errors with a readable message. */
export async function api<T>(
  path: string,
  init: {
    method?: "GET" | "POST";
    body?: unknown;
    /** Whose request this is (default: the person the screen was drawn for). The server refuses it when someone else is signed in by now. */
    as?: string;
  } = {},
): Promise<T> {
  let res: Response;
  const who = init.as ?? drawnForPerson;
  const as = who === undefined ? "" : `${path.includes("?") ? "&" : "?"}as=${encodeURIComponent(who)}`;
  try {
    res = await fetch(`${API_URL}${path}${as}`, {
      method: init.method ?? "GET",
      credentials: "include",
      headers: { "content-type": "application/json", ...(await authHeaders()) },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new ApiError(0, "offline", "Couldn't reach Buildpair. Check your connection.");
  }
  const data = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
  if (!res.ok)
    throw new ApiError(res.status, data.code ?? "error", data.error ?? "Something went wrong. Try again.");
  return data as T;
}

export interface SpaceSummary {
  id: string;
  name: string;
  purpose: string;
  /** Picked by the owner; null or missing means the automatic color. */
  color?: SpaceColor | null;
  /** Picked by the owner; null or missing means the automatic symbol. */
  symbol?: SpaceSymbol | null;
  role: "owner" | "supporter";
  /** The owner closed it. Left out by an older server. */
  archived?: boolean;
  /** Owners only: how many people are asking to join. */
  requests?: number;
  /** Owners only: when the newest of them asked, in milliseconds on the server's clock (0 when none). Left out by an older server. */
  newestRequestAt?: number;
  /** Owners only: whether it's shown on Discover. */
  listed?: boolean;
}

export const listSpaces = () => api<{ spaces: SpaceSummary[] }>("/spaces");
export const createSpace = (name: string, purpose: string) =>
  api<SpaceSummary>("/spaces", { method: "POST", body: { name, purpose } });
export const createInvite = (spaceId: string) =>
  api<{ token: string; url: string }>(`/spaces/${spaceId}/invites`, { method: "POST" });
/** Opening an invite link asks to join; "member" means you're already in. */
export const acceptInvite = (token: string) =>
  api<{ spaceId: string; spaceName: string; status: "requested" | "member" }>(`/invites/${token}/accept`, {
    method: "POST",
  });
export interface JoinRequest {
  userId: string;
  name: string;
  /** What they wrote when offering support from Discover. */
  note: string | null;
  /** One of their spaces they'd like you to support in return. */
  mutual: { spaceId: string; name: string; purpose: string } | null;
  createdAt: string;
}
export const listRequests = (spaceId: string) =>
  api<{ requests: JoinRequest[] }>(`/spaces/${spaceId}/requests`);
export const answerRequest = (
  spaceId: string,
  userId: string,
  answer: "approve" | "decline",
  supportBack = false,
) =>
  api<{ ok: true; supportBackJoined?: false }>(`/spaces/${spaceId}/requests/${userId}/${answer}`, {
    method: "POST",
    body: { supportBack },
  });
export const resetInvites = (spaceId: string) =>
  api<{ ok: true }>(`/spaces/${spaceId}/invites/reset`, { method: "POST" });
/** Move an item (a goal with its steps) to another of your spaces. Reuse `moveId` when retrying. */
export const moveItem = (fromSpaceId: string, itemId: string, toSpaceId: string, moveId: string) =>
  api<{ ok: true }>(`/spaces/${fromSpaceId}/items/${itemId}/move`, {
    method: "POST",
    body: { moveId, toSpaceId },
  });
/** Leave a space (your own ID), or as its owner remove someone. */
export const removeMember = (spaceId: string, userId: string) =>
  api<{ ok: true }>(`/spaces/${spaceId}/members/${userId}/remove`, { method: "POST" });
export const listBlocks = () => api<{ blocks: { userId: string; name: string }[] }>("/me/blocks");
export const blockPerson = (userId: string) =>
  api<{ ok: true }>("/me/blocks", { method: "POST", body: { userId } });
export const unblockPerson = (userId: string) =>
  api<{ ok: true }>(`/me/blocks/${userId}/remove`, { method: "POST" });
export type ReportReason = "spam" | "harassment" | "inappropriate" | "other";
export const sendReport = (report: {
  spaceId: string;
  userId: string;
  messageId?: string;
  reason: ReportReason;
  note?: string;
}) => api<{ ok: true }>("/reports", { method: "POST", body: report });

export interface Listing {
  spaceId: string;
  name: string;
  purpose: string;
  /** The owner's pick for the space; null means the automatic symbol. */
  symbol?: SpaceSymbol | null;
  ownerName: string;
  goals: { title: string; kind: string }[];
  people: number;
  updatedAt: string;
  /** You've offered support and the owner hasn't answered yet. */
  asked: boolean;
}
export const listDiscover = (q = "") =>
  api<{ listings: Listing[] }>(`/discover${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ""}`);
export const offerSupport = (spaceId: string, note: string, mutualSpaceId?: string) =>
  api<{ status: "requested" | "member" }>(`/discover/${spaceId}/offer`, {
    method: "POST",
    body: { note, ...(mutualSpaceId ? { mutualSpaceId } : {}) },
  });
export const setListing = (spaceId: string, on: boolean) =>
  api<{ ok: true }>(`/spaces/${spaceId}/listing`, { method: "POST", body: { on } });
export type ComplimentTag = "honest" | "keeps_me_going" | "friendly" | "great_advice" | "checks_in";
export interface PersonProfile {
  userId: string;
  name: string;
  building: string;
  stats: { supporting: number; supportedBy: number; goalsFinished: number };
  badges: string[];
  compliments: { tag: ComplimentTag; count: number }[];
  /** The compliments you gave this person. */
  mine: ComplimentTag[];
}
export const getProfile = (userId: string) => api<PersonProfile>(`/people/${userId}`);
export const setCompliment = (userId: string, tag: ComplimentTag, on: boolean) =>
  api<{ ok: true }>(`/people/${userId}/compliments`, { method: "POST", body: { tag, on } });

/** Your own Buildpair ID, which you hand to someone so they can invite you. */
export const getBuildpairId = () => api<{ buildpairId: string }>("/me/buildpair-id");
/** Invite someone you share a space with (`userId`), or whoever holds an exact Buildpair ID. */
export const invitePerson = (spaceId: string, who: { userId: string } | { buildpairId: string }) =>
  api<{ status: "invited" | "member" }>(`/spaces/${spaceId}/invitations`, { method: "POST", body: who });
export interface SentInvitation {
  id: string;
  /** Someone picked by name. One sent to an ID carries only the ID that was typed. */
  person: { userId: string; name: string } | null;
  buildpairId: string | null;
  sentAt: number;
}
export const listSentInvitations = (spaceId: string) =>
  api<{ invitations: SentInvitation[] }>(`/spaces/${spaceId}/invitations`);
export const takeBackInvitation = (spaceId: string, invitationId: string) =>
  api<{ ok: true }>(`/spaces/${spaceId}/invitations/${invitationId}/remove`, { method: "POST" });
export interface Invitation {
  spaceId: string;
  name: string;
  purpose: string;
  symbol: SpaceSymbol | null;
  from: string;
  /** Whom to block. Left out by an older server. */
  fromUserId?: string;
  /** The owner invited you, so joining lets you in. Left out by an older server. */
  fromOwner?: boolean;
  sentAt: number;
}
export const listInvitations = () => api<{ invitations: Invitation[] }>("/me/invitations");
export const acceptInvitation = (spaceId: string) =>
  api<{ spaceId: string; spaceName: string; status: "member" | "requested" }>(
    `/me/invitations/${spaceId}/accept`,
    { method: "POST" },
  );
export const declineInvitation = (spaceId: string) =>
  api<{ ok: true }>(`/me/invitations/${spaceId}/decline`, { method: "POST" });

/** What you hear about, and when it is quiet (`from` and `until` are HH:MM). For all your browsers. */
export interface NoticeSettings {
  reminders: boolean;
  messages: boolean;
  /** Requests to join your spaces, and invitations. */
  requests: boolean;
  highFives: boolean;
  quiet: boolean;
  from: string;
  until: string;
}
export interface NoticeState {
  settings: NoticeSettings;
  /** The spaces you muted. Nobody in them is told. */
  muted: string[];
}
export const getNotices = (as: string) => api<NoticeState>("/me/notifications", { as });
export const setNotices = (as: string, set: Partial<NoticeSettings>, zone?: string) =>
  api<NoticeState>("/me/notifications", { method: "POST", as, body: { set, zone } });
export const muteSpace = (as: string, spaceId: string, muted: boolean, zone?: string) =>
  api<NoticeState>("/me/notifications/mute", { method: "POST", as, body: { spaceId, muted, zone } });
