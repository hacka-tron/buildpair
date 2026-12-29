import { newId } from "@buildpair/domain";
import { createAuth, NOT_INVITED } from "./auth";
import { sendEmail } from "./email";
import { type Env, isEmailAllowed, testLogin } from "./env";
import {
  address,
  CONFIRM,
  type CodeDeps,
  type Ctx,
  checkOrigin,
  clearCookie,
  failed,
  INVALID_EMAIL,
  inBackground,
  newCode,
  openRequest,
  reply,
  tryRequest,
  unusableCode,
} from "./reset-codes";

/**
 * Confirmation codes: the code that proves an address when an account is made. It uses the same mechanism as
 * password reset codes (reset-codes.ts), so a request belongs to the device that made it (a random secret in an
 * httpOnly cookie, `better-auth.confirm_…`), the code is stored hashed under the address and that secret, and a
 * wrong try counts only against the sender's own request (5 tries and 10 minutes).
 *
 * A device gets a request in three ways, all through `openConfirm`: making an account (`afterSignUp`), asking for a
 * new code (`requestConfirm`), and signing in to an account that isn't confirmed yet, after which the app asks for
 * a new code like any other device. Better Auth keeps no confirmation code of its own: its routes for asking,
 * checking and using one are switched off in auth.ts, and what Better Auth would send when an account is made is
 * left to `afterSignUp`.
 *
 * Requests are held under a keyed hash of the address, never the account's id, so an answer never changes because an
 * account was made or confirmed in the meantime. Deleting the account removes them.
 *
 * Confirming (`confirmWithCode`) checks the code without using it up, then does everything that decides in one
 * batch: end sessions made with an earlier password, save the password of the person who proved the inbox, confirm
 * the address, and use the request up. Each write holds only while the account is still unconfirmed and this
 * request still exists, so of any number of confirms sent at the same moment one wins and the rest change nothing.
 * If any write fails the batch is undone: the account stays unconfirmed, the old password stays and the code is
 * still good. Only then is the person signed in.
 */

const FAILED_ASKING = {
  code: "CONFIRM_FAILED",
  message: "That didn't work just now. Wait a moment, then try again.",
};
const OTP_CHECK_FAILED = {
  code: "OTP_CHECK_FAILED",
  message: "We couldn't check your code. Try again in a moment, or ask for a new code.",
};
const PASSWORD_NOT_SAVED = {
  code: "PASSWORD_NOT_SAVED",
  message: "We couldn't save your password, and your code is still good. Try again in a moment.",
};
const NOT_SIGNED_IN = {
  code: "CONFIRMED_NOT_SIGNED_IN",
  message:
    "Your email is confirmed, but we couldn't sign you in just now. Sign in with your email and password. If that doesn't work, use Forgot your password.",
};
const WRONG_CODE = { code: "INVALID_OTP", message: "Invalid OTP" };
const NO_LONGER_GOOD = {
  code: "INVALID_OTP",
  message: "That code isn't right. Check the email, or ask for a new code.",
};

/**
 * Opens this device's request for the address. Returns the code to send, or nothing when none should go out. Only
 * an account still waiting to be confirmed is mailed a code. Every other address gets the same cookie and the same
 * stored row, holding a code nobody is told, so no code from it can ever succeed.
 */
async function openConfirm(
  c: Ctx,
  deps: CodeDeps,
  email: string,
  found: { user: { id: string; emailVerified: boolean } } | null,
): Promise<string | null> {
  const waiting = !!found && !found.user.emailVerified;
  const code = waiting ? newCode(c.env) : unusableCode();
  await openRequest(c, deps, CONFIRM, email, found?.user.id, code);
  return waiting ? code : null;
}

/** Asking for a new code. Same answer whether or not the address has an account or is confirmed. */
export async function requestConfirm(c: Ctx, deps: CodeDeps, body: Record<string, unknown> | null) {
  const refused = await checkOrigin(c);
  if (refused) return refused;
  try {
    const email = address(body);
    if (!email) return reply(c, 400, INVALID_EMAIL);
    // Depends on the address only, never on whether it has an account.
    if (!isEmailAllowed(c.env, email)) return reply(c, 403, NOT_INVITED);
    const tooMany = await deps.confirmRefusal(c, email);
    if (tooMany) return tooMany;
    const found = await (await createAuth(c.env).$context).internalAdapter.findUserByEmail(email);
    const code = await openConfirm(c, deps, email, found);
    if (code && found) await inBackground(c, mailCode(c.env, found.user.email, code));
    return c.json({ success: true });
  } catch {
    return failed(c, "A confirmation code request failed", FAILED_ASKING);
  }
}

/** Before an account is made: counts the code it will be mailed. The answer to give when it must not go ahead. */
export async function beforeSignUp(c: Ctx, deps: CodeDeps, email: string): Promise<Response | null> {
  try {
    return await deps.confirmRefusal(c, email);
  } catch {
    return failed(c, "A confirmation code request failed", FAILED_ASKING);
  }
}

/** After an account was made (or the address was taken): this device gets its request, and the code is mailed if one is due. */
export async function afterSignUp(c: Ctx, deps: CodeDeps, email: string) {
  try {
    const found = await (await createAuth(c.env).$context).internalAdapter.findUserByEmail(email);
    const code = await openConfirm(c, deps, email, found);
    if (code && found) await inBackground(c, mailCode(c.env, found.user.email, code));
    return null;
  } catch {
    return failed(c, "A confirmation code request failed", FAILED_ASKING);
  }
}

/** Sends the code: only to a listed address, never to the shared test account. */
async function mailCode(env: Env, to: string, code: string) {
  if (to === testLogin(env)?.email) return;
  try {
    await sendEmail(env, {
      to,
      subject: `${code} is your Buildpair code`,
      text: `Your Buildpair code is ${code}. Enter it to finish making your account. It expires in 10 minutes. The code works on the device that asked for it, so enter it there. If you asked more than once, use the newest code.\n\nIf you didn't sign up, you can ignore this email.`,
    });
  } catch {
    // Not named: the error may carry the address. The person can ask again.
    console.error("A confirmation code could not be sent");
  }
}

/** The answers here carry `message` as well as `code`, because the sign-in screen shows `message`. */
const fail = (c: Ctx, e: { code: string; message: string }, status: 400 | 500) =>
  c.json({ ...e, error: e.message }, status);

/** Confirming an address: the code, and the password of the person who has the inbox. */
export async function confirmWithCode(c: Ctx, deps: CodeDeps, body: Record<string, unknown> | null) {
  const refused = await checkOrigin(c);
  if (refused) return refused;
  const otp = body?.otp;
  const password = body?.password;
  if (typeof body?.email !== "string" || typeof otp !== "string" || typeof password !== "string" || !password)
    return fail(c, { code: "PASSWORD_REQUIRED", message: "Enter your password with the code." }, 400);
  const auth = createAuth(c.env);
  const ctx = await auth.$context;
  const { minPasswordLength, maxPasswordLength } = ctx.password.config;
  if (password.length < minPasswordLength)
    return fail(
      c,
      {
        code: "PASSWORD_TOO_SHORT",
        message: `Use at least ${minPasswordLength} characters for your password.`,
      },
      400,
    );
  if (password.length > maxPasswordLength)
    return fail(
      c,
      {
        code: "PASSWORD_TOO_LONG",
        message: `Use at most ${maxPasswordLength} characters for your password.`,
      },
      400,
    );
  const email = address(body);
  if (!email) return reply(c, 400, INVALID_EMAIL);
  if (!isEmailAllowed(c.env, email)) return reply(c, 403, NOT_INVITED);

  // Check the code without using it up. The database error would carry the email, so say only that it happened.
  let tried: Awaited<ReturnType<typeof tryRequest>>;
  let seen: Awaited<ReturnType<typeof ctx.internalAdapter.findUserByEmail>>;
  try {
    seen = await ctx.internalAdapter.findUserByEmail(email);
    tried = await tryRequest(c, deps, CONFIRM, email, otp, seen?.user.id);
  } catch {
    console.error("Checking a confirmation code failed");
    return fail(c, OTP_CHECK_FAILED, 500);
  }
  if (tried instanceof Response) return tried;
  // An address with no account, or one already confirmed, holds a request that no code can use.
  if (!tried.right || !seen || seen.user.emailVerified) return fail(c, WRONG_CODE, 400);

  // Hash before reading the account, so what we read is as fresh as the write that follows.
  const hash = await ctx.password.hash(password);
  let found: Awaited<ReturnType<typeof ctx.internalAdapter.findUserByEmail>>;
  try {
    found = await ctx.internalAdapter.findUserByEmail(email, { includeAccounts: true });
  } catch {
    console.error("Looking up an account while confirming an email failed");
    return fail(c, PASSWORD_NOT_SAVED, 500);
  }
  // Someone else with the same code confirmed it while we were hashing. That password is theirs now, and a
  // confirmed account is never changed from here. Answer as for a code that's no longer good.
  if (!found || found.user.emailVerified) return fail(c, NO_LONGER_GOOD, 400);
  let won: boolean;
  try {
    won = await decide(c.env, found.user.id, tried.identifier, hash);
  } catch {
    // The database error would carry the saved password hash, so say only that it happened. Nothing changed.
    console.error("Confirming an email failed");
    return fail(c, PASSWORD_NOT_SAVED, 500);
  }
  if (!won) return fail(c, NO_LONGER_GOOD, 400);

  let signedIn: Response;
  try {
    signedIn = await auth.api.confirmEmailSession({
      body: { userId: found.user.id },
      headers: c.req.raw.headers,
      asResponse: true,
    });
    if (!signedIn.ok) throw new Error("no session");
  } catch {
    console.error("Signing in after confirming an email failed");
    return fail(c, NOT_SIGNED_IN, 500);
  }
  await clearCookie(c, deps, CONFIRM, email);
  for (const cookie of signedIn.headers.getSetCookie()) c.header("set-cookie", cookie, { append: true });
  return c.json(await signedIn.json());
}

/**
 * The writes that decide, in one batch (one transaction). Each holds only while the account is unconfirmed and this
 * request still exists, so exactly one of any number of confirms wins. The answer is whether the address was
 * confirmed by this call.
 */
async function decide(env: Env, userId: string, identifier: string, passwordHash: string): Promise<boolean> {
  const now = Date.now();
  const open = `EXISTS (SELECT 1 FROM user WHERE id = ? AND email_verified = 0)
    AND EXISTS (SELECT 1 FROM verification WHERE identifier = ? AND expires_at > ?)`;
  const where = [userId, identifier, now];
  const [, , , confirmed] = await env.DB.batch([
    env.DB.prepare(`DELETE FROM session WHERE user_id = ? AND ${open}`).bind(userId, ...where),
    env.DB.prepare(
      `UPDATE account SET password = ?, updated_at = ? WHERE user_id = ? AND provider_id = 'credential' AND ${open}`,
    ).bind(passwordHash, now, userId, ...where),
    env.DB.prepare(
      `INSERT INTO account (id, account_id, provider_id, user_id, password, created_at, updated_at)
       SELECT ?, ?, 'credential', ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM account WHERE user_id = ? AND provider_id = 'credential') AND ${open}`,
    ).bind(newId(), userId, userId, passwordHash, now, now, userId, ...where),
    env.DB.prepare(
      `UPDATE user SET email_verified = 1, updated_at = ? WHERE id = ? AND email_verified = 0
       AND EXISTS (SELECT 1 FROM verification WHERE identifier = ? AND expires_at > ?) RETURNING id`,
    ).bind(now, userId, identifier, now),
    env.DB.prepare("DELETE FROM verification WHERE identifier = ?").bind(identifier),
  ]);
  return (confirmed?.results.length ?? 0) > 0;
}
