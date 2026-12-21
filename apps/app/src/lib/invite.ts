import { router, useLocalSearchParams } from "expo-router";
import { useEffect } from "react";

/** What the server makes for an invite link (apps/edge/src/app.ts): a UUID without dashes. */
const SHAPE = /^[0-9a-f]{32}$/;

/**
 * Links the join screen has opened since the app started. The router keeps the address the app was opened with
 * and brings it back whenever the session ends, so without this the link would ask again for whoever signs in
 * next. In memory only.
 */
const opened = new Set<string>();
export const inviteOpened = (token: string) => void opened.add(token);

/**
 * Opening /join/<token> signed out lands on sign-in with the token still in the address, and signing in
 * carries on to Today with it. Today asks here where to go: the join screen for a token of the right shape
 * that it hasn't opened yet, else nothing. The path is built here, so it can only be that one route.
 */
export function inviteToFollow(token: unknown): string | null {
  return typeof token === "string" && SHAPE.test(token) && !opened.has(token) ? `/join/${token}` : null;
}

/** Takes a link that was opened already out of this screen's address, so a reload doesn't use it either. */
export function useDropOpenedInvite() {
  const { token } = useLocalSearchParams<{ token?: string }>();
  useEffect(() => {
    if (token && opened.has(token)) router.setParams({ token: undefined });
  }, [token]);
}
