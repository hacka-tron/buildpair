import { newId } from "@buildpair/domain";
import { generateRandomString } from "better-auth/crypto";
import type { Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { createAuth, NOT_INVITED, TEST_OTP } from "./auth";
import { sendEmail } from "./email";
import { type Env, isEmailAllowed, testLogin } from "./env";

/**
 * Codes that belong to the device that asked for them. One mechanism with two purposes: resetting a password
 * (here) and confirming an address (confirm-codes.ts). Each purpose has its own cookie, row names and hash labels
 * (`RESET`, `CONFIRM`), so a code or cookie of one never works for the other.
 *
 * Asking gives that device a random secret in an httpOnly cookie. The code is stored, hashed, under the account
 * and the hash of that secret, so a request stands by itself: wrong tries count against the request of the device
 * that sent them, a try from a device with no open request touches nobody's, and a new request from elsewhere
 * leaves the others alone. Rows live in Better Auth's `verification` table, with the identifier
 * `<prefix><account id>:<hash of secret>` and a value of `<hash of code>:<tries used>`.
 *
 * - 5 tries and 10 minutes per request. A try is counted by one UPDATE before the code is compared, and a right
 *   code is claimed by one DELETE, so tries sent at the same moment can't pass and a code works once.
 * - Asking is limited per account or address (`resetRefusal` and `confirmRefusal` in app.ts), so strangers can't fill an inbox with them.
 *   Over the limit no new request opens and the open ones stay. A try is only ever compared with its own request,
 *   so one person's requests never push out another's.
 * - An address with no account gets the same cookie, the same answers and the same stored rows, held under a
 *   stand-in name made from the address. Nothing is mailed and no code from it can ever succeed.
 * - Old rows are removed when anyone asks for a code, so no timer is needed.
 * - A failure before the password is saved is answered with a plain 500, and any failure logs one fixed line. Database errors carry the query's values
 *   (the address, ids, hashes), so they are never logged or passed on.
 * - The origin check Better Auth does on its own routes is done here too (`checkOrigin`).
 */
export const CODE_TRIES = 5;
const CODE_SECONDS = 600;

export interface Purpose {
  /** What every row's name starts with. */
  prefix: string;
  /** What the cookie's name starts with (then 12 characters of a keyed hash of the address). */
  cookie: string;
  /** True: the requests are held under a keyed hash of the address, so nothing about them changes when an account is made or confirmed. False: under the account's id. */
  byAddress: boolean;
  /** Names the keyed hashes, so a secret or code of one purpose hashes to something else under another. */
  label: string;
  notRequested: { code: string; message: string };
}
export const RESET: Purpose = {
  prefix: "reset-code-",
  cookie: "better-auth.reset_",
  label: "reset",
  byAddress: false,
  notRequested: {
    code: "RESET_NOT_REQUESTED",
    message: "Ask for a code on this device first. A code works only on the device that asked for it.",
  },
};

export const CONFIRM: Purpose = {
  prefix: "confirm-code-",
  cookie: "better-auth.confirm_",
  label: "confirm",
  byAddress: true,
  notRequested: {
    code: "CONFIRM_NOT_REQUESTED",
    message: "Ask for a new code on this device first. A code works only on the device that asked for it.",
  },
};

export type Ctx = Context<{ Bindings: Env; Variables: { userId: string; userName: string } }>;

export interface CodeDeps {
  keyed(env: Env, label: string, value: string): Promise<string>;
  /** Counts one request for a reset code. The answer to give when there were too many, throws when it can't count. */
  resetRefusal(c: Ctx, email: string): Promise<Response | null>;
  /** The same for a confirmation code. */
  confirmRefusal(c: Ctx, email: string): Promise<Response | null>;
  /** The settings of the device cookie, so the phone app keeps ours the same way. */
  cookie(env: Env): { path: string; httpOnly: true; sameSite: "Lax"; secure: boolean; domain?: string };
}

export const reply = (c: Ctx, status: 400 | 403, e: { code: string; message: string }) =>
  c.json({ ...e, error: e.message }, status);

export const range = (prefix: string) =>
  [prefix, `${prefix.slice(0, -1)}${String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1)}`] as const;

const cookieName = async (deps: CodeDeps, p: Purpose, env: Env, email: string) =>
  `${p.cookie}${(await deps.keyed(env, "email", email)).slice(0, 12)}`;

export const SECRET = /^[0-9a-f]{64}$/;
const hex = (n: number) =>
  [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");

function same(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/**
 * What a request's rows are held under. Reset: the account's id, or for an address with no account a stand-in made
 * from the address. Confirm: always the name made from the address.
 */
export async function holderOf(
  deps: CodeDeps,
  env: Env,
  p: Purpose,
  email: string,
  userId: string | undefined,
) {
  return (!p.byAddress && userId) || `x${await deps.keyed(env, "ghost", email)}`;
}

export function address(body: Record<string, unknown> | null): string | null {
  if (typeof body?.email !== "string") return null;
  const email = body.email.trim().toLowerCase();
  return z.email().safeParse(email).success ? email : null;
}

/** What Better Auth does on its own routes: when cookies are sent, the origin (or, from the phone app, `expo-origin`) must be trusted. */
export async function checkOrigin(c: Ctx): Promise<Response | null> {
  const h = c.req.raw.headers;
  if (!h.has("cookie")) return null;
  const origin = h.get("origin") || h.get("expo-origin") || h.get("referer") || "";
  const ctx = await createAuth(c.env).$context;
  if (!origin || origin === "null" || !ctx.isTrustedOrigin(origin))
    return reply(c, 403, {
      code: origin && origin !== "null" ? "INVALID_ORIGIN" : "MISSING_OR_NULL_ORIGIN",
      message: origin && origin !== "null" ? "Invalid origin" : "Missing or null Origin",
    });
  return null;
}

const FAILED_ASKING = {
  code: "RESET_FAILED",
  message: "That didn't work just now. Wait a moment, then try again.",
};
const FAILED_SAVING = {
  code: "RESET_NOT_SAVED",
  message: "We couldn't save your password. Ask for a new code and try again.",
};
/** One fixed line, never the error: a database error carries the query's values (address, ids, hashes). */
export const failed = (c: Ctx, what: string, e: { code: string; message: string }) => {
  console.error(what);
  return c.json({ ...e, error: e.message }, 500);
};

export const INVALID_EMAIL = { code: "INVALID_EMAIL", message: "Invalid email" };

/** Asking for a code. Same answer whether or not the address has an account. */
export async function requestReset(c: Ctx, deps: CodeDeps, body: Record<string, unknown> | null) {
  const refused = await checkOrigin(c);
  if (refused) return refused;
  try {
    return await ask(c, deps, body);
  } catch {
    return failed(c, "A password reset request failed", FAILED_ASKING);
  }
}

/**
 * Opens this device's request: removes old rows (anyone's) and this device's earlier request, stores the code
 * hashed, and gives the device its secret. Returns nothing the caller must keep: the code is the caller's.
 */
export async function openRequest(
  c: Ctx,
  deps: CodeDeps,
  p: Purpose,
  email: string,
  userId: string | undefined,
  code: string,
): Promise<void> {
  const env = c.env;
  const holder = await holderOf(deps, env, p, email, userId);
  const name = await cookieName(deps, p, env, email);
  const now = Date.now();

  // Old requests go now, whoever's they were, and so does this device's earlier request (it is replaced).
  await env.DB.prepare("DELETE FROM verification WHERE identifier >= ? AND identifier < ? AND expires_at < ?")
    .bind(...range(p.prefix), now)
    .run();
  const earlier = getCookie(c, name);
  if (earlier && SECRET.test(earlier)) {
    const old = await deps.keyed(env, `${p.label}-secret`, earlier);
    await env.DB.prepare("DELETE FROM verification WHERE identifier = ?")
      .bind(`${p.prefix}${holder}:${old}`)
      .run();
  }

  const secret = hex(32);
  const secretHash = await deps.keyed(env, `${p.label}-secret`, secret);
  const stored = `${await deps.keyed(env, `${p.label}-code`, `${secretHash}.${code}`)}:0`;
  await env.DB.prepare(
    "INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  )
    .bind(newId(), `${p.prefix}${holder}:${secretHash}`, stored, now + CODE_SECONDS * 1000, now, now)
    .run();

  setCookie(c, name, secret, { ...deps.cookie(env), maxAge: CODE_SECONDS });
}

/** The code a request holds: six digits (a fixed one only in automated tests). */
export const newCode = (env: Env) =>
  env.EMAIL_PROVIDER === "test" ? TEST_OTP : generateRandomString(6, "0-9");

/** A code nobody is told, for a request that must exist but can never succeed. */
export const unusableCode = () => hex(16);

/** Sends mail in the background where the platform allows. */
export async function inBackground(c: Ctx, work: Promise<unknown>) {
  try {
    c.executionCtx.waitUntil(work);
  } catch {
    await work;
  }
}

/** A try that counted: which request it was, and whether the code was right. */
export interface Tried {
  identifier: string;
  name: string;
  right: boolean;
}

/**
 * Counts one try against this device's own request, then compares the code. One statement counts the try and says
 * whether the request still has one to give, so tries sent at the same moment can't both pass the fifth. The code
 * is compared only after it is counted. Returns the answer to give when there is no try to count.
 */
export async function tryRequest(
  c: Ctx,
  deps: CodeDeps,
  p: Purpose,
  email: string,
  otp: string,
  userId: string | undefined,
): Promise<Tried | Response> {
  const env = c.env;
  const name = await cookieName(deps, p, env, email);
  const secret = getCookie(c, name);
  if (!secret || !SECRET.test(secret)) return reply(c, 400, p.notRequested);
  const holder = await holderOf(deps, env, p, email, userId);
  const secretHash = await deps.keyed(env, `${p.label}-secret`, secret);
  const identifier = `${p.prefix}${holder}:${secretHash}`;
  const counted = await env.DB.prepare(
    `UPDATE verification SET
       value = substr(value, 1, instr(value, ':')) || (CAST(substr(value, instr(value, ':') + 1) AS INTEGER) + 1),
       updated_at = ?1
     WHERE identifier = ?2 AND expires_at > ?1
       AND CAST(substr(value, instr(value, ':') + 1) AS INTEGER) < ${CODE_TRIES}
     RETURNING value`,
  )
    .bind(Date.now(), identifier)
    .first<{ value: string }>();
  if (!counted) {
    const row = await env.DB.prepare("SELECT expires_at AS expires FROM verification WHERE identifier = ?")
      .bind(identifier)
      .first<{ expires: number }>();
    if (!row) return reply(c, 400, p.notRequested);
    if (row.expires <= Date.now())
      return reply(c, 400, { code: "OTP_EXPIRED", message: "That code has expired. Ask for a new one." });
    return reply(c, 403, { code: "TOO_MANY_ATTEMPTS", message: "Too many wrong codes. Ask for a new one." });
  }
  const hash = counted.value.slice(0, counted.value.lastIndexOf(":"));
  const right = same(hash, await deps.keyed(env, `${p.label}-code`, `${secretHash}.${otp}`));
  return { identifier, name, right };
}

/** Uses a request up. True for exactly one caller, however many tried at the same moment. */
export async function claimRequest(env: Env, identifier: string): Promise<boolean> {
  return !!(await env.DB.prepare("DELETE FROM verification WHERE identifier = ? RETURNING id")
    .bind(identifier)
    .first());
}

/** Removes every open request of one purpose for an account. */
export async function removeRequests(env: Env, p: Purpose, userId: string) {
  await env.DB.prepare("DELETE FROM verification WHERE identifier >= ? AND identifier < ?")
    .bind(...range(`${p.prefix}${userId}:`))
    .run();
}

export const clearCookie = (c: Ctx, deps: CodeDeps, p: Purpose, email: string) =>
  cookieName(deps, p, c.env, email).then((name) => deleteCookie(c, name, deps.cookie(c.env)));

async function ask(c: Ctx, deps: CodeDeps, body: Record<string, unknown> | null) {
  const env = c.env;
  const email = address(body);
  if (!email) return reply(c, 400, INVALID_EMAIL);
  // Depends on the address only, never on whether it has an account.
  if (!isEmailAllowed(env, email)) return reply(c, 403, NOT_INVITED);
  // Before the account is looked up, so an address without one is limited and answered the same.
  const tooMany = await deps.resetRefusal(c, email);
  if (tooMany) return tooMany;
  const found = await (await createAuth(env).$context).internalAdapter.findUserByEmail(email);
  const code = newCode(env);
  await openRequest(c, deps, RESET, email, found?.user.id, code);
  if (found) await inBackground(c, mailCode(env, found.user.email, code));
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
export async function resetWithCode(c: Ctx, deps: CodeDeps, body: Record<string, unknown> | null) {
  const refused = await checkOrigin(c);
  if (refused) return refused;
  // Once the code is claimed it is used up, so a failure after that has other words.
  const state = { claimed: false };
  try {
    return await use(c, deps, body, state);
  } catch {
    return state.claimed
      ? failed(c, "A password reset could not be saved", FAILED_SAVING)
      : failed(c, "A password reset try failed", FAILED_ASKING);
  }
}

async function use(
  c: Ctx,
  deps: CodeDeps,
  body: Record<string, unknown> | null,
  state: { claimed: boolean },
) {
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

  const found = await ctx.internalAdapter.findUserByEmail(email);
  const tried = await tryRequest(c, deps, RESET, email, otp, found?.user.id);
  if (tried instanceof Response) return tried;
  const { identifier, name, right } = tried;
  // An address with no account holds a request that no code can use.
  if (!right || !found) return reply(c, 400, { code: "INVALID_OTP", message: "Invalid OTP" });

  const passwordHash = await ctx.password.hash(password);
  if (!(await claimRequest(env, identifier))) return reply(c, 400, RESET.notRequested);
  state.claimed = true;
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
  // A sign-in with the old password that landed before the new one was saved made a session. End those too. The
  // password is saved by now, which is what was asked for, so if this fails the answer is still success.
  let ended = false;
  for (let i = 0; i < 2 && !ended; i++)
    ended = await ctx.internalAdapter.deleteUserSessions(id).then(
      () => true,
      () => false,
    );
  if (!ended) console.error("Other sessions could not be ended after a password reset");
  // The account's other open requests go with it.
  await removeRequests(env, RESET, id).catch(() =>
    console.error("Other password reset requests could not be removed"),
  );
  deleteCookie(c, name, deps.cookie(env));
  return c.json({ success: true });
}
