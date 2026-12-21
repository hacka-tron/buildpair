import { newId } from "@buildpair/domain";
import { generateRandomString } from "better-auth/crypto";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { createAuth, NOT_INVITED, TEST_OTP } from "./auth";
import { sendEmail } from "./email";
import { type Env, isEmailAllowed, testLogin } from "./env";

/**
 * Password reset codes. A code belongs to the device that asked for it.
 *
 * Asking gives that device a random secret in an httpOnly cookie. The code is stored, hashed, under the account
 * and the hash of that secret, so a request stands by itself: wrong tries count against the request of the device
 * that sent them, a try from a device with no open request touches nobody's, and a new request from elsewhere
 * leaves the others alone. Rows live in Better Auth's `verification` table, with identifiers
 * `reset-code-<account id>:<pool>:<hash of secret>` (pool `t` for a device that has signed in to the account, `u`
 * for any other), and a value of `<hash of code>:<tries used>`.
 *
 * - 5 tries and 10 minutes per request. A try is counted by one UPDATE before the code is compared, and a right
 *   code is claimed by one DELETE, so tries sent at the same moment can't pass and a code works once.
 * - At most 5 open requests per account in each pool, the oldest goes. Strangers fill only the `u` pool, so a
 *   device that has signed in before always gets a request, and one stranger can't push another's out of `t`.
 * - An address with no account gets the same cookie, the same answers and the same stored rows, held under a
 *   stand-in name made from the address. Nothing is mailed and no code from it can ever succeed.
 * - Old rows are removed when anyone asks for a code, so no timer is needed.
 */
export const RESET_TRIES = 5;
export const RESET_OPEN = 5;
const RESET_SECONDS = 600;
const PREFIX = "reset-code-";

export const RESET_NOT_REQUESTED = {
  code: "RESET_NOT_REQUESTED",
  message: "Ask for a code on this device first. A code works only on the device that asked for it.",
};

type Ctx = Context<{ Bindings: Env; Variables: { userId: string; userName: string } }>;

export interface ResetDeps {
  keyed(env: Env, label: string, value: string): Promise<string>;
  /** Whether this device has signed in to this account before (its signed device cookie). */
  trusted(c: Ctx, email: string): Promise<boolean>;
  /** The settings of the device cookie, so the phone app keeps ours the same way. */
  cookie(env: Env): { path: string; httpOnly: true; sameSite: "Lax"; secure: boolean; domain?: string };
}

const reply = (c: Ctx, status: 400 | 403, e: { code: string; message: string }) =>
  c.json({ ...e, error: e.message }, status);

const range = (prefix: string) =>
  [prefix, `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`] as const;

const cookieName = async (deps: ResetDeps, env: Env, email: string) =>
  `better-auth.reset_${(await deps.keyed(env, "email", email)).slice(0, 12)}`;

const SECRET = /^[0-9a-f]{64}$/;
const hex = (n: number) =>
  [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

function same(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** What an account's rows are held under: its id, or for an address with no account a stand-in made from the address. */
async function holderOf(deps: ResetDeps, env: Env, email: string, userId: string | undefined) {
  return userId ?? `x${await deps.keyed(env, "ghost", email)}`;
}

function address(body: Record<string, unknown> | null): string | null {
  if (typeof body?.email !== "string") return null;
  const email = body.email.trim().toLowerCase();
  return z.email().safeParse(email).success ? email : null;
}

const INVALID_EMAIL = { code: "INVALID_EMAIL", message: "Invalid email" };

/** Asking for a code. Same answer whether or not the address has an account. */
export async function requestReset(c: Ctx, deps: ResetDeps, body: Record<string, unknown> | null) {
  const env = c.env;
  const email = address(body);
  if (!email) return reply(c, 400, INVALID_EMAIL);
  // Depends on the address only, never on whether it has an account.
  if (!isEmailAllowed(env, email)) return reply(c, 403, NOT_INVITED);
  const found = await (await createAuth(env).$context).internalAdapter.findUserByEmail(email);
  const holder = await holderOf(deps, env, email, found?.user.id);
  const name = await cookieName(deps, env, email);
  const now = Date.now();

  // Old requests go now, whoever's they were, and so does this device's earlier request (it is replaced).
  await env.DB.prepare("DELETE FROM verification WHERE identifier >= ? AND identifier < ? AND expires_at < ?")
    .bind(...range(PREFIX), now)
    .run();
  const earlier = getCookie(c, name);
  if (earlier && SECRET.test(earlier)) {
    const old = await deps.keyed(env, "reset-secret", earlier);
    await env.DB.prepare("DELETE FROM verification WHERE identifier IN (?, ?)")
      .bind(`${PREFIX}${holder}:t:${old}`, `${PREFIX}${holder}:u:${old}`)
      .run();
  }

  const secret = hex(32);
  const secretHash = await deps.keyed(env, "reset-secret", secret);
  const code = env.EMAIL_PROVIDER === "test" ? TEST_OTP : generateRandomString(6, "0-9");
  const pool = (await deps.trusted(c, email)) ? "t" : "u";
  const mine = `${PREFIX}${holder}:${pool}:${secretHash}`;
  const stored = `${await deps.keyed(env, "reset-code", `${secretHash}.${code}`)}:0`;
  await env.DB.prepare(
    "INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(newId(), mine, stored, now + RESET_SECONDS * 1000, now, now)
    .run();
  // Only a few stay open in each pool. The oldest goes, so nobody can fill the pool and keep a newer request out.
  const [from, to] = range(`${PREFIX}${holder}:${pool}:`);
  await env.DB.prepare(
    `DELETE FROM verification WHERE identifier >= ?1 AND identifier < ?2 AND rowid NOT IN (
       SELECT rowid FROM verification WHERE identifier >= ?1 AND identifier < ?2
       ORDER BY created_at DESC, rowid DESC LIMIT ${RESET_OPEN})`,
  )
    .bind(from, to)
    .run();

  setCookie(c, name, secret, { ...deps.cookie(env), maxAge: RESET_SECONDS });
  if (found) {
    const mail = mailCode(env, found.user.email, code);
    try {
      c.executionCtx.waitUntil(mail);
    } catch {
      await mail;
    }
  }
  return c.json({ success: true });
}

/** Sends the code, as the plugin always did: only to listed addresses, never to the shared test account. */
async function mailCode(env: Env, to: string, code: string) {
  if (to === testLogin(env)?.email) return;
  try {
    await sendEmail(env, {
      to,
      subject: `${code} is your Buildpair code`,
      text: `Use ${code} to set a new Buildpair password. It expires in 10 minutes. The code works on the device that asked for it, so enter it there.\n\nIf you didn't ask for it, you can ignore this email. Your password hasn't changed.`,
    });
  } catch {
    // Not named: the error may carry the address. The person can ask again.
    console.error("A reset code could not be sent");
  }
}

/** Using a code to set a new password. */
export async function resetWithCode(c: Ctx, deps: ResetDeps, body: Record<string, unknown> | null) {
  const env = c.env;
  const email = address(body);
  if (!email) return reply(c, 400, INVALID_EMAIL);
  const otp = body?.otp;
  const password = body?.password;
  if (typeof otp !== "string" || typeof password !== "string")
    return reply(c, 400, { code: "VALIDATION_ERROR", message: "Enter the code and a new password." });
  const ctx = await createAuth(env).$context;
  const { minPasswordLength, maxPasswordLength } = ctx.password.config;
  if (password.length < minPasswordLength)
    return reply(c, 400, {
      code: "PASSWORD_TOO_SHORT",
      message: `Use at least ${minPasswordLength} characters for your password.`,
    });
  if (password.length > maxPasswordLength)
    return reply(c, 400, {
      code: "PASSWORD_TOO_LONG",
      message: `Use at most ${maxPasswordLength} characters for your password.`,
    });

  const name = await cookieName(deps, env, email);
  const secret = getCookie(c, name);
  if (!secret || !SECRET.test(secret)) return reply(c, 400, RESET_NOT_REQUESTED);
  const found = await ctx.internalAdapter.findUserByEmail(email);
  const holder = await holderOf(deps, env, email, found?.user.id);
  const secretHash = await deps.keyed(env, "reset-secret", secret);
  const ids = [`${PREFIX}${holder}:t:${secretHash}`, `${PREFIX}${holder}:u:${secretHash}`];

  // One statement counts the try and says whether this request still has one to give, so tries sent at the same
  // moment can't both pass the fifth. The code is compared only after it is counted.
  const counted = await env.DB.prepare(
    `UPDATE verification SET
       value = substr(value, 1, instr(value, ':')) || (CAST(substr(value, instr(value, ':') + 1) AS INTEGER) + 1),
       updated_at = ?1
     WHERE identifier IN (?2, ?3) AND expires_at > ?1
       AND CAST(substr(value, instr(value, ':') + 1) AS INTEGER) < ${RESET_TRIES}
     RETURNING identifier, value`,
  )
    .bind(Date.now(), ids[0], ids[1])
    .first<{ identifier: string; value: string }>();
  if (!counted) {
    const row = await env.DB.prepare(
      "SELECT expires_at AS expires FROM verification WHERE identifier IN (?, ?)",
    )
      .bind(ids[0], ids[1])
      .first<{ expires: number }>();
    if (!row) return reply(c, 400, RESET_NOT_REQUESTED);
    if (row.expires <= Date.now())
      return reply(c, 400, { code: "OTP_EXPIRED", message: "That code has expired. Ask for a new one." });
    return reply(c, 403, { code: "TOO_MANY_ATTEMPTS", message: "Too many wrong codes. Ask for a new one." });
  }
  const hash = counted.value.slice(0, counted.value.lastIndexOf(":"));
  const right = same(hash, await deps.keyed(env, "reset-code", `${secretHash}.${otp}`));
  // An address with no account holds a request that no code can use.
  if (!right || !found) return reply(c, 400, { code: "INVALID_OTP", message: "Invalid OTP" });

  const passwordHash = await ctx.password.hash(password);
  const claimed = await env.DB.prepare("DELETE FROM verification WHERE identifier = ? RETURNING id")
    .bind(counted.identifier)
    .first();
  if (!claimed) return reply(c, 400, RESET_NOT_REQUESTED);
  const id = found.user.id;
  // As Better Auth does it: sessions end first, so a failure keeps the old password rather than a new one with
  // old sessions still live.
  await ctx.internalAdapter.deleteUserSessions(id);
  if (await ctx.internalAdapter.findCredentialAccount(id))
    await ctx.internalAdapter.updatePassword(id, passwordHash);
  else
    await ctx.internalAdapter.createAccount({
      userId: id,
      providerId: "credential",
      accountId: id,
      password: passwordHash,
    });
  if (!found.user.emailVerified) await ctx.internalAdapter.updateUser(id, { emailVerified: true });
  // The account's other open requests go with it.
  await env.DB.prepare("DELETE FROM verification WHERE identifier >= ? AND identifier < ?")
    .bind(...range(`${PREFIX}${id}:`))
    .run();
  deleteCookie(c, name, deps.cookie(env));
  return c.json({ success: true });
}
