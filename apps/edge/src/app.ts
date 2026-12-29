import { newId } from "@buildpair/domain";
import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, symbolFromText, Ulid } from "@buildpair/protocol";
import { APIError } from "better-auth/api";
import { and, count, desc, eq, gt, inArray, isNull, like, lt, notInArray, or, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { type Context, Hono, type Next } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { cors } from "hono/cors";
import { routePath } from "hono/route";
import { z } from "zod";
import { accountExists, accountGoing, deletingNow, tellOwner } from "./account";
import { createAuth, NOT_INVITED, USE_PASSWORD } from "./auth";
import { afterSignUp, beforeSignUp, confirmWithCode, requestConfirm } from "./confirm-codes";
import {
  blocks,
  COMPLIMENTS,
  compliments,
  earlyAccess,
  invites,
  joinRequests,
  listings,
  memberships,
  pastMemberships,
  profileStats,
  reports,
  spaces,
  user,
} from "./db/schema";
import { sendEmail } from "./email";
import { assertConfig, type Env, isEmailAllowed, SLOW_DOWN, testLogin, withinLimit } from "./env";
import { type After, addInvitationRoutes, endBlocked, endForLeaver } from "./invitations";
import { keyed } from "./keyed";
import { MuteChange, NoticeChange } from "./notices";
import { readSubscription } from "./push";
import { address, type CodeDeps, requestReset, resetWithCode } from "./reset-codes";
import { safeError } from "./safe-error";
import { USER_HEADER } from "./space-room";
import { signTicket, verifyTicket } from "./tickets";
import { MAX_ENDPOINT } from "./webpush";

type Vars = { userId: string; userName: string };
type App = { Bindings: Env; Variables: Vars };

const INVITE_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const err = (code: string, error: string) => ({ error, code });
/** The answer when a request names someone other than the person signed in. `message` is what Better Auth's client shows. */
const otherPerson = () => {
  const words =
    "Someone else is signed in here now. Copy anything you typed, then reload or reopen Buildpair.";
  return { ...err("other_person", words), message: words };
};

export const app = new Hono<App>();

app.use("*", async (c, next) => {
  assertConfig(c.env);
  await next();
});

app.use(
  "*",
  cors({
    origin: (origin, c) =>
      c.env.APP_ORIGINS.split(",")
        .map((o: string) => o.trim())
        .includes(origin)
        ? origin
        : null,
    credentials: true,
    allowHeaders: ["content-type", "authorization"],
    allowMethods: ["GET", "POST", "OPTIONS"],
    maxAge: 600,
  }),
);

/** In `list` mode (production before the app opens) nobody can make an account or sign in. */
export const NOT_OPEN = "Buildpair isn't open yet. Join the list on buildpair.app.";
const listMode = (env: Env) => env.SIGNUP_MODE === "list";

// Sign-up, sign-in and the email code routes are shut while only the list is open. Signing out, and reading a session, are left alone.
// Matched on the cleaned-up path, so every spelling of a route is shut.
app.use("*", async (c, next) => {
  if (listMode(c.env)) {
    const route = authRoute(c.req.url);
    if (
      route.startsWith("/api/auth/sign-up/") ||
      route.startsWith("/api/auth/sign-in/") ||
      route.startsWith("/api/auth/email-otp/")
    )
      return c.json({ ...err("NOT_OPEN", NOT_OPEN), message: NOT_OPEN }, 403);
  }
  return next();
});

/**
 * The early access list: one email, one row. A valid address always gets the same answer, new or repeat, so
 * the route can't be used to find out who is listed. The address is never logged. Only open in `list` mode.
 */
app.post("/early-access", async (c) => {
  if (!listMode(c.env)) return c.notFound();
  const type = c.req.header("content-type") ?? "";
  if (!type.toLowerCase().startsWith("application/json"))
    return c.json(err("UNSUPPORTED_BODY", "Send this as JSON."), 415);
  const ip = c.req.header("cf-connecting-ip");
  if (ip && !(await withinLimit(c.env.AUTH_LIMIT, `early:${addressKey(ip)}`))) return slowDown(c);
  const body = await jsonBody(c);
  const email = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    const words = "That email doesn't look right. Check it and try again.";
    return c.json({ ...err("INVALID_EMAIL", words), message: words }, 400);
  }
  try {
    await drizzle(c.env.DB)
      .insert(earlyAccess)
      .values({ email, createdAt: new Date() })
      .onConflictDoNothing();
  } catch {
    // Never pass the error on: a failed query's message carries its values, the address included.
    console.error("early access insert failed");
    return c.json(err("UNAVAILABLE", "We couldn't add you just now. Try again in a moment."), 500);
  }
  return c.json({ ok: true });
});

app.get("/health", (c) => c.json({ ok: true, environment: c.env.ENVIRONMENT }));

// Our clients always send JSON to the auth routes, and the checks below read JSON. Anything else is
// refused, so a form-encoded body can't slip past them. OAuth callbacks (Apple posts a form) are exempt.
app.post("/api/auth/*", async (c, next) => {
  if (c.req.path.startsWith("/api/auth/callback/")) return next();
  const type = c.req.header("content-type") ?? "";
  if (!type.toLowerCase().startsWith("application/json"))
    return c.json(err("UNSUPPORTED_BODY", "Send this as JSON."), 415);
  // Cloudflare always sets the caller's address; without it (tests, some local runs) there's nothing to key on.
  const ip = c.req.header("cf-connecting-ip");
  if (ip && !(await withinLimit(c.env.AUTH_LIMIT, `auth:${addressKey(ip)}`))) return slowDown(c);
  const route = authRoute(c.req.url);
  const kind = PASSWORD_ROUTES[route];
  // Read before the handlers use the body up.
  const email = kind === "sign-in" || REMEMBERS.has(route) ? await accountEmail(c) : null;
  const refused = kind ? await passwordRefusal(c, kind, email) : null;
  if (refused) return refused;
  await next();
  if (email && REMEMBERS.has(route) && c.res.ok)
    await rememberDevice(c, email, route === "/api/auth/email-otp/reset-password");
});

// The sign-in screen shows `message`, so every refusal carries it as well as `code`.
const slowDown = (c: Context<App>) =>
  c.json({ ...err("TOO_MANY_REQUESTS", SLOW_DOWN), message: SLOW_DOWN }, 429);

/** The path with case, repeated or trailing slashes and percent-encoding cleaned up, so every spelling of a route matches. */
function authRoute(url: string): string {
  let path = new URL(url).pathname;
  try {
    path = decodeURIComponent(path);
  } catch {}
  return path.toLowerCase().replace(/\/+/g, "/").replace(/\/$/, "");
}

/**
 * Routes where Better Auth checks a password for an account, as of 1.7.30: signing in, and the current password
 * asked for by changing it and by deleting the account. The check in `verify-password` is switched off in auth.ts
 * (Better Auth serves it to anyone signed in, whatever its metadata says). A test lists every route Better Auth and
 * our plugins register, so a new one that checks a password gets noticed. Resetting a password by email checks a
 * code, not a password, so it is not limited here. Matching more than Better Auth would is safe: it only makes
 * the limit apply.
 */
const PASSWORD_ROUTES: Record<string, "sign-in" | "session" | undefined> = {
  "/api/auth/sign-in/email": "sign-in",
  "/api/auth/change-password": "session",
  "/api/auth/delete-user": "session",
};
/** Routes that, when they succeed, show this device has been in the account. */
const REMEMBERS = new Set([
  "/api/auth/sign-in/email",
  "/api/auth/email-otp/reset-password",
  "/api/auth/email-otp/verify-email",
]);

/**
 * The email in the body, written the way sign-in reads it (trimmed, lower case). Null when there is none, and for
 * the shared test account, which is exempt from all of this: its password is public and our own checks sign in
 * to it several times in a row.
 */
async function accountEmail(c: Context<App>): Promise<string | null> {
  const body = await jsonBody(c);
  if (typeof body?.email !== "string") return null;
  const email = body.email.trim().toLowerCase();
  const login = testLogin(c.env);
  return login && (email === login.name || email === login.email) ? null : email;
}

/**
 * Limits password tries per account, whatever address they come from (the per-address limit above can't stop
 * someone using many addresses). Each count lives in its own instance of UserHub, named `signin:<key>`, which counts
 * exactly: 10 tries in 10 minutes (GUESS_LIMIT). The try is counted before the password is checked, so tries sent
 * at the same moment can't slip through. Every key is a keyed hash, a signed device id or a keyed hash of the
 * signed-in person, never text a caller chose, and a person's own hub is named by their id, so the two can't meet.
 * - Sign-in tries count on the account's shared bucket, keyed by a keyed hash of the email. A device that has
 *   signed in to this account before (see rememberDevice) counts on its own bucket instead, so strangers using up
 *   the shared one don't stop the owner's own devices.
 * - Changing the password or deleting the account need a session, and count per signed-in person, apart from
 *   signing in, so being signed in is never affected by tries at the sign-in screen.
 * - Unknown addresses count exactly the same, so the answer doesn't show whether an account exists.
 * - A success doesn't clear the count. Clearing would hand a stranger a fresh 10 tries every time the owner signs in
 *   (and an owner who can sign in is rarely the one being guessed at), and it needs a second call. The window just ends.
 * - If the counter can't be reached after a second try, the try is refused. Failing open would switch the limit off
 *   for whoever could make that object fail. It only affects that one key, and signed-in people and resetting a
 *   password by email carry on.
 */
async function passwordRefusal(
  c: Context<App>,
  kind: "sign-in" | "session",
  email: string | null,
): Promise<Response | null> {
  const env = c.env;
  let key: string;
  if (kind === "session") {
    const session = await createAuth(env)
      .api.getSession({ headers: c.req.raw.headers })
      .catch(() => null);
    if (!session) return null;
    key = `session:${await keyed(env, "user", session.user.id)}`;
  } else {
    if (!email) return null;
    const device = (await readDevice(c, email))?.id;
    key = device ? `device:${device}` : `account:${await keyed(env, "email", email)}`;
  }
  const wait = await countTry(env, "password", key);
  if (wait === undefined)
    return c.json(
      {
        ...err("TRY_AGAIN", TRY_AGAIN),
        message: TRY_AGAIN,
      },
      503,
    );
  if (wait <= 0) return null;
  const minutes = Math.max(1, Math.ceil(wait / 60_000));
  // Changing a password or deleting an account has no reset to choose, so only sign-in suggests one.
  const message = `Too many password tries on this account. Wait ${minutes} ${minutes === 1 ? "minute" : "minutes"}, then try again.${kind === "sign-in" ? " Forgot it? Reset your password by email." : ""}`;
  c.header("retry-after", String(Math.ceil(wait / 1000)));
  return c.json({ ...err("TOO_MANY_PASSWORD_TRIES", message), message }, 429);
}

/** Counts one try on the counter of that key, asking a second time if it fails. How long to wait in ms, 0 to go ahead, undefined when it can't be reached. */
async function countTry(
  env: Env,
  what: "password" | "reset" | "confirm",
  key: string,
): Promise<number | undefined> {
  const name = `${what === "password" ? "signin" : what}:${key}`;
  for (let i = 0; i < 2; i++) {
    try {
      return await env.USER_HUB.get(env.USER_HUB.idFromName(name)).attempt(what);
    } catch {
      console.error(
        what === "password" ? "Counting a password try failed" : `Counting a ${what} code failed`,
      );
    }
  }
  return undefined;
}

/**
 * Limits the reset codes one account can be sent: 10 in 24 hours (CODE_LIMIT), whatever addresses they are asked
 * from. The keys work as for sign-in tries: a device that has signed in to this account before counts apart, so a
 * stranger using up the shared count doesn't stop the owner's own devices. Counted before the account is looked up,
 * so an address with no account gets the same answers. Asking is refused, codes already sent keep working. If the
 * counter can't be reached it throws, and asking is answered as any other failure (no code goes out uncounted).
 */
async function resetRefusal(c: Context<App>, email: string): Promise<Response | null> {
  const device = (await readDevice(c, email))?.id;
  const key = device ? `device:${device}` : `account:${await keyed(c.env, "email", email)}`;
  const wait = await countTry(c.env, "reset", key);
  if (wait === undefined) throw new Error("not counted");
  if (wait <= 0) return null;
  const message = `Too many reset codes were asked for with this email. Wait ${hours(wait)}, then try again${device ? "" : ", or ask on a device where you've signed in before"}.`;
  c.header("retry-after", String(Math.ceil(wait / 1000)));
  return c.json({ ...err("TOO_MANY_RESET_CODES", message), message }, 429);
}

/**
 * The same limit for the codes that confirm an address: 10 in 24 hours for one address, on a count of its own.
 * Making an account and asking for a new code both count, whatever state the address is in, so the answer doesn't
 * show it. No device counts apart, because one that has signed in is past confirming.
 */
async function confirmRefusal(c: Context<App>, email: string): Promise<Response | null> {
  const wait = await countTry(c.env, "confirm", `address:${await keyed(c.env, "email", email)}`);
  if (wait === undefined) throw new Error("not counted");
  if (wait <= 0) return null;
  const message = `Too many codes were asked for with this email. Wait ${hours(wait)}, then try again.`;
  c.header("retry-after", String(Math.ceil(wait / 1000)));
  return c.json({ ...err("TOO_MANY_CONFIRM_CODES", message), message }, 429);
}
const hours = (ms: number) => {
  const n = Math.ceil(ms / 3_600_000);
  return `${n} ${n === 1 ? "hour" : "hours"}`;
};
const TRY_AGAIN = "We couldn't check your tries just now. Wait a minute, then try again.";

// A device cookie (OWASP, "Slow Down Online Guessing Attacks with Device Cookies"): a signed cookie that shows this
// device has signed in to this account, so it can be counted apart from strangers. It is only given after a success
// (a sign-in, a completed reset by email, or a confirmed address), so a stranger can't collect new buckets by
// guessing. Signing out leaves it in a browser, but the phone app forgets it then. It holds a random id and an expiry and is signed with a keyed hash that also covers the
// keyed hash of the email, so it holds no email and works for one account only. The name carries the start of that
// hash, so one device can have one per account. It starts with "better-auth." so the phone app, which keeps only
// cookies with that start, stores it and sends it back. A missing, forged, expired or other account's cookie is ignored.
//
// What it does not cover: a new device has no cookie, so its owner there can be held off for as long as someone
// keeps guessing at the account. A reset by email usually gets them in: it has its own count (resetRefusal), and it
// gives the device a cookie with a new id, so the shared counter doesn't apply to it. Someone who also uses up the
// shared count of reset codes can hold a new device off for that day, and for longer if they keep at it (the owner's choice, 2026-12-29).
// Someone who once had the password can keep cookies from then, and each one has its own 10 tries.
const DEVICE_DAYS = 90;
const deviceName = (emailKey: string) => `better-auth.device_${emailKey.slice(0, 12)}`;

async function readDevice(c: Context<App>, email: string): Promise<{ id: string } | null> {
  const emailKey = await keyed(c.env, "email", email);
  const [id, exp, sig] = (getCookie(c, deviceName(emailKey)) ?? "").split(".");
  if (!id || !exp || !sig || !(Number(exp) > Date.now() / 1000)) return null;
  const expected = await keyed(c.env, "device", `${id}.${exp}.${emailKey}`);
  let diff = expected.length ^ sig.length;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ (sig.charCodeAt(i) || 0);
  return diff === 0 ? { id } : null;
}

/**
 * Keeps the device's id, so a success never hands out a fresh counter, except after a reset by email: the owner has
 * just shown they hold the inbox, so that device gets a new id and its used-up counter doesn't refuse the new password.
 */
async function rememberDevice(c: Context<App>, email: string, afterReset: boolean): Promise<void> {
  const emailKey = await keyed(c.env, "email", email);
  const id =
    (afterReset ? null : (await readDevice(c, email))?.id) ??
    [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const exp = Math.floor(Date.now() / 1000) + DEVICE_DAYS * 86400;
  const sig = await keyed(c.env, "device", `${id}.${exp}.${emailKey}`);
  const shared = new URL(c.env.BETTER_AUTH_URL).hostname.endsWith("buildpair.app");
  setCookie(c, deviceName(emailKey), `${id}.${exp}.${sig}`, {
    path: "/",
    maxAge: DEVICE_DAYS * 86400,
    httpOnly: true,
    sameSite: "Lax",
    secure: c.env.BETTER_AUTH_URL.startsWith("https:"),
    ...(shared ? { domain: "buildpair.app" } : {}),
  });
}

/**
 * What a limit counts by: the whole IPv4 address, or the first 64 bits of an IPv6 one (one connection
 * usually gets a whole /64, so counting single addresses would hardly limit anything).
 */
export function addressKey(ip: string): string {
  if (!ip.includes(":")) return ip;
  // The URL parser validates IPv6 and converts a dotted IPv4 tail to hex. Only accept bare addresses.
  if (/[^0-9a-f:.]/i.test(ip)) return ip;
  let normalized: string;
  try {
    normalized = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return ip;
  }
  const [head = "", tail = ""] = normalized.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const full = normalized.includes("::")
    ? [...left, ...Array(8 - left.length - right.length).fill("0"), ...right]
    : left;
  if (full.slice(0, 5).every((g) => g === "0") && full[5] === "ffff") {
    const high = Number.parseInt(full[6]!, 16);
    const low = Number.parseInt(full[7]!, 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return `${full.slice(0, 4).join(":")}::/64`;
}

const jsonBody = (c: { req: { raw: Request } }): Promise<Record<string, unknown> | null> =>
  c.req.raw
    .clone()
    .json()
    .then((b) => (b && typeof b === "object" ? (b as Record<string, unknown>) : null))
    .catch(() => null);

// A password reset code belongs to the device that asked for it (see reset-codes.ts). These are the only handlers
// of the routes that ask for one (two) and use one, and the plugin's own versions are switched off in auth.ts.
const resetDeps: CodeDeps = {
  keyed,
  resetRefusal,
  confirmRefusal,
  cookie: (env) => ({
    path: "/",
    httpOnly: true,
    sameSite: "Lax",
    secure: env.BETTER_AUTH_URL.startsWith("https:"),
    ...(new URL(env.BETTER_AUTH_URL).hostname.endsWith("buildpair.app") ? { domain: "buildpair.app" } : {}),
  }),
};
app.post("/api/auth/email-otp/request-password-reset", async (c) =>
  requestReset(c, resetDeps, await jsonBody(c)),
);
app.post("/api/auth/email-otp/reset-password", async (c) => resetWithCode(c, resetDeps, await jsonBody(c)));
app.post("/api/auth/email-otp/send-verification-otp", async (c, next) => {
  const body = await jsonBody(c);
  return body?.type === "forget-password" ? requestReset(c, resetDeps, body) : next();
});
// A confirmation code belongs to the device that asked for it too (confirm-codes.ts, same mechanism as reset codes).
app.post("/api/auth/email-otp/verify-email", async (c) => confirmWithCode(c, resetDeps, await jsonBody(c)));

// Says plainly why no code is coming. Better Auth hides errors from sendVerificationOTP (so no one can probe
// which emails have accounts), and the checks in auth.ts are what actually stop the codes.
// Sign-up gets the same plain answer: Better Auth reports success for a refused account.
app.post("/api/auth/email-otp/send-verification-otp", (c, next) => explainRefusal(c, next));
app.post("/api/auth/email-otp/send-verification-otp", async (c, next) => {
  const body = await jsonBody(c);
  return body?.type === "email-verification" ? requestConfirm(c, resetDeps, body) : next();
});
app.post(
  "/api/auth/sign-up/email",
  (c, next) => explainRefusal(c, next),
  (c, next) => checkProfile(c, next),
  (c, next) => signUpCode(c, next),
);

/**
 * Making an account leaves this device with its own request for a confirmation code, and mails the code. Counted
 * first, so over the limit no account is made that couldn't be confirmed.
 */
async function signUpCode(c: Context<App>, next: Next) {
  const email = address(await jsonBody(c));
  const tooMany = email && (await beforeSignUp(c, resetDeps, email));
  if (tooMany) return tooMany;
  await next();
  if (!email || !c.res.ok) return;
  const refused = await afterSignUp(c, resetDeps, email);
  if (refused) c.res = refused;
}

async function explainRefusal(c: Context<App>, next: Next) {
  const body = await jsonBody(c);
  if (body?.type === "sign-in") return c.json({ ...USE_PASSWORD, error: USE_PASSWORD.message }, 400);
  if (!c.env.ALLOWED_EMAILS?.trim()) return next();
  if (typeof body?.email === "string" && !isEmailAllowed(c.env, body.email))
    return c.json({ ...NOT_INVITED, error: NOT_INVITED.message }, 403);
  return next();
}

type AuthContext = Awaited<ReturnType<typeof createAuth>["$context"]>;

/**
 * Makes the shared test account if it's missing, and puts it back the way TEST_LOGIN says if anyone changed it
 * (a new password, or someone signing up with its email first). It's shared, so this keeps it usable.
 */
async function ensureTestAccount(ctx: AuthContext, login: { name: string; email: string; password: string }) {
  const found = await ctx.internalAdapter.findUserByEmail(login.email, { includeAccounts: true });
  const user =
    found?.user ??
    (await ctx.internalAdapter.createUser(
      { name: login.name, email: login.email, emailVerified: true },
      { method: "email-password" },
    ));
  if (!user.emailVerified) await ctx.internalAdapter.updateUser(user.id, { emailVerified: true });
  const credential = found?.accounts.find((a) => a.providerId === "credential");
  if (!credential) {
    await ctx.internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: await ctx.password.hash(login.password),
    });
  } else if (
    !credential.password ||
    !(await ctx.password.verify({ hash: credential.password, password: login.password }))
  ) {
    await ctx.internalAdapter.updatePassword(user.id, await ctx.password.hash(login.password));
  }
}

export const PROFILE_LIMITS = { name: 80, building: 140, image: 500 } as const;

/** A valid IANA time zone, or false. */
function isTimeZone(value: string): boolean {
  // Named zones only ("America/Chicago", "UTC"), not offsets like "+05:30".
  if (!value || value.length > 64 || !/^(?:UTC|[A-Z][A-Za-z_]+(?:\/[A-Za-z0-9_+-]+)+)$/.test(value))
    return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

/** Profile fields arrive through Better Auth, which doesn't check their size; these routes do. */
async function checkProfile(c: Context<App>, next: Next) {
  const body = await jsonBody(c);
  const bad = (message: string) => c.json({ code: "INVALID_PROFILE", message, error: message }, 400);
  if (
    body &&
    "name" in body &&
    (typeof body.name !== "string" || body.name.trim().length > PROFILE_LIMITS.name)
  )
    return bad(`Keep your name under ${PROFILE_LIMITS.name} characters.`);
  if (body && "image" in body && body.image !== null) {
    if (typeof body.image !== "string" || body.image.length > PROFILE_LIMITS.image)
      return bad("That picture link is too long.");
  }
  if (body && "building" in body && body.building !== null) {
    if (typeof body.building !== "string" || body.building.length > PROFILE_LIMITS.building)
      return bad(`Keep "what you're building" under ${PROFILE_LIMITS.building} characters.`);
  }
  if (body && "timeZone" in body && body.timeZone !== null) {
    if (typeof body.timeZone !== "string" || !isTimeZone(body.timeZone))
      return bad("That time zone isn't one we know.");
  }
  return next();
}
// The app says whose profile this is, so a tab left open for someone who signed out can't change the next
// person's. Earlier app versions name nobody.
app.post(
  "/api/auth/update-user",
  async (c, next) => {
    const as = c.req.query("as");
    if (as !== undefined) {
      const session = await createAuth(c.env).api.getSession({ headers: c.req.raw.headers });
      if (session && session.user.id !== as) return c.json(otherPerson(), 401);
    }
    return next();
  },
  (c, next) => checkProfile(c, next),
);

// Deleting an account always takes the password, so a phone left signed in can't be used to do it. Better Auth
// would also accept a recent session alone, or a token from an email we never send.
app.post("/api/auth/delete-user", async (c, next) => {
  const body = await jsonBody(c);
  if (typeof body?.password !== "string" || !body.password || "token" in body)
    return c.json(err("PASSWORD_REQUIRED", "Enter your password to delete your account."), 400);
  return next();
});

// The shared test account signs in by its bare name. It's made the first time someone signs in as it.
app.post("/api/auth/sign-in/email", async (c, next) => {
  const login = testLogin(c.env);
  const body = login && (await jsonBody(c));
  if (!login || !body || typeof body.email !== "string" || body.email.trim().toLowerCase() !== login.name)
    return next();
  const auth = createAuth(c.env);
  try {
    await ensureTestAccount(await auth.$context, login);
  } catch (e) {
    if (e instanceof APIError) return c.json({ ...e.body, error: e.body?.message }, e.statusCode as 403);
    throw e;
  }
  const headers = new Headers(c.req.raw.headers);
  headers.delete("content-length");
  return auth.handler(
    new Request(c.req.raw.url, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...body, email: login.email }),
    }),
  );
});

app.on(["GET", "POST"], "/api/auth/*", (c) => createAuth(c.env).handler(c.req.raw));

// WebSocket upgrades authenticate with a ticket (see tickets.ts), so they come before the session check.
app.get("/spaces/:id/ws", async (c) => {
  const spaceId = c.req.param("id");
  const userId = await verifyTicket(c.env.TICKET_SECRET, c.req.query("ticket") ?? "", `space:${spaceId}`);
  if (!userId)
    return c.json(err("bad_ticket", "This connection link expired. Reconnecting will fix it."), 401);
  const headers = new Headers(c.req.raw.headers);
  headers.set(USER_HEADER, userId);
  return room(c.env, spaceId).fetch(new Request(c.req.raw, { headers }));
});

app.get("/me/ws", async (c) => {
  const userId = await verifyTicket(c.env.TICKET_SECRET, c.req.query("ticket") ?? "", "inbox");
  if (!userId)
    return c.json(err("bad_ticket", "This connection link expired. Reconnecting will fix it."), 401);
  const headers = new Headers(c.req.raw.headers);
  headers.set(USER_HEADER, userId);
  return c.env.USER_HUB.get(c.env.USER_HUB.idFromName(userId)).fetch(new Request(c.req.raw, { headers }));
});

// Everything below needs a signed-in person.
app.use("*", async (c, next) => {
  const session = await createAuth(c.env).api.getSession({ headers: c.req.raw.headers });
  if (!session) return c.json(err("unauthenticated", "Please sign in."), 401);
  // Syncing says whose changes it carries. A browser tab can still be open for someone who signed out.
  const as = c.req.query("as");
  if (as !== undefined && as !== session.user.id) return c.json(otherPerson(), 401);
  c.set("userId", session.user.id);
  c.set("userName", session.user.name || session.user.email.split("@")[0] || "Someone");
  // Tickets only open a connection. The commands route counts each change once it knows whether it's new.
  const counts =
    c.req.method === "POST" && !c.req.path.endsWith("/ticket") && routePath(c, -1) !== "/spaces/:id/commands";
  if (counts && !(await withinLimit(c.env.WRITE_LIMIT, `write:${session.user.id}`)))
    return c.json(err("too_many_requests", SLOW_DOWN), 429);
  await next();
});

/** Requests and offers expire after a week. */
const weekAgo = () => new Date(Date.now() - 7 * 86_400_000);

const room = (env: Env, spaceId: string) => env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));

async function roleIn(env: Env, spaceId: string, userId: string) {
  const row = await drizzle(env.DB)
    .select({ role: memberships.role })
    .from(memberships)
    .where(and(eq(memberships.spaceId, spaceId), eq(memberships.userId, userId)))
    .get();
  return row?.role ?? null;
}

/**
 * Whether the space takes no new people because its owner archived it. The room is asked; the list's column
 * stands in only when the room can't be reached.
 */
async function isArchived(env: Env, spaceId: string): Promise<boolean> {
  try {
    return await room(env, spaceId).isArchived();
  } catch {
    const row = await drizzle(env.DB)
      .select({ archived: spaces.archived })
      .from(spaces)
      .where(eq(spaces.id, spaceId))
      .get();
    return Boolean(row?.archived);
  }
}

const CLOSED_TO_PEOPLE = err(
  "space_archived",
  "This space is archived, so it takes no new people. Its owner can bring it back.",
);

async function isMember(env: Env, spaceId: string, userId: string) {
  return (await roleIn(env, spaceId, userId)) !== null;
}

/**
 * Whether this person is really in the space. The list says so for a supporter too, but a removal whose list
 * update failed leaves a row behind, so the room is asked and the row is dropped if it disagrees. A person
 * the room says isn't in is not a member here, even if the row couldn't be dropped. Letting them ask again
 * lets in nobody: the owner still has to approve. A room that can't be reached counts as "in".
 */
async function inSpace(env: Env, spaceId: string, userId: string) {
  const role = await roleIn(env, spaceId, userId);
  if (!role) return false;
  if (
    role === "owner" ||
    (await room(env, spaceId)
      .isMember(userId)
      .catch(() => true))
  )
    return true;
  await syncList(env, spaceId, userId).catch(() => undefined);
  return false;
}

app.get("/me", (c) => c.json({ id: c.get("userId"), name: c.get("userName") }));

app.post("/me/ticket", async (c) =>
  c.json({ ticket: await signTicket(c.env.TICKET_SECRET, c.get("userId"), "inbox") }),
);

// Notifications in a browser (push.ts). Each person's own hub keeps their browsers, so nobody else's list is ever read.
const myHub = (c: Context<App>) => c.env.USER_HUB.get(c.env.USER_HUB.idFromName(c.get("userId")));

/** The key a browser subscribes with, or null where this environment can't send pushes (nothing then offers them). */
app.get("/me/push", async (c) => c.json({ key: await myHub(c).pushKey() }));

app.post("/me/push", async (c) => {
  const sub = readSubscription(await jsonBody(c));
  const saved = sub
    ? await myHub(c).pushSubscribe(sub.endpoint, sub.keys, { userId: c.get("userId"), zone: sub.zone })
    : false;
  if (!saved)
    return c.json(
      err("push_refused", "This browser can't get notifications from Buildpair. Try another browser."),
      400,
    );
  return c.json({ ok: true });
});

app.post("/me/push/remove", async (c) => {
  const endpoint = (await jsonBody(c))?.endpoint;
  if (typeof endpoint === "string" && endpoint.length <= MAX_ENDPOINT) await myHub(c).pushRemove(endpoint);
  return c.json({ ok: true });
});

/** Whether this browser is on the person's list (the address is in the body, not the URL, so it isn't logged). */
app.post("/me/push/check", async (c) => {
  const endpoint = (await jsonBody(c))?.endpoint;
  const on =
    typeof endpoint === "string" && endpoint.length <= MAX_ENDPOINT && (await myHub(c).pushHas(endpoint));
  return c.json({ on });
});

/** What this person wants to be told, and when (notices.ts). Theirs alone, for all their browsers. */
app.get("/me/notifications", async (c) => {
  const mine = await drizzle(c.env.DB)
    .select({ id: memberships.spaceId })
    .from(memberships)
    .where(eq(memberships.userId, c.get("userId")))
    .all();
  return c.json(await myHub(c).noticeState(mine.map((m) => m.id)));
});

app.post("/me/notifications", async (c) => {
  const body = NoticeChange.safeParse(await jsonBody(c));
  if (!body.success) return c.json(err("invalid", "Couldn't read that change. Try again."), 400);
  const state = await myHub(c).saveNotices(c.get("userId"), body.data.set, body.data.zone);
  if (!state)
    return c.json(
      err("invalid", "Quiet hours can't start and end at the same time. Pick another time."),
      400,
    );
  return c.json(state);
});

/** Mute a space for yourself. Nobody in it is told. */
app.post("/me/notifications/mute", async (c) => {
  const body = MuteChange.safeParse(await jsonBody(c));
  if (!body.success) return c.json(err("invalid", "Couldn't read that change. Try again."), 400);
  const { spaceId, muted, zone } = body.data;
  if (muted && !(await inSpace(c.env, spaceId, c.get("userId"))))
    return c.json(err("not_found", "Space not found."), 404);
  const state = await myHub(c).muteSpace(c.get("userId"), spaceId, muted, zone);
  if (!state)
    return c.json(err("too_many", "You've muted a lot of spaces. Unmute one you no longer need."), 409);
  return c.json(state);
});

app.get("/spaces", async (c) => {
  const rows = await drizzle(c.env.DB)
    .select({
      id: spaces.id,
      name: spaces.name,
      purpose: spaces.purpose,
      color: spaces.color,
      symbol: spaces.symbol,
      archived: spaces.archived,
      role: memberships.role,
    })
    .from(memberships)
    .innerJoin(spaces, eq(spaces.id, memberships.spaceId))
    .where(eq(memberships.userId, c.get("userId")))
    .all();
  // Owners see how many people are waiting to join.
  const waiting = await drizzle(c.env.DB)
    .select({
      spaceId: joinRequests.spaceId,
      n: count(),
      // Milliseconds, as the server wrote them: Activity compares it with what was seen, never with a device clock.
      newest: sql<number>`max(${joinRequests.createdAt})`,
    })
    .from(joinRequests)
    .innerJoin(spaces, eq(spaces.id, joinRequests.spaceId))
    .where(and(eq(spaces.ownerId, c.get("userId")), gt(joinRequests.createdAt, weekAgo())))
    .groupBy(joinRequests.spaceId)
    .all();
  const counts = new Map(waiting.map((w) => [w.spaceId, w.n]));
  const newest = new Map(waiting.map((w) => [w.spaceId, Number(w.newest)]));
  const shown = await drizzle(c.env.DB)
    .select({ spaceId: listings.spaceId })
    .from(listings)
    .where(eq(listings.ownerId, c.get("userId")))
    .all();
  const listed = new Set(shown.map((l) => l.spaceId));
  return c.json({
    spaces: rows.map(({ symbol, ...row }) => {
      const r = { ...row, archived: Boolean(row.archived), symbol: symbolFromText(symbol) };
      return r.role === "owner"
        ? {
            ...r,
            // Nobody can be let into an archived space, so there is nothing to answer.
            requests: r.archived ? 0 : (counts.get(r.id) ?? 0),
            newestRequestAt: r.archived ? 0 : (newest.get(r.id) ?? 0),
            listed: listed.has(r.id),
          }
        : r;
    }),
  });
});

const CreateSpace = z.object({
  name: z.string().trim().min(1).max(60),
  purpose: z.string().trim().min(1, "Say what the space is for.").max(280),
});

app.post("/spaces", async (c) => {
  const body = CreateSpace.safeParse(await c.req.json().catch(() => null));
  if (!body.success)
    return c.json(err("invalid", body.error.issues[0]?.message ?? "Check the space details."), 400);
  const userId = c.get("userId");
  const id = newId();
  const now = new Date();
  const db = drizzle(c.env.DB);
  const deleting = err(
    "account_deleting",
    "You're deleting your account, so you can't make a space now. If you keep your account, try again in 15 minutes.",
  );
  if (await deletingNow(c.env, userId)) return c.json(deleting, 409);
  await db.batch([
    db
      .insert(spaces)
      .values({ id, name: body.data.name, purpose: body.data.purpose, ownerId: userId, createdAt: now }),
    db.insert(memberships).values({ spaceId: id, userId, role: "owner", joinedAt: now }),
  ]);
  await room(c.env, id).init({ spaceId: id, ...body.data, owner: { userId, name: c.get("userName") } });
  // The deletion may have swept the account just before the space existed, or just after the room filled.
  // The mark is set before the sweep reads the owned spaces, so if it is there now, undo this space. If it
  // lands after this look, the sweep sees the space and removes it. If the look can't be made in three tries,
  // the space stays: undoing while the database fails could leave a listed space with no room behind it.
  let going: boolean | null = null;
  for (let i = 0; i < 3 && going === null; i++) going = await accountGoing(c.env, userId).catch(() => null);
  if (going) {
    await room(c.env, id).destroy();
    await db.delete(spaces).where(eq(spaces.id, id));
    return c.json(deleting, 409);
  }
  return c.json({ id, ...body.data, role: "owner" }, 201);
});

app.post("/spaces/:id/ticket", async (c) => {
  const spaceId = c.req.param("id");
  if (!(await isMember(c.env, spaceId, c.get("userId"))))
    return c.json(err("not_found", "Space not found."), 404);
  return c.json({ ticket: await signTicket(c.env.TICKET_SECRET, c.get("userId"), `space:${spaceId}`) });
});

app.get("/spaces/:id/events", async (c) => {
  const after = Number(c.req.query("after") ?? 0);
  if (!Number.isInteger(after) || after < 0)
    return c.json(err("invalid", "after must be a whole number."), 400);
  // Like the socket's hello: a client that can't read this version's events must update, not move its cursor
  // past them. An app from before this check sends no version at all.
  const v = Number(c.req.query("v"));
  if (!Number.isInteger(v) || v < MIN_PROTOCOL_VERSION || v > PROTOCOL_VERSION)
    return c.json(err("update_required", "Please update Buildpair to keep syncing."), 426);
  const batch = await room(c.env, c.req.param("id")).eventsAfter(after, c.get("userId"));
  if (!batch) return c.json(err("not_found", "Space not found."), 404);
  return c.json(batch);
});

/** HTTPS fallback for sending changes when no socket is open. Same rules and dedupe as the socket. */
app.post("/spaces/:id/commands", async (c) => {
  const allowed = () => withinLimit(c.env.WRITE_LIMIT, `write:${c.get("userId")}`);
  const body = z
    .object({ commands: z.array(z.unknown()).min(1).max(100) })
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) {
    if (!(await allowed())) return c.json(err("too_many_requests", SLOW_DOWN), 429);
    return c.json(err("invalid", "Send up to 100 changes at a time."), 400);
  }
  const stub = room(c.env, c.req.param("id"));
  const results = [];
  for (const cmd of body.data.commands) {
    if (!(await stub.hasAppliedCommand(cmd, c.get("userId"))) && !(await allowed())) {
      if (body.data.commands.length === 1) return c.json(err("too_many_requests", SLOW_DOWN), 429);
      results.push({ ok: false, reason: SLOW_DOWN });
    } else results.push(await stub.runCommand(cmd, c.get("userId")));
  }
  return c.json({ results });
});

/**
 * Move an item (a goal with its steps) to another of your spaces. The space it's in takes it out and
 * delivers it; sending the same moveId again resumes a delivery that hasn't landed yet.
 */
app.post("/spaces/:id/items/:itemId/move", async (c) => {
  const body = z
    .object({ moveId: Ulid, toSpaceId: z.string().min(1).max(64) })
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json(err("invalid", "Pick a space to move it to."), 400);
  const userId = c.get("userId");
  const from = c.req.param("id");
  const { moveId, toSpaceId } = body.data;
  if (toSpaceId === from) return c.json(err("invalid", "It's already in this space."), 400);
  if (!(await isMember(c.env, from, userId)) || !(await isMember(c.env, toSpaceId, userId)))
    return c.json(err("not_found", "Space not found."), 404);
  const result = await room(c.env, from).moveOut(moveId, c.req.param("itemId"), toSpaceId, userId);
  if (!result.ok) return c.json(err("rejected", result.reason), 409);
  return c.json({ ok: true, delivered: result.delivered });
});

app.post("/spaces/:id/invites", async (c) => {
  const spaceId = c.req.param("id");
  if (!(await isMember(c.env, spaceId, c.get("userId"))))
    return c.json(err("not_found", "Space not found."), 404);
  if (await isArchived(c.env, spaceId)) return c.json(CLOSED_TO_PEOPLE, 409);
  // Travels in an address. Cloudflare hides 32 or more hex digits in a row from its request logs, so keep this shape.
  const token = crypto.randomUUID().replace(/-/g, "");
  const now = Date.now();
  await drizzle(c.env.DB)
    .insert(invites)
    .values({
      token,
      spaceId,
      createdBy: c.get("userId"),
      createdAt: new Date(now),
      expiresAt: new Date(now + INVITE_TTL_MS),
    });
  return c.json({ token, url: `https://buildpair.app/join/${token}` }, 201);
});

/**
 * Opening an invite link asks to join. The space's owner approves each request; until then the person
 * sees nothing of the space. Asking again changes nothing, and members are sent straight in.
 */
app.post("/invites/:token/accept", async (c) => {
  const db = drizzle(c.env.DB);
  const invite = await db
    .select({ spaceId: invites.spaceId, expiresAt: invites.expiresAt, name: spaces.name })
    .from(invites)
    .innerJoin(spaces, eq(spaces.id, invites.spaceId))
    .where(eq(invites.token, c.req.param("token")))
    .get();
  const userId = c.get("userId");
  const role = invite ? await roleIn(c.env, invite.spaceId, userId) : null;
  // A link into an archived space is as dead as an expired one: members still get there, nobody else joins.
  const dead =
    !invite || invite.expiresAt.getTime() < Date.now() || (await isArchived(c.env, invite.spaceId));
  if (invite && role && dead) {
    // A stopped or expired link adds and repairs nobody. A member goes to their space only when the list and
    // the room agree they're in. If the room can't be asked, say so rather than guess.
    const inRoom = await room(c.env, invite.spaceId)
      .isMember(userId)
      .then(
        (v) => v,
        () => null,
      );
    if (inRoom === null)
      return c.json(err("unavailable", "Couldn't check the space just now. Try again in a moment."), 503);
    if (inRoom) return c.json({ spaceId: invite.spaceId, spaceName: invite.name, status: "member" });
  } else if (invite && role) {
    // Members go straight in. A supporter let in while the space couldn't be reached is added to it again
    // here (safe to repeat), so opening the link fixes it.
    let stillIn = true;
    if (role === "supporter")
      // Repairs a half-finished join, unless the owner removed them: then the stale list entry is dropped
      // and they ask to join like anyone else.
      stillIn = await joinAsSupporter(c.env, invite.spaceId, userId, c.get("userName")).catch(() => true);
    if (stillIn) return c.json({ spaceId: invite.spaceId, spaceName: invite.name, status: "member" });
  }
  if (!invite || dead) {
    return c.json(err("invite_expired", "This invite link has expired. Ask for a new one."), 410);
  }
  const status = await askToJoin(c.env, c.executionCtx, invite.spaceId, userId, c.get("userName"));
  return c.json({ spaceId: invite.spaceId, spaceName: invite.name, status });
});

/**
 * Puts a request to join in front of the space's owner, who decides. Someone they blocked gets the same answer,
 * but the request goes nowhere.
 */
async function askToJoin(env: Env, ctx: After, spaceId: string, userId: string, name: string) {
  const db = drizzle(env.DB);
  const blocked = await db
    .select({ id: blocks.blockedId })
    .from(blocks)
    .innerJoin(spaces, eq(spaces.ownerId, blocks.blockerId))
    .where(and(eq(spaces.id, spaceId), eq(blocks.blockedId, userId)))
    .get();
  if (!blocked) {
    await db
      .insert(joinRequests)
      .values({ spaceId, userId, name, createdAt: new Date() })
      // Asking again keeps the request fresh, so it doesn't expire out of the owner's list.
      .onConflictDoUpdate({
        target: [joinRequests.spaceId, joinRequests.userId],
        set: { createdAt: new Date(), name },
      });
    // A block may have landed between the check above and the insert, after the block's own sweep. The
    // block is written first, so looking again now always sees it.
    if (!(await dropIfBlocked(env, spaceId, userId))) {
      // An approval may have let them in between the look at their role and the insert.
      if (await dropIfMember(env, spaceId, userId)) return "member";
      // After the answer, so how long it takes says nothing about what the owner wants to be told.
      ctx.waitUntil(tellOwner(env, spaceId, true));
    }
  }
  return "requested";
}

/** Takes a person's request back out if the space's owner has blocked them. True when it did. */
async function dropIfBlocked(env: Env, spaceId: string, userId: string): Promise<boolean> {
  const db = drizzle(env.DB);
  const blocked = await db
    .select({ id: blocks.blockedId })
    .from(blocks)
    .innerJoin(spaces, eq(spaces.ownerId, blocks.blockerId))
    .where(and(eq(spaces.id, spaceId), eq(blocks.blockedId, userId)))
    .get();
  if (!blocked) return false;
  await db
    .delete(joinRequests)
    .where(and(eq(joinRequests.spaceId, spaceId), eq(joinRequests.userId, userId)));
  return true;
}

/** Takes a person's waiting request for a space away, and tells the owner's devices if there was one. */
async function clearRequest(env: Env, spaceId: string, userId: string) {
  const gone = await drizzle(env.DB)
    .delete(joinRequests)
    .where(and(eq(joinRequests.spaceId, spaceId), eq(joinRequests.userId, userId)))
    .returning();
  if (gone.length) await tellOwner(env, spaceId);
}

/**
 * Takes a person's request away when the room says they are in the space already (a request made while an
 * approval ran). Only the room counts: a list row alone may be what an approval that failed left behind, and
 * then the request is the owner's only way to go on. A room that can't be asked changes nothing.
 */
async function dropIfMember(env: Env, spaceId: string, userId: string): Promise<boolean> {
  try {
    if (!(await room(env, spaceId).isMember(userId))) return false;
    // The list first: without its row the space wouldn't open for them, and the request would be gone.
    await syncList(env, spaceId, userId);
    await clearRequest(env, spaceId, userId);
    return true;
  } catch {
    return false;
  }
}

/** Owner only: who's asking to join. */
app.get("/spaces/:id/requests", async (c) => {
  const spaceId = c.req.param("id");
  if ((await roleIn(c.env, spaceId, c.get("userId"))) !== "owner")
    return c.json(err("not_found", "Space not found."), 404);
  // Expired requests go for good.
  await drizzle(c.env.DB)
    .delete(joinRequests)
    .where(and(eq(joinRequests.spaceId, spaceId), lt(joinRequests.createdAt, weekAgo())));
  const requests = await drizzle(c.env.DB)
    .select({
      userId: joinRequests.userId,
      // What they're called now, not when they asked. A person whose account is gone has no request.
      name: joinRequests.name,
      currentName: user.name,
      note: joinRequests.note,
      createdAt: joinRequests.createdAt,
      mutualSpaceId: joinRequests.mutualSpaceId,
      mutualName: spaces.name,
      mutualPurpose: spaces.purpose,
      mutualArchived: spaces.archived,
    })
    .from(joinRequests)
    .innerJoin(user, eq(user.id, joinRequests.userId))
    .leftJoin(spaces, eq(spaces.id, joinRequests.mutualSpaceId))
    .where(and(eq(joinRequests.spaceId, spaceId), gt(joinRequests.createdAt, weekAgo())))
    .orderBy(joinRequests.createdAt)
    .all();
  return c.json({
    requests: requests.map(
      ({ mutualSpaceId, mutualName, mutualPurpose, mutualArchived, currentName, ...r }) => ({
        ...r,
        name: shownName(currentName, r.name),
        mutual:
          mutualSpaceId && mutualName && !mutualArchived
            ? { spaceId: mutualSpaceId, name: mutualName, purpose: mutualPurpose ?? "" }
            : null,
      }),
    ),
  });
});

/** The name to show for a request: what they're called now, or what they gave when they asked if that's blank. */
const shownName = (current: string | null | undefined, asked: string) => current?.trim() || asked;

/**
 * Makes the list say what the room says about one person: a supporter row when they're in the room, none
 * when they're not. Two requests can cross (an approval and a removal), and whichever finishes last calls
 * this, so the last word is the room's. It checks the room again after writing and goes round at most
 * three times, so it can't loop. An account that is going away is erased from the room instead.
 */
async function syncList(env: Env, spaceId: string, userId: string) {
  const db = drizzle(env.DB);
  const theirs = and(eq(memberships.spaceId, spaceId), eq(memberships.userId, userId));
  for (let round = 0; round < 3; round++) {
    const inRoom = await room(env, spaceId).isMember(userId);
    if (!inRoom) {
      await db.delete(memberships).where(and(theirs, eq(memberships.role, "supporter")));
    } else if (await accountGoing(env, userId)) {
      await room(env, spaceId).eraseMember(userId);
      await db.delete(memberships).where(and(theirs, eq(memberships.role, "supporter")));
    } else {
      await db
        .insert(memberships)
        .values({ spaceId, userId, role: "supporter", joinedAt: new Date() })
        .onConflictDoNothing()
        .catch(async (e) => {
          // Only if their account or the space is really gone. A passing database error is let through.
          const spaceGone = !(await db
            .select({ id: spaces.id })
            .from(spaces)
            .where(eq(spaces.id, spaceId))
            .get());
          if (!spaceGone && !(await accountGoing(env, userId))) throw e;
        });
    }
    if ((await room(env, spaceId).isMember(userId)) === inRoom) return;
  }
}

/**
 * Add someone to a space as a supporter, safely against account deletion running at the same moment: if
 * their account (or, given `ownerId`, the owner's) started going away meanwhile, the join is undone so
 * nothing of theirs stays behind. True when they're in. `deliberate` is the owner of the space letting
 * them in right now (approving their request): it clears an earlier removal. Anything else (a repair,
 * or a join the owner agreed to earlier) is turned away if the owner removed them.
 */
async function joinAsSupporter(
  env: Env,
  spaceId: string,
  userId: string,
  name: string,
  options: { ownerId?: string; deliberate?: boolean } = {},
) {
  const joined = await joinSteps(env, spaceId, userId, name, options);
  // Whatever else crossed this join (a removal, a Leave on another device), the list follows the room.
  await syncList(env, spaceId, userId);
  return joined;
}

async function joinSteps(
  env: Env,
  spaceId: string,
  userId: string,
  name: string,
  options: { ownerId?: string; deliberate?: boolean },
) {
  const db = drizzle(env.DB);
  // Comes first, so a removal that lands while this finishes is the later word and wins below.
  if (options.deliberate) await room(env, spaceId).allowBack(userId);
  try {
    await db
      .insert(memberships)
      .values({ spaceId, userId, role: "supporter", joinedAt: new Date() })
      .onConflictDoNothing();
  } catch (e) {
    // Only when their account or the space is really gone. Any other database error is let through, so
    // an approval that hit one is put back for another try instead of being lost.
    const spaceGone = !(await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.id, spaceId)).get());
    if (spaceGone || (await accountGoing(env, userId))) return false;
    throw e;
  }
  if (!(await room(env, spaceId).addMember({ userId, role: "supporter", name }))) {
    // Removed by the owner: the list must agree with the room. The room still holds what they made, so
    // a record that points to it stays, for deleting their account later.
    await db.insert(pastMemberships).values({ spaceId, userId, leftAt: new Date() }).onConflictDoNothing();
    await db.delete(memberships).where(and(eq(memberships.spaceId, spaceId), eq(memberships.userId, userId)));
    return false;
  }
  const spaceGone = !(await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.id, spaceId)).get());
  if (
    spaceGone ||
    (await accountGoing(env, userId)) ||
    (options.ownerId !== undefined && (await accountGoing(env, options.ownerId)))
  ) {
    await room(env, spaceId).eraseMember(userId);
    await db.delete(memberships).where(and(eq(memberships.spaceId, spaceId), eq(memberships.userId, userId)));
    return false;
  }
  return true;
}

/** Owner only: let someone in as a supporter, or turn them down. Answering twice changes nothing. */
app.post("/spaces/:id/requests/:userId/:answer{approve|decline}", async (c) => {
  const spaceId = c.req.param("id");
  if ((await roleIn(c.env, spaceId, c.get("userId"))) !== "owner")
    return c.json(err("not_found", "Space not found."), 404);
  const db = drizzle(c.env.DB);
  const options = z
    .object({ supportBack: z.boolean().optional() })
    .catch({})
    .parse(await c.req.json().catch(() => ({})));
  const who = and(eq(joinRequests.spaceId, spaceId), eq(joinRequests.userId, c.req.param("userId")));
  const target = c.req.param("userId");
  // Before the request is taken, so it is still there once the space is back. Declining still works.
  if (c.req.param("answer") === "approve" && (await isArchived(c.env, spaceId)))
    return c.json(CLOSED_TO_PEOPLE, 409);
  // Read before taking the request, so a failed read can't cost the owner the request.
  const current = await db.select({ name: user.name }).from(user).where(eq(user.id, target)).get();
  // Approving: the person is noted as a past member first, so that in the moment between taking the request
  // and writing their supporter row an owner's removal still finds them (and wins). Only when the approval
  // can go ahead, because the row lets everyone in the space block them. A row for an account that is gone is
  // just skipped.
  if (
    c.req.param("answer") === "approve" &&
    (await db
      .select({ id: joinRequests.userId })
      .from(joinRequests)
      .where(and(who, gt(joinRequests.createdAt, weekAgo())))
      .get()) &&
    // Can't tell: go on without the row.
    !(await deletingNow(c.env, target).catch(() => true))
  )
    await db
      .insert(pastMemberships)
      .values({ spaceId, userId: target, leftAt: new Date() })
      .onConflictDoNothing()
      .catch(() => undefined);
  // Taking the request is the claim: of two answers at once, only the one that gets it acts. A later answer
  // to a request that is already gone changes nothing, so a person approved a moment ago is never removed
  // by a decline that crossed with it.
  const [request] = await db.delete(joinRequests).where(who).returning();
  if (request) await tellOwner(c.env, spaceId);
  if (!request) {
    if (c.req.param("answer") === "approve") return c.json({ ok: true });
    // A decline of a request that is gone never removes anyone. If the person is in the space or has a list
    // row, another answer may be under way (or was cut off), so say so instead of "OK".
    const seen = await Promise.all([
      room(c.env, spaceId).isMember(target),
      db
        .select({ id: memberships.userId })
        .from(memberships)
        .where(and(eq(memberships.spaceId, spaceId), eq(memberships.userId, target)))
        .get(),
    ]).catch(() => null);
    if (!seen)
      return c.json(err("unavailable", "Couldn't check the space just now. Try again in a moment."), 503);
    if (!seen[0] && !seen[1]) return c.json({ ok: true });
    // A row the room doesn't back goes, so trying again can settle it. An approval still running writes its own.
    if (!seen[0]) await syncList(c.env, spaceId, target).catch(() => undefined);
    await tellOwner(c.env, spaceId).catch(() => undefined);
    return c.json(
      err(
        "conflict",
        "They're already in the space, or another answer is still being saved. Look again in a moment, or remove them from the members list.",
      ),
      409,
    );
  }
  // The request goes back so the owner can answer again. A few quick tries, since this is the only copy.
  // Someone the owner has blocked since is not brought back.
  const putBack = async () => {
    for (let i = 0; i < 3; i++) {
      try {
        await db.insert(joinRequests).values(request).onConflictDoNothing();
        if (!(await dropIfBlocked(c.env, spaceId, request.userId).catch(() => false)))
          await tellOwner(c.env, spaceId);
        return true;
      } catch {
        // Try again.
      }
    }
    return false;
  };
  if (request.createdAt < weekAgo() && c.req.param("answer") === "approve") {
    // Too old to let in. A list row the room doesn't back goes, but nobody is taken out of the room.
    await syncList(c.env, spaceId, target).catch(() => undefined);
    return c.json({ ok: true });
  }
  if (c.req.param("answer") === "decline") {
    // Answers OK only once the person is known to be out of the space. Whatever an earlier approval left
    // behind (a list row, or a place in the room) is taken away now, or the request stays and the owner
    // tries again.
    if (await keepOut(c.env, spaceId, target, c.get("userId")).catch(() => false))
      return c.json({ ok: true });
    if (await putBack())
      return c.json(err("unavailable", "Couldn't save your answer just now. Try again in a moment."), 503);
    // Not back. If the account is known to be gone there is nothing to keep (the request needs it).
    if (!(await accountExists(c.env, request.userId).catch(() => true))) return c.json({ ok: true });
    return c.json(
      err(
        "unavailable",
        "Couldn't save your answer just now, and this request may have been lost. Ask them to ask again.",
      ),
      503,
    );
  }
  const userId = request.userId;
  // Let in under the name they have now, which is what the owner was shown.
  const name = shownName(current?.name, request.name);
  const deleting = err(
    "account_deleting",
    "They're deleting their account, so they can't be let in now. If they stay, try again in 15 minutes.",
  );
  let refused = false;
  let archived = false;
  try {
    if (await deletingNow(c.env, userId)) refused = true;
    else if (!(await joinAsSupporter(c.env, spaceId, userId, name, { deliberate: true }))) {
      // Turned away by a removal, the account going away, or the space being archived just now. Only the
      // last two keep the request.
      if (await deletingNow(c.env, userId)) refused = true;
      else if (await isArchived(c.env, spaceId)) archived = true;
      else return c.json({ ok: true });
    }
  } catch {
    // The space couldn't be reached. Every step above is safe to repeat. The request goes back first, then
    // the account is looked at: a failed look never costs the request.
    const back = await putBack();
    if (back)
      return (await deletingNow(c.env, userId).catch(() => false))
        ? c.json(deleting, 409)
        : c.json(err("unavailable", "Couldn't reach the space just now. Try approving again."), 503);
    // Not back. If the account is known to be gone there is nothing to keep (the request needs it).
    if (!(await accountExists(c.env, userId).catch(() => true))) return c.json({ ok: true });
    return c.json(
      err(
        "unavailable",
        "Couldn't reach the space just now, and this request may have been lost. Ask them to ask again.",
      ),
      503,
    );
  }
  if (refused || archived) {
    if (await putBack()) return c.json(archived ? CLOSED_TO_PEOPLE : deleting, 409);
    return c.json(err("unavailable", "Couldn't keep this request just now. Ask them to ask again."), 503);
  }
  // They're in. A request they made again while this ran has nothing left to ask for (unless they left since).
  await dropIfMember(c.env, spaceId, userId);
  // "Support each other": they suggested one of their spaces, so the owner joins it as a supporter. Only
  // while they still own it, and not if either has blocked the other (sharing a space is a given here).
  // Not deliberate: if they removed the owner from it after offering, that removal stands. They are in
  // already, so if this part fails the request stays answered and the answer says it was skipped.
  const me = c.get("userId");
  const back = request.mutualSpaceId;
  if (
    options.supportBack &&
    back &&
    (await roleIn(c.env, back, userId)) === "owner" &&
    (await shareASpace(c.env, me, userId))
  ) {
    try {
      // If it worked, the owner's own request to join that space has nothing left to ask for.
      if (await joinAsSupporter(c.env, back, me, c.get("userName"), { ownerId: userId }))
        await dropIfMember(c.env, back, me);
      // The space they offered was archived since, so it takes nobody.
      else if (await isArchived(c.env, back)) return c.json({ ok: true, supportBackJoined: false });
    } catch {
      // The list follows the room. If the room can't be asked, the row goes, so the owner isn't left with a
      // space that may not open. The room may have taken them in and only its answer got lost, so a past
      // membership is recorded first: deleting their account then still reaches that room.
      await syncList(c.env, back, me).catch(async () => {
        await db
          .insert(pastMemberships)
          .values({ spaceId: back, userId: me, leftAt: new Date() })
          .onConflictDoNothing();
        await db
          .delete(memberships)
          .where(
            and(eq(memberships.spaceId, back), eq(memberships.userId, me), eq(memberships.role, "supporter")),
          );
      });
      return c.json({ ok: true, supportBackJoined: false });
    }
  }
  return c.json({ ok: true });
});

/** Owner only: stop every invite link made so far. People who already asked stay in the list. */
app.post("/spaces/:id/invites/reset", async (c) => {
  const spaceId = c.req.param("id");
  if ((await roleIn(c.env, spaceId, c.get("userId"))) !== "owner")
    return c.json(err("not_found", "Space not found."), 404);
  // Expired, not deleted: a member who opens an old link still finds their space, and a stranger gets the
  // same answer as for any dead link.
  await drizzle(c.env.DB)
    .update(invites)
    .set({ expiresAt: new Date() })
    .where(and(eq(invites.spaceId, spaceId), gt(invites.expiresAt, new Date())));
  return c.json({ ok: true });
});

/** Whether someone is in a space, was, or is waiting to join it (an approval may be finishing). */
async function knownToSpace(env: Env, spaceId: string, userId: string): Promise<boolean> {
  if (await room(env, spaceId).isMember(userId)) return true;
  const db = drizzle(env.DB);
  const rows = await Promise.all([
    db
      .select({ id: memberships.userId })
      .from(memberships)
      .where(and(eq(memberships.spaceId, spaceId), eq(memberships.userId, userId)))
      .get(),
    db
      .select({ id: pastMemberships.userId })
      .from(pastMemberships)
      .where(and(eq(pastMemberships.spaceId, spaceId), eq(pastMemberships.userId, userId)))
      .get(),
    db
      .select({ id: joinRequests.userId })
      .from(joinRequests)
      .where(and(eq(joinRequests.spaceId, spaceId), eq(joinRequests.userId, userId)))
      .get(),
  ]);
  return rows.some(Boolean);
}

/**
 * Takes someone out of a space (they leave, or the owner removes them). Recorded first, so deleting their
 * account later still reaches this room. The past-membership row is never undone: a spare one only sends
 * account deletion to a room that has nothing of theirs, which does nothing.
 */
async function removeFromSpace(env: Env, spaceId: string, target: string, actorId: string) {
  const db = drizzle(env.DB);
  await db
    .insert(pastMemberships)
    .values({ spaceId, userId: target, leftAt: new Date() })
    .onConflictDoNothing();
  const result = await room(env, spaceId).removeMember(target, actorId);
  if (!result.ok) return result;
  await db
    .delete(memberships)
    .where(
      and(
        eq(memberships.spaceId, spaceId),
        eq(memberships.userId, target),
        eq(memberships.role, "supporter"),
      ),
    );
  await endForLeaver(env, spaceId, target);
  // An approval may have finished while this ran, or another removal: the list follows the room.
  await syncList(env, spaceId, target);
  // Their account may have been erased from this room already, so the removal just noted them again. Wipe
  // it, so nothing of a person who is going away stays in the space.
  if (await accountGoing(env, target)) await room(env, spaceId).eraseMember(target);
  return result;
}

/**
 * Makes sure someone whose request the owner just turned down is not in the space: not in the room, no list
 * row. Someone in the room, or with a leftover list row, goes out through the owner's removal. True only
 * when both are checked afterwards. Throws or returns false when that can't be
 * made sure of (the room can't be reached, say), and the caller then keeps the request.
 */
async function keepOut(env: Env, spaceId: string, userId: string, ownerId: string): Promise<boolean> {
  const hasRow = () =>
    drizzle(env.DB)
      .select({ id: memberships.userId })
      .from(memberships)
      .where(and(eq(memberships.spaceId, spaceId), eq(memberships.userId, userId)))
      .get();
  // In the room, or with a leftover list row: the owner's removal, so the room also refuses a join that is
  // already on its way (a link repair) and only a later approval lets them back. Someone with neither is
  // left alone, so an ordinary decline writes nothing.
  if ((await room(env, spaceId).isMember(userId)) || (await hasRow()))
    if (!(await removeFromSpace(env, spaceId, userId, ownerId)).ok) return false;
  return !(await hasRow()) && !(await room(env, spaceId).isMember(userId));
}

/** Leave a space (your own ID), or as its owner remove someone from it. */
app.post("/spaces/:id/members/:userId/remove", async (c) => {
  const spaceId = c.req.param("id");
  const target = c.req.param("userId");
  if (!(await isMember(c.env, spaceId, c.get("userId"))))
    return c.json(err("not_found", "Space not found."), 404);
  // A supporter naming someone else gets the room's own answer (409 for a member, "ok" otherwise, the same
  // for an ID with no account) and nothing is written, so it can't leave a tie behind.
  if (target !== c.get("userId") && (await roleIn(c.env, spaceId, c.get("userId"))) !== "owner") {
    const refused = await room(c.env, spaceId).removeMember(target, c.get("userId"));
    return refused.ok ? c.json({ ok: true }) : c.json(err("rejected", refused.reason), 409);
  }
  // Someone with no tie to this space (not in it, never was, not waiting to join) is never written down,
  // and the owner is told "not found".
  if (!(await knownToSpace(c.env, spaceId, target)))
    return c.json(err("not_found", "That person isn't in this space."), 404);
  const result = await removeFromSpace(c.env, spaceId, target, c.get("userId"));
  if (!result.ok) {
    // A refused Leave still gives a stale list row a way out. Never for an owner, who can't leave.
    if (target === c.get("userId") && (await roleIn(c.env, spaceId, target)) === "supporter")
      await syncList(c.env, spaceId, target).catch(() => undefined);
    return c.json(err("rejected", result.reason), 409);
  }
  return c.json({ ok: true });
});

app.get("/me/blocks", async (c) => {
  const rows = await drizzle(c.env.DB)
    .select({ userId: blocks.blockedId, name: user.name })
    .from(blocks)
    .innerJoin(user, eq(user.id, blocks.blockedId))
    .where(eq(blocks.blockerId, c.get("userId")))
    .all();
  return c.json({ blocks: rows });
});

/** Owners only: show a space on Discover, or take it off. */
app.post("/spaces/:id/listing", async (c) => {
  const body = z.object({ on: z.boolean() }).safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json(err("invalid", "Say whether to show it."), 400);
  const spaceId = c.req.param("id");
  if ((await roleIn(c.env, spaceId, c.get("userId"))) !== "owner")
    return c.json(err("not_found", "Space not found."), 404);
  const result = await room(c.env, spaceId).setListed(body.data.on, c.get("userId"));
  if (!result.ok) return c.json(err("rejected", result.reason), 409);
  return c.json({ ok: true });
});

/** Spaces others chose to show, minus your own, ones you're in, and anyone blocked either way. */
app.get("/discover", async (c) => {
  const me = c.get("userId");
  const db = drizzle(c.env.DB);
  const mine = db.select({ id: memberships.spaceId }).from(memberships).where(eq(memberships.userId, me));
  // A list row can outlive a removal (the update after it failed). Where the space says they're not in it,
  // the row is stale: it is dropped and they may ask again here. Only listed spaces they hold a row for are
  // asked. If a space can't be reached the row is believed, so nobody is shown a space they may be in.
  const held = await db
    .select({ spaceId: listings.spaceId })
    .from(listings)
    .innerJoin(memberships, and(eq(memberships.spaceId, listings.spaceId), eq(memberships.userId, me)))
    .where(eq(memberships.role, "supporter"))
    .limit(50)
    .all();
  const stale: string[] = [];
  const checked = await Promise.all(
    held.map(async ({ spaceId }) => ({ spaceId, in: await inSpace(c.env, spaceId, me) })),
  );
  for (const { spaceId, in: inside } of checked) if (!inside) stale.push(spaceId);
  const blockedByMe = db.select({ id: blocks.blockedId }).from(blocks).where(eq(blocks.blockerId, me));
  const blockingMe = db.select({ id: blocks.blockerId }).from(blocks).where(eq(blocks.blockedId, me));
  // Wildcards are dropped rather than escaped (SQLite's LIKE has no default escape character).
  const q = (c.req.query("q") ?? "").replace(/[%_]/g, "").trim().slice(0, 60);
  const filters = [
    stale.length
      ? or(notInArray(listings.spaceId, mine), inArray(listings.spaceId, stale))!
      : notInArray(listings.spaceId, mine),
    notInArray(listings.ownerId, blockedByMe),
    notInArray(listings.ownerId, blockingMe),
  ];
  if (q) filters.push(or(like(listings.name, `%${q}%`), like(listings.purpose, `%${q}%`))!);
  const rows = await db
    .select()
    .from(listings)
    .where(and(...filters))
    .orderBy(desc(listings.updatedAt))
    .limit(50)
    .all();
  const asked = await db
    .select({ spaceId: joinRequests.spaceId })
    .from(joinRequests)
    .where(and(eq(joinRequests.userId, me), gt(joinRequests.createdAt, weekAgo())))
    .all();
  const pending = new Set(asked.map((a) => a.spaceId));
  return c.json({
    listings: rows.map(({ ownerId: _, updatedAt, goals, symbol, ...r }) => ({
      ...r,
      symbol: symbolFromText(symbol),
      goals: JSON.parse(goals) as { title: string; kind: string }[],
      updatedAt: updatedAt.toISOString(),
      asked: pending.has(r.spaceId),
    })),
  });
});

const OFFERS_PER_DAY = 10;

/** Offer to support a listed space. It becomes a request with your note; the owner decides. */
app.post("/discover/:spaceId/offer", async (c) => {
  const body = z
    .object({
      note: z.string().trim().max(280).optional(),
      mutualSpaceId: z.string().min(1).max(64).optional(),
    })
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json(err("invalid", "Keep your note under 280 characters."), 400);
  const me = c.get("userId");
  const spaceId = c.req.param("spaceId");
  const db = drizzle(c.env.DB);
  const listing = await db.select().from(listings).where(eq(listings.spaceId, spaceId)).get();
  if (!listing) return c.json(err("not_found", "That space isn't on Discover any more."), 404);
  const iBlocked = await db
    .select({ id: blocks.blockedId })
    .from(blocks)
    .where(and(eq(blocks.blockerId, me), eq(blocks.blockedId, listing.ownerId)))
    .get();
  if (iBlocked) return c.json(err("not_found", "That space isn't on Discover any more."), 404);
  if (await inSpace(c.env, spaceId, me)) return c.json({ status: "member" });
  // Its card comes off Discover when it is archived. This covers the moment before it does.
  if (await isArchived(c.env, spaceId))
    return c.json(err("not_found", "That space isn't on Discover any more."), 404);
  const mutualSpaceId = body.data.mutualSpaceId ?? null;
  if (mutualSpaceId && (await roleIn(c.env, mutualSpaceId, me)) !== "owner")
    return c.json(err("invalid", "You can only suggest a space you own."), 400);
  if (mutualSpaceId && (await isArchived(c.env, mutualSpaceId)))
    return c.json(err("invalid", "That space is archived, so you can't suggest it."), 400);
  // Every offer counts, answered or not, repeated or not, and whether or not the owner blocked them, so the
  // limit says nothing about a block. The limit is the insert's own condition, so offers arriving together
  // can't pass it, and a refused offer has changed nothing yet. If a later step fails, this one stays
  // counted. Rows over a day old are cleared here, since nothing else runs on a timer.
  const now = Date.now();
  await c.env.DB.prepare("DELETE FROM offers WHERE created_at <= ?")
    .bind(now - DAY_MS)
    .run();
  const counted = await c.env.DB.prepare(
    `INSERT INTO offers (user_id, created_at)
     SELECT ?, ? WHERE (SELECT count(*) FROM offers WHERE user_id = ? AND created_at > ?) < ?`,
  )
    .bind(me, now, me, now - DAY_MS, OFFERS_PER_DAY)
    .run();
  if (!counted.meta.changes)
    return c.json(
      err("too_many_requests", "You've offered a lot of support today. Try again tomorrow."),
      429,
    );
  // Someone the owner blocked gets the same answer, but the offer goes nowhere.
  const blocked = await db
    .select({ id: blocks.blockedId })
    .from(blocks)
    .where(and(eq(blocks.blockerId, listing.ownerId), eq(blocks.blockedId, me)))
    .get();
  if (!blocked) {
    // They own the suggested space, so offering it is them agreeing to let the listing's owner in. An
    // earlier removal of that person from it is cleared now. A removal after this stands.
    if (mutualSpaceId) await room(c.env, mutualSpaceId).allowBack(listing.ownerId);
    const row = {
      spaceId,
      userId: me,
      name: c.get("userName"),
      note: body.data.note || "",
      mutualSpaceId,
      createdAt: new Date(),
    };
    await db
      .insert(joinRequests)
      .values(row)
      .onConflictDoUpdate({
        target: [joinRequests.spaceId, joinRequests.userId],
        set: { note: row.note, mutualSpaceId: row.mutualSpaceId, createdAt: row.createdAt },
      });
    if (!(await dropIfBlocked(c.env, spaceId, me))) {
      if (await dropIfMember(c.env, spaceId, me)) return c.json({ status: "member" });
      // After the answer, as for a request by link.
      c.executionCtx.waitUntil(tellOwner(c.env, spaceId, true));
    }
  }
  return c.json({ status: "requested" });
});

/** Block someone you share a space with. Their messages and reactions are hidden from you. */
app.post("/me/blocks", async (c) => {
  const body = z
    .object({ userId: z.string().min(1).max(64) })
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json(err("invalid", "Pick someone to block."), 400);
  const me = c.get("userId");
  if (body.data.userId === me) return c.json(err("invalid", "You can't block yourself."), 400);
  const db = drizzle(c.env.DB);
  // Only people you share or shared a space with, or who asked to join one of yours. Anyone else gets the
  // answer an ID that doesn't exist gets, so this can't be used to find out who has an account.
  const exists = await db.select({ id: user.id }).from(user).where(eq(user.id, body.data.userId)).get();
  if (!exists || !(await mayBlock(c.env, me, body.data.userId)))
    return c.json(err("not_found", "That person isn't on Buildpair any more."), 404);
  await db
    .insert(blocks)
    .values({ blockerId: me, blockedId: body.data.userId, createdAt: new Date() })
    .onConflictDoNothing();
  // Compliments between you go, both ways.
  await db
    .delete(compliments)
    .where(
      or(
        and(eq(compliments.fromId, me), eq(compliments.toId, body.data.userId)),
        and(eq(compliments.fromId, body.data.userId), eq(compliments.toId, me)),
      ),
    );
  // Any request they have waiting on your spaces goes too.
  const mine = db.select({ id: spaces.id }).from(spaces).where(eq(spaces.ownerId, me));
  await db
    .delete(joinRequests)
    .where(and(eq(joinRequests.userId, body.data.userId), inArray(joinRequests.spaceId, mine)));
  await endBlocked(c.env, me, body.data.userId);
  return c.json({ ok: true });
});

/** ?1 is the person blocking, ?2 the other, ?3 the oldest an open invitation can be. Exported so a test can check that it reads no table whole. */
export const MAY_BLOCK = `WITH ties AS (
     SELECT space_id, user_id FROM memberships WHERE user_id IN (?1, ?2)
     UNION SELECT space_id, user_id FROM past_memberships WHERE user_id IN (?1, ?2)
   )
   SELECT 1 AS ok WHERE
     EXISTS (SELECT 1 FROM ties a JOIN ties b ON b.space_id = a.space_id WHERE a.user_id = ?1 AND b.user_id = ?2)
     OR EXISTS (SELECT 1 FROM memberships o JOIN join_requests r ON r.space_id = o.space_id AND r.user_id = ?2 WHERE o.user_id = ?1 AND o.role = 'owner')
     OR EXISTS (SELECT 1 FROM listings WHERE owner_id = ?2)
     OR EXISTS (SELECT 1 FROM invitations WHERE user_id = ?1 AND inviter_id = ?2 AND created_at > ?3)
     OR EXISTS (SELECT 1 FROM blocks WHERE blocker_id = ?1 AND blocked_id = ?2)`;

/**
 * Whether `me` may block `them`: they share or once shared a space, they asked to join a space `me` owns, they own
 * a space listed in Discover (a listing is public, so this tells nobody anything new), an invitation of theirs
 * is open and reaches `me` (so someone who shares nothing with them can stop more), or `me` already blocked
 * them (so blocking again, a retry after a lost reply, works).
 */
async function mayBlock(env: Env, me: string, them: string): Promise<boolean> {
  const row = await env.DB.prepare(MAY_BLOCK).bind(me, them, weekAgo().getTime()).first();
  return Boolean(row);
}

app.post("/me/blocks/:userId/remove", async (c) => {
  await drizzle(c.env.DB)
    .delete(blocks)
    .where(and(eq(blocks.blockerId, c.get("userId")), eq(blocks.blockedId, c.req.param("userId"))));
  return c.json({ ok: true });
});

const REPORTS_PER_DAY = 20;

const Report = z.object({
  spaceId: z.string().min(1).max(64),
  userId: z.string().min(1).max(64),
  messageId: Ulid.optional(),
  reason: z.enum(["spam", "harassment", "inappropriate", "other"]),
  note: z.string().trim().max(1000).optional(),
});

/** Report someone you share a space with, or one of their messages. Stored, and emailed for review. */
app.post("/reports", async (c) => {
  const body = Report.safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json(err("invalid", "Say why you're reporting this."), 400);
  const me = c.get("userId");
  const { spaceId, userId, messageId, reason, note } = body.data;
  if (userId === me) return c.json(err("invalid", "You can't report yourself."), 400);
  const tooManyReports = () =>
    c.json(
      err("too_many_requests", "You've sent a lot of reports today. We're on them; try again tomorrow."),
      429,
    );
  if (!(await isMember(c.env, spaceId, me))) return c.json(err("not_found", "Space not found."), 404);
  if (!(await room(c.env, spaceId).knows(userId, me)))
    return c.json(err("not_found", "That person isn't in this space."), 404);
  const db = drizzle(c.env.DB);
  const today = await db
    .select({ n: count() })
    .from(reports)
    .where(and(eq(reports.reporterId, me), gt(reports.createdAt, new Date(Date.now() - DAY_MS))))
    .get();
  if ((today?.n ?? 0) >= REPORTS_PER_DAY) return tooManyReports();
  let reported: string | null = null;
  if (messageId) {
    const message = await room(c.env, spaceId).messageFor(messageId, me);
    if (!message || message.authorId !== userId)
      return c.json(err("not_found", "That message is gone, so it can't be reported."), 404);
    reported = message.body;
  } else {
    // A report of the person as a whole carries their nudge ending as it is now, which they can change later.
    const ending = await room(c.env, spaceId).endingOf(userId);
    if (ending) reported = `Nudge ending: ${ending}`;
  }
  const exists = await db.select({ id: user.id }).from(user).where(eq(user.id, userId)).get();
  if (!exists) return c.json(err("not_found", "That person isn't on Buildpair any more."), 404);
  // The same report again is kept, but not emailed again.
  const repeat = await db
    .select({ id: reports.id })
    .from(reports)
    .where(
      and(
        eq(reports.reporterId, me),
        eq(reports.targetId, userId),
        messageId ? eq(reports.messageId, messageId) : isNull(reports.messageId),
      ),
    )
    .get();
  const id = newId();
  // The limit is the insert's own condition, so reports arriving together can't pass it (the database runs
  // one statement at a time). Nothing is counted for a report that was refused before this point.
  const now = Date.now();
  const stored = await c.env.DB.prepare(
    `INSERT INTO reports (id, reporter_id, target_id, space_id, message_id, body, reason, note, created_at)
     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?
     WHERE (SELECT count(*) FROM reports WHERE reporter_id = ? AND created_at > ?) < ?`,
  )
    .bind(
      id,
      me,
      userId,
      spaceId,
      messageId ?? null,
      reported,
      reason,
      note || null,
      now,
      me,
      now - DAY_MS,
      REPORTS_PER_DAY,
    )
    .run();
  if (!stored.meta.changes) return tooManyReports();
  if (c.env.MODERATION_EMAIL && !repeat) {
    const text = [
      `Report ${id}`,
      `Reason: ${reason}`,
      `Reported person: ${userId}`,
      `Reported by: ${me}`,
      `Space: ${spaceId}`,
      messageId
        ? `Message ${messageId}:\n${reported}`
        : `No message, the person as a whole.${reported ? `\n${reported}` : ""}`,
      note ? `Note from the reporter:\n${note}` : "",
    ]
      .filter(Boolean)
      .join("\n\n");
    try {
      await sendEmail(c.env, { to: c.env.MODERATION_EMAIL, subject: `Buildpair report: ${reason}`, text });
    } catch {
      console.error("report email failed", { id });
    }
  }
  return c.json({ ok: true }, 201);
});

/** Whether two people are both in at least one space right now, and neither has blocked the other. */
async function shareASpace(env: Env, a: string, b: string): Promise<boolean> {
  const db = drizzle(env.DB);
  const blocked = await db
    .select({ id: blocks.blockerId })
    .from(blocks)
    .where(
      or(
        and(eq(blocks.blockerId, a), eq(blocks.blockedId, b)),
        and(eq(blocks.blockerId, b), eq(blocks.blockedId, a)),
      ),
    )
    .get();
  if (blocked) return false;
  const theirs = db.select({ id: memberships.spaceId }).from(memberships).where(eq(memberships.userId, b));
  const row = await db
    .select({ id: memberships.spaceId })
    .from(memberships)
    .where(and(eq(memberships.userId, a), inArray(memberships.spaceId, theirs)))
    .get();
  return Boolean(row);
}

const DAY_MS = 86_400_000;

/** Someone's profile, for themselves and for people who share a space with them. */
app.get("/people/:userId", async (c) => {
  const me = c.get("userId");
  const them = c.req.param("userId");
  if (them !== me && !(await shareASpace(c.env, me, them)))
    return c.json(err("not_found", "Profile not found."), 404);
  const db = drizzle(c.env.DB);
  const person = await db
    .select({ name: user.name, building: user.building })
    .from(user)
    .where(eq(user.id, them))
    .get();
  if (!person) return c.json(err("not_found", "Profile not found."), 404);
  const theirMemberships = await db
    .select({ spaceId: memberships.spaceId, role: memberships.role, joinedAt: memberships.joinedAt })
    .from(memberships)
    .where(eq(memberships.userId, them))
    .all();
  const owned = theirMemberships.filter((m) => m.role === "owner").map((m) => m.spaceId);
  const supporters = owned.length
    ? await db
        .selectDistinct({ userId: memberships.userId })
        .from(memberships)
        .where(and(inArray(memberships.spaceId, owned), eq(memberships.role, "supporter")))
        .all()
    : [];
  const stats = await db.select().from(profileStats).where(eq(profileStats.userId, them)).get();
  const goalsFinished = stats?.goalsFinished ?? 0;
  const supporting = theirMemberships.filter((m) => m.role === "supporter");
  const badges: string[] = [];
  if (goalsFinished >= 5) badges.push("finisher");
  if (supporting.some((m) => m.joinedAt.getTime() <= Date.now() - 28 * DAY_MS))
    badges.push("reliable_supporter");
  const given = await db
    .select({ tag: compliments.tag, n: count() })
    .from(compliments)
    .where(eq(compliments.toId, them))
    .groupBy(compliments.tag)
    .all();
  const mine = await db
    .select({ tag: compliments.tag })
    .from(compliments)
    .where(and(eq(compliments.fromId, me), eq(compliments.toId, them)))
    .all();
  return c.json({
    userId: them,
    name: person.name,
    building: person.building ?? "",
    stats: { supporting: supporting.length, supportedBy: supporters.length, goalsFinished },
    badges,
    compliments: given.map((g) => ({ tag: g.tag, count: g.n })),
    mine: mine.map((m) => m.tag),
  });
});

/**
 * Give someone you share a space with a compliment, or take yours back. Taking one back needs no shared space
 * (you may have stopped sharing, or one of you blocked the other), and answers the same whether or not the
 * person or the compliment exists, so it tells nobody whether an account exists.
 */
app.post("/people/:userId/compliments", async (c) => {
  const body = z
    .object({ tag: z.enum(COMPLIMENTS), on: z.boolean() })
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) return c.json(err("invalid", "Pick a compliment."), 400);
  const me = c.get("userId");
  const them = c.req.param("userId");
  if (them === me) return c.json(err("invalid", "Compliments are for other people."), 400);
  if (body.data.on && !(await shareASpace(c.env, me, them)))
    return c.json(err("not_found", "Profile not found."), 404);
  const db = drizzle(c.env.DB);
  const pair = and(
    eq(compliments.fromId, me),
    eq(compliments.toId, them),
    eq(compliments.tag, body.data.tag),
  );
  if (body.data.on)
    await db
      .insert(compliments)
      .values({ fromId: me, toId: them, tag: body.data.tag, createdAt: new Date() })
      .onConflictDoNothing();
  else await db.delete(compliments).where(pair);
  return c.json({ ok: true });
});

addInvitationRoutes(app, {
  room,
  inSpace,
  isArchived,
  joinAsSupporter,
  askToJoin,
  dropIfMember,
  closed: CLOSED_TO_PEOPLE,
});

app.onError((e, c) => {
  // The route as it is written in the code, never the address asked for.
  console.error(safeError(e), { method: c.req.method, route: routePath(c) });
  return c.json(err("server_error", "Something failed on our side. Try again in a moment."), 500);
});
