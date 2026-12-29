import { newId } from "@buildpair/domain";
import { symbolFromText } from "@buildpair/protocol";
import { and, desc, eq, gt, inArray, or } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { deletingNow } from "./account";
import { buildpairIds, invitations, memberships, spaces, user } from "./db/schema";
import type { Env } from "./env";
import type { SpaceRoom } from "./space-room";

/**
 * Inviting one person into a space: someone you share a space with, or whoever holds an exact Buildpair ID.
 * The one rule behind most of this file: what the inviter is told, at once and later, must not say whether an
 * ID exists, whether its owner blocked them, declined, or is deleting their account. So their list is made only
 * from what they typed, and everything on the other side just stops the invitation reaching anyone.
 */

type App = { Bindings: Env; Variables: { userId: string; userName: string } };

/** Where work goes that is done after the answer. */
export type After = Pick<ExecutionContext, "waitUntil">;

/** What app.ts already does for links and join requests, handed in so the two can't drift (or import in a circle). */
export interface Joining {
  room(env: Env, spaceId: string): DurableObjectStub<SpaceRoom>;
  inSpace(env: Env, spaceId: string, userId: string): Promise<boolean>;
  isArchived(env: Env, spaceId: string): Promise<boolean>;
  joinAsSupporter(
    env: Env,
    spaceId: string,
    userId: string,
    name: string,
    options: { ownerId?: string },
  ): Promise<boolean>;
  askToJoin(
    env: Env,
    ctx: After,
    spaceId: string,
    userId: string,
    name: string,
  ): Promise<"member" | "requested">;
  dropIfMember(env: Env, spaceId: string, userId: string): Promise<unknown>;
  closed: { error: string; code: string };
}

export const INVITATIONS_PER_DAY = 20;
const DAY_MS = 86_400_000;
const weekAgo = () => new Date(Date.now() - 7 * DAY_MS);

// No 0, O, 1, I or L, which are easy to mix up when read out or copied by hand. 12 of these 31 is 59 bits.
const ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
const CODE_LENGTH = 12;
const CODE = new RegExp(`^[${ALPHABET}]{${CODE_LENGTH}}$`);

function newCode(): string {
  let code = "";
  // Bytes past the last whole run of the alphabet are thrown away, so every letter is equally likely.
  const limit = 256 - (256 % ALPHABET.length);
  while (code.length < CODE_LENGTH)
    for (const byte of crypto.getRandomValues(new Uint8Array(CODE_LENGTH)))
      if (byte < limit && code.length < CODE_LENGTH) code += ALPHABET[byte % ALPHABET.length];
  return code;
}

const shownCode = (code: string) => `BP-${code.match(/.{4}/g)!.join("-")}`;

/** A typed ID in the form it's stored, or null. Any case, with or without "BP", dashes (phones like long ones) and spaces. */
function readCode(typed: string): string | null {
  let code = typed.toUpperCase().replace(/[\s\p{Pd}]/gu, "");
  if (code.length === CODE_LENGTH + 2 && code.startsWith("BP")) code = code.slice(2);
  return CODE.test(code) ? code : null;
}

/** A failed query's error carries its values, and errors get logged, so one that holds an ID is replaced. */
async function hidden<T>(query: () => PromiseLike<T>): Promise<T> {
  try {
    return await query();
  } catch {
    throw new Error("A Buildpair ID query failed");
  }
}

/** This person's ID, made on the first read. Two first reads at once keep whichever was written first. */
async function ownCode(env: Env, userId: string): Promise<string> {
  const db = drizzle(env.DB);
  for (let i = 0; i < 3; i++) {
    const row = await db
      .select({ code: buildpairIds.code })
      .from(buildpairIds)
      .where(eq(buildpairIds.userId, userId))
      .get();
    if (row) return row.code;
    await hidden(() => db.insert(buildpairIds).values({ userId, code: newCode() }).onConflictDoNothing());
  }
  throw new Error("Couldn't make a Buildpair ID");
}

/** Picks out invitations a block stands in the way of, were they to reach `userId`: between the two, either way, or by the space's owner. */
export const blockedFor = (userId: string) => `EXISTS (SELECT 1 FROM blocks
  WHERE (blocker_id = invitations.inviter_id AND blocked_id = ${userId})
    OR (blocker_id = ${userId} AND blocked_id = invitations.inviter_id)
    OR (blocker_id = (SELECT owner_id FROM spaces WHERE id = invitations.space_id) AND blocked_id = ${userId}))`;

/** Whether a block stands in the way: between the two, either way, or by the space's owner. */
async function blockedFrom(env: Env, spaceId: string, inviterId: string, userId: string) {
  return Boolean(
    await env.DB.prepare(
      `SELECT 1 FROM blocks WHERE (blocker_id = ?1 AND blocked_id = ?2) OR (blocker_id = ?2 AND blocked_id = ?1)
         OR (blocker_id = (SELECT owner_id FROM spaces WHERE id = ?3) AND blocked_id = ?2)`,
    )
      .bind(inviterId, userId, spaceId)
      .first(),
  );
}

/** A block ends what it stands in the way of. Called when one is made. */
export async function endBlocked(env: Env, blockerId: string, blockedId: string) {
  await env.DB.prepare(
    `UPDATE invitations SET user_id = NULL WHERE (inviter_id = ?1 AND user_id = ?2) OR (inviter_id = ?2 AND user_id = ?1)
       OR (user_id = ?2 AND space_id IN (SELECT id FROM spaces WHERE owner_id = ?1))`,
  )
    .bind(blockerId, blockedId)
    .run();
}

/**
 * Someone left a space or was removed from it: what they sent ends, and so does anything waiting for them. One
 * sent to their ID stays on the inviter's list, since dropping it would say whose ID it is.
 */
export async function endForLeaver(env: Env, spaceId: string, userId: string) {
  const db = drizzle(env.DB);
  const here = eq(invitations.spaceId, spaceId);
  await db.batch([
    db
      .delete(invitations)
      .where(
        and(
          here,
          or(
            eq(invitations.inviterId, userId),
            and(eq(invitations.target, userId), eq(invitations.byId, false)),
          ),
        ),
      ),
    db
      .update(invitations)
      .set({ userId: null })
      .where(and(here, eq(invitations.userId, userId))),
  ]);
}

/**
 * Tells a person's open apps to look again. The notice join requests use, so older apps know it too. `invited` is
 * the space's name when they were just invited to it, and then their browsers may be told as well.
 */
async function tell(env: Env, userId: string, spaceId: string, invited?: string) {
  try {
    await env.USER_HUB.get(env.USER_HUB.idFromName(userId)).requestsChanged(
      spaceId,
      invited === undefined ? undefined : { name: invited, what: "invitation" },
    );
  } catch {
    // A missed notice only means it shows at the next reload.
  }
}

const Invite = z.union([
  z.strictObject({ userId: z.string().min(1).max(64) }),
  z.strictObject({ buildpairId: z.string().max(40) }),
]);

const GONE = { error: "This invitation has ended. Ask for a new one.", code: "invitation_gone" };

export function addInvitationRoutes(app: Hono<App>, joining: Joining) {
  const { inSpace, isArchived } = joining;

  app.get("/me/buildpair-id", async (c) =>
    c.json({ buildpairId: shownCode(await ownCode(c.env, c.get("userId"))) }),
  );

  /** Whether both are really in some space now. Blocks are left out, so that being blocked reads no differently. */
  async function shares(env: Env, a: string, b: string) {
    const db = drizzle(env.DB);
    const theirs = db.select({ id: memberships.spaceId }).from(memberships).where(eq(memberships.userId, b));
    const both = await db
      .select({ id: memberships.spaceId })
      .from(memberships)
      .where(and(eq(memberships.userId, a), inArray(memberships.spaceId, theirs)))
      .all();
    for (const { id } of both) if ((await inSpace(env, id, a)) && (await inSpace(env, id, b))) return true;
    return false;
  }

  /** Any member may invite, as any member may make a link. */
  app.post("/spaces/:id/invitations", async (c) => {
    const spaceId = c.req.param("id");
    const me = c.get("userId");
    const env = c.env;
    if (!(await inSpace(env, spaceId, me)))
      return c.json({ error: "Space not found.", code: "not_found" }, 404);
    if (await isArchived(env, spaceId)) return c.json(joining.closed, 409);
    const body = Invite.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "Pick someone to invite.", code: "invalid" }, 400);
    const byId = "buildpairId" in body.data;
    const target = "buildpairId" in body.data ? readCode(body.data.buildpairId) : body.data.userId;
    if (!target)
      return c.json(
        {
          error: "That isn't a Buildpair ID. It looks like BP-XXXX-XXXX-XXXX. Check it and try again.",
          code: "invalid",
        },
        400,
      );
    if (byId && target === (await ownCode(env, me)))
      return c.json({ error: "That's your own ID. Ask them for theirs.", code: "invalid" }, 400);

    // Every try counts, whatever comes of it, so the limit says nothing either. The limit is the insert's own
    // condition, so tries sent together can't pass it.
    const now = Date.now();
    await env.DB.prepare("DELETE FROM invitation_tries WHERE created_at <= ?")
      .bind(now - DAY_MS)
      .run();
    const counted = await env.DB.prepare(
      `INSERT INTO invitation_tries (user_id, created_at)
       SELECT ?, ? WHERE (SELECT count(*) FROM invitation_tries WHERE user_id = ? AND created_at > ?) < ?`,
    )
      .bind(me, now, me, now - DAY_MS, INVITATIONS_PER_DAY)
      .run();
    if (!counted.meta.changes)
      return c.json(
        { error: "You've sent a lot of invitations today. Try again tomorrow.", code: "too_many_requests" },
        429,
      );

    const db = drizzle(env.DB);
    let person: string | null = target;
    if (byId) {
      const row = await hidden(() =>
        db
          .select({ userId: buildpairIds.userId })
          .from(buildpairIds)
          .where(eq(buildpairIds.code, target))
          .get(),
      );
      person = row?.userId ?? null;
    } else {
      if (!(await shares(env, me, target)))
        return c.json(
          {
            error: "You don't share a space with that person. Ask them for their Buildpair ID.",
            code: "not_found",
          },
          404,
        );
      // The member list shows this anyway. Never said for an ID, which would tell whose it is.
      if (await inSpace(env, spaceId, target)) return c.json({ status: "member" });
    }
    // The same looks whether or not the ID is anyone's, so the time taken doesn't say much.
    const blocked = await blockedFrom(env, spaceId, me, person ?? "");
    const member = await inSpace(env, spaceId, person ?? "");
    const reaches = blocked || member ? null : person;
    const space = await db
      .select({ ownerId: spaces.ownerId, name: spaces.name })
      .from(spaces)
      .where(eq(spaces.id, spaceId))
      .get();
    // The owner inviting someone they once removed is them letting that person back. A removal after this stands.
    if (space?.ownerId === me) await joining.room(env, spaceId).allowBack(reaches ?? "");

    // Expired ones go, so the same person can be invited again.
    await env.DB.prepare("DELETE FROM invitations WHERE created_at <= ?").bind(weekAgo().getTime()).run();
    // One already open is left as it is. The account is read in the insert, so one deleted just now is nobody.
    const made = await env.DB.prepare(
      `INSERT OR IGNORE INTO invitations (id, space_id, inviter_id, target, by_id, user_id, created_at)
       VALUES (?, ?, ?, ?, ?, (SELECT id FROM user WHERE id = ?), ?)`,
    )
      .bind(newId(), spaceId, me, target, byId ? 1 : 0, reaches, now)
      .run();
    // An archive or a block may have landed since the looks above, after its own sweep.
    if (await isArchived(env, spaceId)) {
      await db.delete(invitations).where(eq(invitations.spaceId, spaceId));
      return c.json(joining.closed, 409);
    }
    // Run whoever it reaches, nobody included, so a real ID costs the same statements as an unknown one.
    const stopped = await env.DB.prepare(
      `UPDATE invitations SET user_id = NULL
       WHERE space_id = ? AND inviter_id = ? AND target = ? AND ${blockedFor("invitations.user_id")}`,
    )
      .bind(spaceId, me, target)
      .run();
    // Not waited for, so neither this nor what their notification settings make of it adds time that would set a
    // real person apart.
    if (reaches && made.meta.changes && !stopped.meta.changes)
      c.executionCtx.waitUntil(tell(env, reaches, spaceId, space?.name));
    return c.json({ status: "invited" });
  });

  /** What you sent for this space and is still open, as far as you're told. */
  app.get("/spaces/:id/invitations", async (c) => {
    const spaceId = c.req.param("id");
    const me = c.get("userId");
    if (!(await inSpace(c.env, spaceId, me)))
      return c.json({ error: "Space not found.", code: "not_found" }, 404);
    if (await isArchived(c.env, spaceId)) return c.json({ invitations: [] });
    const db = drizzle(c.env.DB);
    const rows = await db
      .select({
        id: invitations.id,
        target: invitations.target,
        byId: invitations.byId,
        name: user.name,
        joined: memberships.userId,
        createdAt: invitations.createdAt,
      })
      .from(invitations)
      // Only for someone picked by name. A row sent to an ID matches no account and no member.
      .leftJoin(user, and(eq(user.id, invitations.target), eq(invitations.byId, false)))
      .leftJoin(
        memberships,
        and(
          eq(memberships.spaceId, invitations.spaceId),
          eq(memberships.userId, invitations.target),
          eq(invitations.byId, false),
        ),
      )
      .where(
        and(
          eq(invitations.spaceId, spaceId),
          eq(invitations.inviterId, me),
          gt(invitations.createdAt, weekAgo()),
        ),
      )
      .orderBy(invitations.createdAt)
      .all();
    return c.json({
      invitations: rows
        // Someone picked by name who has since joined, or whose account is gone, is no longer waiting.
        .filter((r) => r.byId || (r.name !== null && !r.joined))
        .map((r) => ({
          id: r.id,
          person: r.byId ? null : { userId: r.target, name: r.name!.trim() || "Someone" },
          buildpairId: r.byId ? shownCode(r.target) : null,
          sentAt: r.createdAt.getTime(),
        })),
    });
  });

  /** Take one back. The same answer whether or not there was one. */
  app.post("/spaces/:id/invitations/:invitationId/remove", async (c) => {
    const [gone] = await drizzle(c.env.DB)
      .delete(invitations)
      .where(
        and(
          eq(invitations.id, c.req.param("invitationId")),
          eq(invitations.spaceId, c.req.param("id")),
          eq(invitations.inviterId, c.get("userId")),
        ),
      )
      .returning();
    if (gone?.userId) c.executionCtx.waitUntil(tell(c.env, gone.userId, gone.spaceId));
    return c.json({ ok: true });
  });

  /**
   * Your open invitations for one space or all, newest first, with only what you may see of each space. Several
   * members may have invited you: the owner's comes first, since accepting it lets you in.
   */
  async function waitingFor(env: Env, me: string, spaceId?: string) {
    const rows = await drizzle(env.DB)
      .select({
        invitation: invitations,
        ownerId: spaces.ownerId,
        name: spaces.name,
        purpose: spaces.purpose,
        symbol: spaces.symbol,
        from: user.name,
      })
      .from(invitations)
      .innerJoin(spaces, eq(spaces.id, invitations.spaceId))
      .innerJoin(user, eq(user.id, invitations.inviterId))
      .where(
        and(
          eq(invitations.userId, me),
          gt(invitations.createdAt, weekAgo()),
          spaceId ? eq(invitations.spaceId, spaceId) : undefined,
        ),
      )
      .orderBy(desc(invitations.createdAt))
      .all();
    rows.sort(
      (a, b) => Number(b.invitation.inviterId === b.ownerId) - Number(a.invitation.inviterId === a.ownerId),
    );
    const open = new Map<string, (typeof rows)[number]>();
    for (const row of rows) {
      const { spaceId: id, inviterId } = row.invitation;
      // The sweeps that end an invitation can fail or be crossed, so each reason is looked at again here.
      if (open.has(id) || (await blockedFrom(env, id, inviterId, me))) continue;
      if (!(await inSpace(env, id, inviterId)) || (await isArchived(env, id))) continue;
      open.set(id, row);
    }
    return [...open.values()].sort(
      (a, b) => b.invitation.createdAt.getTime() - a.invitation.createdAt.getTime(),
    );
  }

  app.get("/me/invitations", async (c) => {
    const me = c.get("userId");
    const list = [];
    for (const row of await waitingFor(c.env, me)) {
      const { spaceId, createdAt } = row.invitation;
      // Already in (let in by a link, say): nothing to answer.
      if (await inSpace(c.env, spaceId, me)) continue;
      list.push({
        spaceId,
        name: row.name,
        purpose: row.purpose,
        symbol: symbolFromText(row.symbol),
        from: row.from.trim() || "Someone",
        // So the person invited can block them. Only the inviter's own ID, never anything about their spaces.
        fromUserId: row.invitation.inviterId,
        // Theirs joins you at once. Anyone else's only asks the owner, which is said before you answer.
        fromOwner: row.invitation.inviterId === row.ownerId,
        sentAt: createdAt.getTime(),
      });
    }
    return c.json({ invitations: list });
  });

  const mine = (c: Context<App>, spaceId: string) =>
    and(eq(invitations.userId, c.get("userId")), eq(invitations.spaceId, spaceId));

  /**
   * Takes your invitations for a space away from you in one statement, and says which they were. The rows stay,
   * reaching nobody, so an inviter's list doesn't change by it.
   */
  const claim = (c: Context<App>, spaceId: string) =>
    drizzle(c.env.DB).update(invitations).set({ userId: null }).where(mine(c, spaceId)).returning();

  /**
   * Once you're in (or have asked to be), the ones picked by name are finished. One sent to your ID stays on
   * the inviter's list for its week, like one sent to an ID nobody has.
   */
  async function spend(env: Env, rows: (typeof invitations.$inferSelect)[]) {
    const named = rows.filter((row) => !row.byId).map((row) => row.id);
    if (named.length) await drizzle(env.DB).delete(invitations).where(inArray(invitations.id, named));
  }

  app.post("/me/invitations/:spaceId/accept", async (c) => {
    const env = c.env;
    const me = c.get("userId");
    const spaceId = c.req.param("spaceId");
    const db = drizzle(env.DB);
    const space = () => db.select({ name: spaces.name }).from(spaces).where(eq(spaces.id, spaceId)).get();
    const answer = async (status: "member" | "requested") =>
      c.json({ spaceId, spaceName: (await space())?.name ?? "", status });
    const unavailable = () =>
      c.json({ error: "Couldn't reach the space just now. Try joining again.", code: "unavailable" }, 503);
    // Only a space you have a list row or an invitation for is asked about.
    const tied = await env.DB.prepare(
      `SELECT 1 FROM memberships WHERE space_id = ?1 AND user_id = ?2
       UNION ALL SELECT 1 FROM invitations WHERE space_id = ?1 AND user_id = ?2`,
    )
      .bind(spaceId, me)
      .first();
    if (!tied) return c.json(GONE, 410);
    // The room itself, not the list: a failed join can leave a list row, which must not pass for being in.
    const inRoom = await joining
      .room(env, spaceId)
      .isMember(me)
      .then(
        (is) => is,
        () => null,
      );
    if (inRoom === null) return unavailable();
    // Accepted already, on this device or another.
    if (inRoom) {
      await spend(env, await claim(c, spaceId));
      return answer("member");
    }
    const [open] = await waitingFor(env, me, spaceId);
    if (!open) return c.json(GONE, 410);
    const deleting = {
      error:
        "You're deleting your account, so you can't join now. If you keep your account, try again in 15 minutes.",
      code: "account_deleting",
    };
    if (await deletingNow(env, me)) return c.json(deleting, 409);
    // Of an accept, another accept, a decline and a take back at once, only the one that gets them acts.
    const claimed = await claim(c, spaceId);
    // Gives back only what is still there and reaching nobody: one taken back, swept by an archive or ended by
    // the inviter leaving has no row any more, and a block made meanwhile is looked for in the same statement.
    const putBack = async () => {
      for (const { id } of claimed)
        await env.DB.prepare(
          `UPDATE invitations SET user_id = ?1 WHERE id = ?2 AND user_id IS NULL AND NOT ${blockedFor("?1")}`,
        )
          .bind(me, id)
          .run()
          // Your account went meanwhile.
          .catch(() => undefined);
    };
    if (!claimed.some((row) => row.id === open.invitation.id)) {
      await putBack();
      return c.json(
        { error: "This invitation was just answered or changed. Look again in a moment.", code: "conflict" },
        409,
      );
    }
    try {
      // The owner's invitation is their approval. Anyone else's works like their link: the owner still decides.
      if (open.invitation.inviterId !== open.ownerId) {
        const status = await joining.askToJoin(env, c.executionCtx, spaceId, me, c.get("userName"));
        await spend(env, claimed);
        c.executionCtx.waitUntil(tell(env, me, spaceId));
        return answer(status);
      }
      if (!(await joining.joinAsSupporter(env, spaceId, me, c.get("userName"), { ownerId: open.ownerId }))) {
        // Removed, archived or deleted just now, or your own account is going.
        if (!(await deletingNow(env, me))) return c.json(GONE, 410);
        await putBack();
        return c.json(deleting, 409);
      }
    } catch {
      // Every step is safe to repeat, so the invitation goes back for another try.
      await putBack();
      // Takes away the list row a half-done join left, which would read as joined on the inviter's list.
      await inSpace(env, spaceId, me).catch(() => undefined);
      return unavailable();
    }
    await spend(env, claimed);
    await joining.dropIfMember(env, spaceId, me);
    c.executionCtx.waitUntil(tell(env, me, spaceId));
    return answer("member");
  });

  /** The inviter is never told: theirs stays on their list until it ends by itself. */
  app.post("/me/invitations/:spaceId/decline", async (c) => {
    const spaceId = c.req.param("spaceId");
    const gone = await drizzle(c.env.DB)
      .update(invitations)
      .set({ userId: null })
      .where(mine(c, spaceId))
      .returning();
    if (gone.length) c.executionCtx.waitUntil(tell(c.env, c.get("userId"), spaceId));
    return c.json({ ok: true });
  });
}
