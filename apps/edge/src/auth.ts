import { expo } from "@better-auth/expo";
import { betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { parseUserOutput } from "better-auth/db";
import { emailOTP } from "better-auth/plugins";
import { drizzle } from "drizzle-orm/d1";
import { z } from "zod";
import { eraseAccount, eraseCodes } from "./account";
import * as schema from "./db/schema";
import { sendEmail } from "./email";
import { type Env, isEmailAllowed, testLogin } from "./env";
import { LEFT_OUT, safeError } from "./safe-error";

export const TEST_OTP = "424242";

export const MIN_PASSWORD = 8;
export const MAX_PASSWORD = 128;

export const USE_PASSWORD = {
  code: "USE_PASSWORD",
  message: "Sign in with your email and password. Forgot it? Reset it from the sign-in screen.",
};

export const NOT_INVITED = {
  code: "NOT_INVITED",
  message:
    "This is a test version of Buildpair, open to invited people only. Ask the person who invited you to add your email.",
};

/**
 * Signs in a person whose address has just been confirmed. Has no path, so no request can reach it: confirm-codes.ts calls it
 * once the code has been used up and the address confirmed. It confirms nothing itself, and makes the session the way Better Auth's own verify-email did.
 */
const confirmSession = {
  id: "confirm-session",
  endpoints: {
    confirmEmailSession: createAuthEndpoint(
      { method: "POST", body: z.object({ userId: z.string() }) },
      async (ctx) => {
        const user = await ctx.context.internalAdapter.findUserById(ctx.body.userId);
        if (!user?.emailVerified) throw new APIError("FORBIDDEN");
        const session = await ctx.context.internalAdapter.createSession(user.id);
        await setSessionCookie(ctx, { session, user });
        return ctx.json({
          status: true,
          token: session.token,
          user: parseUserOutput(ctx.context.options, user),
        });
      },
    ),
  },
};

/** What Better Auth says in its log on the routes used here, as far as the words are always the same. */
const AUTH_TEXTS = new Set([
  "",
  "INTERNAL_SERVER_ERROR",
  "User not found",
  "Password not found",
  "Invalid password",
  "Password is too short",
  "Password is too long",
  "Failed to create user",
  "Failed to create session",
  "Failed to read session from database",
  "Failed to delete session from database",
  "Failed to run background task:",
  "Failed to send the sign-up verification email",
  "Error parsing JSON",
]);
/** The part of a line that is always the same, when a value or advice follows. */
const AUTH_STARTS =
  /^Invalid (?:origin|callbackURL|redirectURL|errorCallbackURL|newUserCallbackURL)(?=: )|^\[better-auth\] Warning: your BETTER_AUTH_SECRET (?:should be at least 32 characters long|appears low-entropy)/;

/**
 * Better Auth's own log. Its lines can carry an address, an email or a failed query's values, so only known words are
 * kept, and an error only as safeError tells it. For other words, the stack says which line of Better Auth it was.
 */
function authLog(level: "debug" | "info" | "warn" | "error", ...said: unknown[]) {
  const [message] = said;
  const words =
    typeof message !== "string"
      ? undefined
      : AUTH_TEXTS.has(message)
        ? message
        : AUTH_STARTS.exec(message)?.[0];
  const thrown = said
    .map((v) => (v && typeof v === "object" && "error" in v ? v.error : v))
    .find((v) => v instanceof Error);
  const line = `[Better Auth] ${words ?? ""}`.trim();
  const print = level === "error" ? console.error : level === "warn" ? console.warn : console.log;
  if (thrown || words === undefined) print(line, safeError(thrown ?? new Error(LEFT_OUT)));
  else print(line);
}

/** An auth route that failed answers as Better Auth does, with its status and nothing else. */
function answerSafely<
  A extends { handler: (request: Request) => Promise<Response>; $context: Promise<unknown> },
>(auth: A): A {
  const { handler } = auth;
  auth.handler = async (request) => {
    // Set up wrongly: not a failed route, so app.ts answers.
    await auth.$context;
    try {
      return await handler(request);
    } catch (e) {
      console.error("[Better Auth] A route failed", safeError(e));
      return new Response(null, { status: 500, statusText: "Internal Server Error" });
    }
  };
  return auth;
}

export function createAuth(env: Env) {
  const origins = env.APP_ORIGINS.split(",").map((o) => o.trim());
  const google =
    env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET
      ? { google: { clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET } }
      : undefined;
  const sharedCookieDomain = new URL(env.BETTER_AUTH_URL).hostname.endsWith("buildpair.app");

  const auth = betterAuth({
    logger: { log: authLog },
    // Hands a route's error to answerSafely. Otherwise Better Auth prints it as it is, past the log above.
    onAPIError: { throw: true },
    baseURL: env.BETTER_AUTH_URL,
    secret: env.BETTER_AUTH_SECRET,
    database: drizzleAdapter(drizzle(env.DB, { schema }), { provider: "sqlite", schema }),
    // Better Auth serves this to anyone signed in, whatever its metadata says, and it answers wrong passwords
    // without limit. Nothing of ours uses it.
    disabledPaths: [
      "/verify-password",
      // Resetting a password by code is handled in reset-codes.ts: a code belongs to the device that asked for it.
      "/email-otp/request-password-reset",
      "/email-otp/reset-password",
      "/email-otp/check-verification-otp",
      "/forget-password/email-otp",
      // Confirming an address by code is handled in confirm-codes.ts, and a code belongs to the device that asked.
      "/email-otp/send-verification-otp",
      "/email-otp/verify-email",
      "/send-verification-email",
    ],
    trustedOrigins: [...origins, "buildpair://"],
    socialProviders: google,
    // Profile fields people set themselves. app.ts checks their length and shape before Better Auth sees them.
    user: {
      additionalFields: {
        building: { type: "string", required: false, input: true },
        timeZone: { type: "string", required: false, input: true },
      },
      // Deleting your account takes your password (app.ts insists on it) and removes everything you made.
      deleteUser: {
        enabled: true,
        async beforeDelete(user) {
          await eraseAccount(env, user.id);
        },
        // A code asked for during the last part of the delete would otherwise outlive the account.
        // The account is already gone here, so a failure must not report the deletion as failed.
        async afterDelete(user) {
          await eraseCodes(env, user.id, user.email).catch(() =>
            console.error("late email codes not deleted"),
          );
        },
      },
    },
    // Passwords, so signing in sends no email. Email goes out only to confirm a new account and to reset a password.
    emailAndPassword: {
      enabled: true,
      requireEmailVerification: true,
      minPasswordLength: MIN_PASSWORD,
      maxPasswordLength: MAX_PASSWORD,
      revokeSessionsOnPasswordReset: true,
    },
    emailVerification: { autoSignInAfterVerification: true, sendOnSignIn: false },
    // On staging and previews only listed emails can make an account or sign in, by any method.
    databaseHooks: {
      user: {
        create: {
          async before(user) {
            if (!isEmailAllowed(env, user.email)) throw new APIError("FORBIDDEN", NOT_INVITED);
          },
        },
      },
      session: {
        create: {
          async before(session, ctx) {
            if (!env.ALLOWED_EMAILS?.trim()) return;
            const user = await ctx?.context.internalAdapter.findUserById(session.userId);
            if (!user || !isEmailAllowed(env, user.email)) throw new APIError("FORBIDDEN", NOT_INVITED);
          },
        },
      },
    },
    advanced: sharedCookieDomain ? { crossSubDomainCookies: { enabled: true, domain: "buildpair.app" } } : {},
    plugins: [
      expo(),
      confirmSession,
      emailOTP({
        otpLength: 6,
        expiresIn: 600,
        allowedAttempts: 5,
        storeOTP: "hashed",
        // Codes confirm the email at sign-up and reset passwords. They never sign in or make accounts.
        disableSignUp: true,
        // A fixed code only in automated tests; assertConfig forbids this provider in production.
        ...(env.EMAIL_PROVIDER === "test" ? { generateOTP: () => TEST_OTP } : {}),
        async sendVerificationOTP({ email, otp, type }, ctx) {
          if (type === "sign-in") throw new APIError("BAD_REQUEST", USE_PASSWORD);
          if (type === "forget-password") throw new APIError("BAD_REQUEST", USE_PASSWORD);
          // Confirmation codes are asked for in confirm-codes.ts, never here.
          if (type === "email-verification") throw new APIError("BAD_REQUEST", USE_PASSWORD);
          // Codes of the kinds still sent by Better Auth (not confirmation or reset codes, which are ours) go through
          // here, so strangers can't use staging to send email.
          if (!isEmailAllowed(env, email)) throw new APIError("FORBIDDEN", NOT_INVITED);
          // The shared test account has no inbox.
          if (email === testLogin(env)?.email) return;
          await sendEmail(env, {
            to: email,
            subject: `${otp} is your Buildpair code`,
            text: `Your Buildpair code is ${otp}. Enter it to finish making your account. It expires in 10 minutes.\n\nIf you didn't sign up, you can ignore this email.`,
          });
        },
      }),
    ],
  });
  return answerSafely(auth);
}

export type Auth = ReturnType<typeof createAuth>;
