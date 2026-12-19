import { env, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import { createAuth, TEST_OTP } from "../src/auth";
import { PASSWORD, signIn } from "./helpers";

const BASE = "http://localhost:8787";
const ORIGIN = "http://localhost:8081";
const KNOWN_ROUTES = [
  "/account-info",
  "/callback/:id",
  "/change-email",
  "/change-password",
  "/delete-user",
  "/delete-user/callback",
  "/email-otp/change-email",
  "/email-otp/check-verification-otp",
  "/email-otp/request-email-change",
  "/email-otp/request-password-reset",
  "/email-otp/reset-password",
  "/email-otp/send-verification-otp",
  "/email-otp/verify-email",
  "/error",
  "/expo-authorization-proxy",
  "/forget-password/email-otp",
  "/get-access-token",
  "/get-session",
  "/link-social",
  "/list-accounts",
  "/list-sessions",
  "/ok",
  "/refresh-token",
  "/request-password-reset",
  "/reset-password",
  "/reset-password/:token",
  "/revoke-other-sessions",
  "/revoke-session",
  "/revoke-sessions",
  "/send-verification-email",
  "/sign-in/email",
  "/sign-in/email-otp",
  "/sign-in/social",
  "/sign-out",
  "/sign-up/email",
  "/unlink-account",
  "/update-session",
  "/update-user",
  "/verify-email",
  "/verify-password",
];
const WRONG = "definitely not the password";

// Every call comes from a new address, as someone using many addresses would, so only a limit on the
// account itself can stop them.
let n = 0;
const nextIp = () => `10.${(n >> 8) & 255}.${n++ & 255}.7`;

function send(path: string, body: unknown, extra: Record<string, string> = {}) {
  return SELF.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": nextIp(), ...extra },
    body: JSON.stringify(body),
  });
}
const signInAs = (email: string, password: string, cookie?: string) =>
  send("/api/auth/sign-in/email", { email, password }, cookie ? { cookie } : {});
/** What a browser or the phone app would send back from these answers. */
const cookiesOf = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
const deviceCookieOf = (res: Response) =>
  res.headers.getSetCookie().find((c) => c.startsWith("better-auth.device_")) ?? "";
const address = () => `maya-${newId()}@example.com`;

async function guessUntilStopped(email: string, tries = 12): Promise<Response[]> {
  const answers: Response[] = [];
  for (let i = 0; i < tries; i++) answers.push(await signInAs(email, WRONG));
  return answers;
}

describe("guessing one account's password from many addresses", () => {
  afterEach(() => vi.restoreAllMocks());

  // The simulated limit starts a new count on every full minute of the clock. A test that crosses one gets extra
  // tries, so wait for the next minute when little of this one is left.
  beforeEach(async () => {
    const left = 60_000 - (Date.now() % 60_000);
    if (left < 25_000) await new Promise((done) => setTimeout(done, left + 100));
  }, 40_000);

  it("stops, and then refuses even the right password for a while", async () => {
    const to = address();
    await signIn(to);
    const answers = await guessUntilStopped(to);
    expect(answers.slice(0, 5).map((r) => r.status)).toEqual([401, 401, 401, 401, 401]);
    const stopped = answers.find((r) => r.status === 429);
    expect(stopped).toBeDefined();
    expect(await stopped?.json()).toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: expect.stringContaining("Wait a minute"),
    });
    const right = await signInAs(to, PASSWORD);
    expect(right.status).toBe(429);
    expect(right.headers.getSetCookie()).toEqual([]);
  });

  it("answers the same for an address with no account, and limits it just as much", async () => {
    const known = address();
    await signIn(known);
    const unknown = address();
    const a = await guessUntilStopped(known);
    const b = await guessUntilStopped(unknown);
    expect(b.map((r) => r.status).indexOf(429)).toBe(a.map((r) => r.status).indexOf(429));
    expect(b.map((r) => r.status).indexOf(429)).toBeGreaterThan(0);
    const last = (rs: Response[]) =>
      rs
        .filter((r) => r.status === 429)
        .at(-1)
        ?.text();
    expect(await last(b)).toBe(await last(a));
  });

  it("counts capitals and spaces as the same address", async () => {
    const to = address();
    const variants = [to, to.toUpperCase(), ` ${to} `, to.replace("maya", "Maya")];
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++)
      statuses.push((await signInAs(variants[i % variants.length] as string, WRONG)).status);
    expect(statuses).toContain(429);
  });

  it("keeps the email out of the key, and uses one key for every spelling", async () => {
    const keys: string[] = [];
    const PASSWORD_LIMIT = {
      limit: async ({ key }: { key: string }) => {
        keys.push(key);
        return { success: true };
      },
    };
    const to = `Jordan.${newId()}@Example.com`;
    for (const email of [to, to.toLowerCase(), ` ${to} `]) {
      await app.fetch(
        new Request(`${BASE}/api/auth/sign-in/email`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN },
          body: JSON.stringify({ email, password: WRONG }),
        }),
        { ...env, PASSWORD_LIMIT },
      );
    }
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).not.toMatch(/jordan|example|@/i);
    // A different secret gives a different key, so the key can't be worked out from the email alone.
    const other: string[] = [];
    await app.fetch(
      new Request(`${BASE}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ email: to, password: WRONG }),
      }),
      {
        ...env,
        BETTER_AUTH_SECRET: "another-secret-0123456789abcdef0123456789",
        PASSWORD_LIMIT: {
          limit: async ({ key }: { key: string }) => {
            other.push(key);
            return { success: true };
          },
        },
      },
    );
    expect(other[0]).not.toBe(keys[0]);
  });

  it("still works where the limit isn't set up", async () => {
    const to = address();
    await signIn(to);
    const res = await app.fetch(
      new Request(`${BASE}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ email: to, password: PASSWORD }),
      }),
      { ...env, PASSWORD_LIMIT: undefined },
    );
    expect(res.status).toBe(200);
  });

  it("lets a device that has been in the account sign in while strangers are stopped, and after a reset", async () => {
    const to = address();
    const owner = await signIn(to);
    expect(owner.cookie).toContain("better-auth.device_");
    await guessUntilStopped(to);
    expect((await signInAs(to, PASSWORD)).status).toBe(429);
    // Someone signed in already is not affected.
    expect((await owner.get("/api/auth/get-session")).status).toBe(200);
    // The same device, with its cookie, counts on its own.
    expect((await signInAs(to, PASSWORD, owner.cookie)).status).toBe(200);
  });

  it("lets the owner reset by email on a new device while the attack goes on, and then sign in there", async () => {
    const to = address();
    await signIn(to);
    await guessUntilStopped(to);
    expect((await signInAs(to, PASSWORD)).status).toBe(429);
    const ask = await send("/api/auth/email-otp/request-password-reset", { email: to });
    expect(ask.status).toBe(200);
    const fresh = "a whole new password";
    const reset = await send("/api/auth/email-otp/reset-password", {
      email: to,
      otp: TEST_OTP,
      password: fresh,
    });
    expect(reset.status).toBe(200);
    const device = cookiesOf(reset);
    expect(device).toContain("better-auth.device_");
    // The stranger keeps going, and this device, without its cookie, would still be held off.
    expect((await guessUntilStopped(to)).map((r) => r.status)).toContain(429);
    expect((await signInAs(to, fresh)).status).toBe(429);
    expect((await signInAs(to, fresh, device)).status).toBe(200);
  });

  it("gives a device cookie only after a success, and signing out doesn't take it away", async () => {
    const to = address();
    const owner = await signIn(to);
    expect(deviceCookieOf(await signInAs(to, WRONG))).toBe("");
    const ok = await signInAs(to, PASSWORD, owner.cookie);
    const cookie = deviceCookieOf(ok);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=Lax/i);
    expect(cookie).toMatch(/Max-Age=\d+/i);
    expect(cookie.toLowerCase()).not.toContain(to.split("@")[0] as string);
    const out = await send("/api/auth/sign-out", {}, { cookie: cookiesOf(ok) });
    expect(out.headers.getSetCookie().join("\n")).not.toContain("better-auth.device_");
  });

  it("sets the cookie for the whole site on staging and production", async () => {
    const to = address();
    await signIn(to);
    const res = await app.fetch(
      new Request(`${BASE}/api/auth/sign-in/email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ email: to, password: PASSWORD }),
      }),
      { ...env, BETTER_AUTH_URL: "https://api.buildpair.app" },
    );
    const cookie = deviceCookieOf(res);
    expect(cookie).toMatch(/Domain=buildpair\.app/i);
    expect(cookie).toMatch(/Secure/i);
  });

  it("ignores a cookie from another account, a forged one, and one moved to another account's name", async () => {
    const victim = address();
    const owner = await signIn(victim);
    const other = await signIn(address());
    await guessUntilStopped(victim);
    expect((await signInAs(victim, PASSWORD, other.cookie)).status).toBe(429);
    const device = (c: string) => c.split("; ").find((x) => x.startsWith("better-auth.device_")) as string;
    const [name] = device(owner.cookie).split("=") as [string];
    const [, id, exp] = device(owner.cookie).match(/=([^.]+)\.(\d+)\./) as string[];
    // The victim's own cookie name, with another account's value, a made-up signature, or junk.
    const theirs = device(other.cookie).split("=")[1];
    expect((await signInAs(victim, PASSWORD, `${name}=${theirs}`)).status).toBe(429);
    expect((await signInAs(victim, PASSWORD, `${name}=${id}.${exp}.${"0".repeat(32)}`)).status).toBe(429);
    expect((await signInAs(victim, PASSWORD, `${name}=${id}.1.${"0".repeat(32)}`)).status).toBe(429);
    expect((await signInAs(victim, PASSWORD, `${name}=garbage`)).status).toBe(429);
    // And the real one still works.
    expect((await signInAs(victim, PASSWORD, owner.cookie)).status).toBe(200);
  });

  it("stops a device with a cookie after its own tries", async () => {
    const to = address();
    const owner = await signIn(to);
    const statuses: number[] = [];
    for (let i = 0; i < 12; i++) statuses.push((await signInAs(to, WRONG, owner.cookie)).status);
    expect(statuses).toContain(429);
    expect((await signInAs(to, PASSWORD, owner.cookie)).status).toBe(429);
    // Strangers' tries count somewhere else, so they are not stopped by this device's tries (and vice versa).
    expect((await signInAs(to, WRONG)).status).toBe(401);
  });

  it("refuses verify-password, which Better Auth would otherwise serve to a signed-in person", async () => {
    const me = await signIn(address());
    for (const path of [
      "/api/auth/verify-password",
      "/api/auth/verify-password/",
      "/api/auth//verify-password",
    ]) {
      const res = await me.post(path, { password: WRONG });
      expect(res.status, path).toBe(404);
    }
  });

  it("serves only the routes we have looked at, so a new one that checks a password is noticed", async () => {
    const api = createAuth(env).api as unknown as Record<string, { path?: string }>;
    const paths = Object.values(api)
      .map((e) => e.path)
      .filter(Boolean)
      .sort();
    // Password checks among them: /sign-in/email, /change-password and /delete-user (limited in app.ts),
    // and /verify-password (switched off in auth.ts). Anything new here needs the same look.
    expect(paths).toEqual(KNOWN_ROUTES);
  });

  it("doesn't touch the shared test account, which our checks sign in to several times in a row", async () => {
    for (let i = 0; i < 12; i++)
      expect((await signInAs(i % 2 ? "bagel" : "Bagel ", "bagel")).status).toBe(200);
  });

  it("can't be got around by another spelling of the route", async () => {
    const to = address();
    await signIn(to);
    await guessUntilStopped(to);
    const paths = [
      "/api/auth/sign-in/email/",
      "/api/auth//sign-in/email",
      "/api/auth/sign-in/%65mail",
      "/api/auth/sign-in/email?x=1",
      "/API/AUTH/sign-in/email",
      "/api/auth/sign-in/Email",
    ];
    for (const path of paths) {
      const res = await send(path, { email: to, password: PASSWORD });
      expect(res.status, path).not.toBe(200);
      expect(res.headers.getSetCookie(), path).toEqual([]);
    }
  });

  it("limits guesses at the current password through change-password and delete-user", async () => {
    for (const [path, body] of [
      ["/api/auth/change-password", { currentPassword: WRONG, newPassword: "another new password" }],
      ["/api/auth/delete-user", { password: WRONG }],
    ] as const) {
      const to = address();
      const me = await signIn(to);
      const statuses: number[] = [];
      for (let i = 0; i < 12; i++) statuses.push((await me.post(path, body)).status);
      expect(statuses, path).toContain(429);
      // The sign-in screen's own count is separate, so this doesn't lock the person out of signing in.
      expect((await signInAs(to, PASSWORD)).status, path).toBe(200);
    }
  });
});
