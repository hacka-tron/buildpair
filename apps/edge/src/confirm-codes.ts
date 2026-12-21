import { createAuth, NOT_INVITED } from "./auth";
import { sendEmail } from "./email";
import { type Env, isEmailAllowed, testLogin } from "./env";
import {
  address,
  CONFIRM,
  type Ctx,
  checkOrigin,
  claimRequest,
  clearCookie,
  failed,
  INVALID_EMAIL,
  inBackground,
  newCode,
  openRequest,
  type ResetDeps,
  removeRequests,
  reply,
  tryRequest,
  unusableCode,
} from "./reset-codes";

/**
 * Confirmation codes: the code that proves an address when an account is made. It uses the same mechanism as
 * password reset codes (reset-codes.ts), so a request belongs to the device that made it (a random secret in an
 * httpOnly cookie, `better-auth.confirm_…`), the code is stored hashed under the account and that secret, and a
 * wrong try counts only against the sender's own request (5 tries and 10 minutes).
 *
 * A device gets a request in three ways, all through `openConfirm`: making an account (`afterSignUp`), asking for a
 * new code (`requestConfirm`), and signing in to an account that isn't confirmed yet, after which the app asks for
 * a new code like any other device. Better Auth keeps no confirmation code of its own: its routes for asking,
 * checking and using one are switched off in auth.ts, and what Better Auth would send when an account is made is
 * left to `afterSignUp`.
 *
 * Confirming (`confirmWithCode`) does what it always did, in the same order: the code is checked without being
 * used up, the password of the person who proved the inbox is saved over any earlier one (ending sessions made with
 * it), and only then is the code used up, the address confirmed and the person signed in. If saving the password
 * fails the account stays unconfirmed and the code is still good.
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
const NOT_FINISHED = {
  code: "CONFIRM_NOT_FINISHED",
  message: "We couldn't finish confirming your email. Ask for a new code and try again.",
};
const WRONG_CODE = { code: "INVALID_OTP", message: "Invalid OTP" };
const NO_LONGER_GOOD = {
  code: "INVALID_OTP",
  message: "That code isn't right. Check the email, or ask for a new code.",
};

/**
 * Opens this device's request for the address. Returns the code to send, or nothing when none should go out.
 * `fresh` is false when the address already had an account before this call made its request (a second sign-up):
 * nothing is sent then, and the request holds a code nobody was told.
 */
async function openConfirm(
  c: Ctx,
  deps: ResetDeps,
  email: string,
  found: { user: { id: string; emailVerified: boolean } } | null,
  fresh: boolean,
): Promise<string | null> {
  // Only an account still waiting to be confirmed is mailed a code. Every other address gets the same cookie and
  // the same stored row, and no code from it can ever succeed.
  const waiting = !!found && !found.user.emailVerified;
  const code = waiting && !fresh ? unusableCode() : newCode(c.env);
  await openRequest(c, deps, CONFIRM, email, found?.user.id, code);
  return waiting && fresh ? code : null;
}

/** Asking for a new code. Same answer whether or not the address has an account or is confirmed. */
export async function requestConfirm(c: Ctx, deps: ResetDeps, body: Record<string, unknown> | null) {
  const refused = await checkOrigin(c);
  if (refused) return refused;
  try {
    const email = address(body);
    if (!email) return reply(c, 400, INVALID_EMAIL);
    // Depends on the address only, never on whether it has an account.
    if (!isEmailAllowed(c.env, email)) return reply(c, 403, NOT_INVITED);
    const found = await (await createAuth(c.env).$context).internalAdapter.findUserByEmail(email);
    const code = await openConfirm(c, deps, email, found, true);
    if (code && found) await inBackground(c, mailCode(c.env, found.user.email, code));
    return c.json({ success: true });
  } catch {
    return failed(c, "A confirmation code request failed", FAILED_ASKING);
  }
}

/**
 * After an account was made (or the address was taken): this device gets its request. The code is mailed only when
 * this call made the account. When the address already had one nothing is sent, and the request holds a code nobody
 * was told. `existed` says what the account looked like before the call.
 */
export async function afterSignUp(c: Ctx, deps: ResetDeps, email: string, existed: boolean) {
  try {
    const found = await (await createAuth(c.env).$context).internalAdapter.findUserByEmail(email);
    const code = await openConfirm(c, deps, email, found, !existed);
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
      text: `Your Buildpair code is ${code}. Enter it to finish making your account. It expires in 10 minutes. The code works on the device that asked for it, so enter it there.\n\nIf you didn't sign up, you can ignore this email.`,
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
export async function confirmWithCode(c: Ctx, deps: ResetDeps, body: Record<string, unknown> | null) {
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
  try {
    // Sessions made with the old password end here, whatever state the account was in.
    await ctx.internalAdapter.deleteUserSessions(found.user.id);
    if (found.accounts.some((a) => a.providerId === "credential"))
      await ctx.internalAdapter.updatePassword(found.user.id, hash);
    else
      await ctx.internalAdapter.linkAccount({
        userId: found.user.id,
        providerId: "credential",
        accountId: found.user.id,
        password: hash,
      });
  } catch {
    // The database error would carry the saved password hash, so say only that it happened.
    console.error("Saving a password while confirming an email failed");
    return fail(c, PASSWORD_NOT_SAVED, 500);
  }

  // Now the code is used up, once, however many tries with it were sent at the same moment.
  try {
    if (!(await claimRequest(c.env, tried.identifier))) return fail(c, NO_LONGER_GOOD, 400);
  } catch {
    console.error("Using up a confirmation code failed");
    return fail(c, PASSWORD_NOT_SAVED, 500);
  }
  let signedIn: Response;
  try {
    signedIn = await auth.api.confirmEmailSession({ body: { userId: found.user.id }, asResponse: true });
    if (!signedIn.ok) throw new Error("not confirmed");
  } catch {
    console.error("Confirming an email failed after its code was used");
    return fail(c, NOT_FINISHED, 500);
  }
  // The account's other open requests are no use now. A failure here changes nothing for the person.
  await removeRequests(c.env, CONFIRM, found.user.id).catch(() =>
    console.error("Other confirmation requests could not be removed"),
  );
  await clearCookie(c, deps, CONFIRM, email);
  for (const cookie of signedIn.headers.getSetCookie()) c.header("set-cookie", cookie, { append: true });
  return c.json(await signedIn.json());
}
