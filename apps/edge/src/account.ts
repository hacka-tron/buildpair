import { and, eq, gt, inArray, ne, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import {
  accountErasures,
  invitations,
  invites,
  joinRequests,
  memberships,
  pastMemberships,
  spaces,
  user,
  verification,
} from "./db/schema";
import type { Env } from "./env";
import { keyed } from "./keyed";

/** How long the mark "this account is being deleted" counts. A deletion that was cut off stops mattering after this. */
export const ERASURE_FRESH_MS = 15 * 60_000;

/** Tells the owner's devices that this space's waiting list changed (`asks`: because someone new asked to join). Best-effort: a missed notice only means the count is right at the next reload. */
export async function tellOwner(env: Env, spaceId: string, asks = false) {
  try {
    const owner = await drizzle(env.DB)
      .select({ id: spaces.ownerId, name: spaces.name })
      .from(spaces)
      .where(eq(spaces.id, spaceId))
      .get();
    // A new request also reaches the owner's browsers (never anyone else's: the owner is read from the space).
    if (owner)
      await env.USER_HUB.get(env.USER_HUB.idFromName(owner.id)).requestsChanged(
        spaceId,
        asks ? { name: owner.name } : undefined,
      );
  } catch {
    // Nothing to do: see above.
  }
}

/**
 * Whether this account is being deleted right now (a mark under 15 minutes old) or is gone. The one rule for
 * every reader of the mark. An older mark is a deletion that was cut off or failed, and counts for nothing.
 */
export async function accountGoing(env: Env, id: string) {
  // The mark first, then the account. The mark goes with the account row, so the other order can see the
  // account, lose it to a finished deletion, and then find no mark: "not going" for an account that is gone.
  // This order cannot miss: no mark means the row is read after, and a row deleted by then reads as gone.
  return (await deletionMarked(env, id)) || !(await accountExists(env, id));
}

/** The account is there but a deletion is under way: it can't be let in anywhere now. */
export async function deletingNow(env: Env, id: string) {
  return (await accountExists(env, id)) && (await deletionMarked(env, id));
}

export async function accountExists(env: Env, id: string) {
  return Boolean(await drizzle(env.DB).select({ id: user.id }).from(user).where(eq(user.id, id)).get());
}

async function deletionMarked(env: Env, id: string) {
  return Boolean(
    await drizzle(env.DB)
      .select({ id: accountErasures.userId })
      .from(accountErasures)
      .where(
        and(
          eq(accountErasures.userId, id),
          gt(accountErasures.startedAt, new Date(Date.now() - ERASURE_FRESH_MS)),
        ),
      )
      .get(),
  );
}

/**
 * Removes everything a person made, just before their account row is deleted (which also removes their
 * sessions, sign-in methods and memberships). Spaces they own are deleted for everyone in them. In other
 * people's spaces their items, messages and reactions are removed. Each step is safe to repeat, so if one
 * fails the account stays and deleting again finishes the job.
 */
export async function eraseAccount(env: Env, userId: string): Promise<void> {
  const db = drizzle(env.DB);
  const room = (id: string) => env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(id));
  const who = await db.select({ email: user.email }).from(user).where(eq(user.id, userId)).get();
  // First, so a join approved at this moment can tell and undo itself. Starting again refreshes it, and it
  // is removed with the account row. If this run fails or is cut off, the mark just goes stale (see above).
  await db
    .insert(accountErasures)
    .values({ userId, startedAt: new Date() })
    .onConflictDoUpdate({ target: accountErasures.userId, set: { startedAt: new Date() } });
  // Owners waiting on this person's request hear it's gone.
  const waitingOn = await db
    .select({ spaceId: joinRequests.spaceId })
    .from(joinRequests)
    .where(eq(joinRequests.userId, userId))
    .all();
  await db.delete(joinRequests).where(eq(joinRequests.userId, userId));
  for (const { spaceId } of waitingOn) await tellOwner(env, spaceId);
  const joined = await db
    .select({ spaceId: memberships.spaceId })
    .from(memberships)
    .where(and(eq(memberships.userId, userId), ne(memberships.role, "owner")))
    .all();
  // Spaces they left still hold their messages and items.
  const left = await db
    .select({ spaceId: pastMemberships.spaceId })
    .from(pastMemberships)
    .where(eq(pastMemberships.userId, userId))
    .all();
  const rooms = new Set([...joined, ...left].map((r) => r.spaceId));
  for (const spaceId of rooms) await room(spaceId).eraseMember(userId);

  const owned = await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.ownerId, userId)).all();
  for (const { id } of owned) {
    // Closing the room's connections makes other members' devices find out it's gone.
    await room(id).destroy();
    // Its memberships and invites go with it.
    await db.delete(spaces).where(eq(spaces.id, id));
  }
  if (who) await eraseCodes(env, userId, who.email);
  // Invite links they made for other people's spaces stop working too.
  await db.delete(invites).where(eq(invites.createdBy, userId));
  // Invitations they sent, and ones waiting for them. One sent to their ID stays on the inviter's list, reaching
  // nobody, as if the ID had never been anyone's.
  await db
    .delete(invitations)
    .where(
      or(eq(invitations.inviterId, userId), and(eq(invitations.target, userId), eq(invitations.byId, false))),
    );
  await db.update(invitations).set({ userId: null }).where(eq(invitations.userId, userId));
  // How far they'd read each space.
  await env.USER_HUB.get(env.USER_HUB.idFromName(userId)).erase();
}

/**
 * Deletes the email codes still waiting for an address. Whole identifiers only (Better Auth writes
 * "<kind>-otp-<address>"), compared in lower case, so another address is never matched by a pattern. Safe to
 * repeat. Also run after the account row is gone, to catch a code asked for during the last part of the delete.
 */
export async function eraseCodes(env: Env, userId: string, email: string) {
  const db = drizzle(env.DB);
  const address = email.trim().toLowerCase();
  // A code to change the address is keyed by the account's ID and the new address.
  const prefix = `change-email-otp-${userId}:`;
  try {
    await db.delete(verification).where(
      inArray(
        sql`lower(${verification.identifier})`,
        ["sign-in", "email-verification", "forget-password"].map((kind) => `${kind}-otp-${address}`),
      ),
    );
    await db
      .delete(verification)
      .where(sql`substr(${verification.identifier}, 1, ${prefix.length}) = ${prefix}`);
    // Password reset requests (reset-codes.ts) are held under the account's id, confirmation requests under a keyed
    // hash of the address.
    const ghost = await keyed(env, "ghost", address);
    for (const held of [`reset-code-${userId}:`, `confirm-code-x${ghost}:`])
      await db
        .delete(verification)
        .where(sql`substr(${verification.identifier}, 1, ${held.length}) = ${held}`);
  } catch {
    // The database error carries the query's values, so the address. Better Auth logs what is thrown here.
    throw new Error("Couldn't delete the waiting email codes");
  }
}
