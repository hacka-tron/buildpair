import { env } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import * as auth from "../src/auth";
import { createAuth, TEST_OTP } from "../src/auth";
import * as email from "../src/email";
import { testLogin } from "../src/env";
import { PASSWORD, signIn } from "./helpers";

const ORIGIN = "http://localhost:8081";

// The device keeps the confirmation cookies it was given (one per address) and sends them back, as a browser or
// the phone app would.
const confirmCookies = new Map<string, string>();
async function post(path: string, body: unknown, overrides: Partial<typeof env> = {}, cookie = "") {
  const kept = [...confirmCookies].map(([name, value]) => `${name}=${value}`);
  const req = new Request(`http://localhost:8787${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      ...(cookie || kept.length ? { cookie: [cookie, ...kept].filter(Boolean).join("; ") } : {}),
    },
    body: JSON.stringify(body),
  });
  const res = await app.fetch(req, { ...env, ...overrides });
  for (const set of res.headers.getSetCookie()) {
    const [pair = ""] = set.split(";");
    if (pair.startsWith("better-auth.confirm_")) confirmCookies.set(...(pair.split("=") as [string, string]));
  }
  return res;
}

const address = () => `maya-${newId()}@example.com`;

describe("password sign-in", () => {
  afterEach(() => vi.restoreAllMocks());

  it("sends one email at sign-up, and the code from it signs you in", async () => {
    const send = vi.spyOn(email, "sendEmail");
    const to = address();
    const made = await post("/api/auth/sign-up/email", { name: "Maya", email: to, password: PASSWORD });
    expect(made.status).toBe(200);
    // Only the cookie that ties the code to this device. Nobody is signed in yet.
    const cookies = made.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(/^better-auth\.confirm_/);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[1].to).toBe(to.toLowerCase());
    const verified = await post("/api/auth/email-otp/verify-email", {
      email: to,
      otp: TEST_OTP,
      password: PASSWORD,
    });
    expect(verified.status).toBe(200);
    expect(verified.headers.getSetCookie().length).toBeGreaterThan(0);
  });

  it("signs in with a password and sends no email", async () => {
    const to = address();
    await signIn(to);
    const send = vi.spyOn(email, "sendEmail");
    const ok = await post("/api/auth/sign-in/email", { email: to, password: PASSWORD });
    expect(ok.status).toBe(200);
    expect(ok.headers.getSetCookie().length).toBeGreaterThan(0);
    const wrong = await post("/api/auth/sign-in/email", { email: to, password: "not the password" });
    expect(wrong.status).toBe(401);
    expect(send).not.toHaveBeenCalled();
  });

  it("won't sign in before the email is confirmed, and doesn't email again on its own", async () => {
    const to = address();
    await post("/api/auth/sign-up/email", { name: "Maya", email: to, password: PASSWORD });
    const send = vi.spyOn(email, "sendEmail");
    const res = await post("/api/auth/sign-in/email", { email: to, password: PASSWORD });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "EMAIL_NOT_VERIFIED" });
    expect(send).not.toHaveBeenCalled();
  });

  it("asks for at least 8 characters", async () => {
    const res = await post("/api/auth/sign-up/email", { name: "Maya", email: address(), password: "short" });
    expect(res.status).toBe(400);
  });

  it("no longer sends sign-in codes, and says to use a password", async () => {
    const to = address();
    await signIn(to);
    const send = vi.spyOn(email, "sendEmail");
    const res = await post("/api/auth/email-otp/send-verification-otp", { email: to, type: "sign-in" });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "USE_PASSWORD" });
    expect(send).not.toHaveBeenCalled();
  });

  it("won't email a confirmation code to an account that's already confirmed, so codes can't skip the password", async () => {
    const to = address();
    await signIn(to);
    const send = vi.spyOn(email, "sendEmail");
    await post("/api/auth/email-otp/send-verification-otp", { email: to, type: "email-verification" });
    // Nothing is sent, so the (random, in real use) code never reaches anyone.
    expect(send).not.toHaveBeenCalled();
  });

  it("sends a new confirmation code to an account that isn't confirmed yet", async () => {
    const to = address();
    await post("/api/auth/sign-up/email", { name: "Maya", email: to, password: PASSWORD });
    const send = vi.spyOn(email, "sendEmail");
    await post("/api/auth/email-otp/send-verification-otp", { email: to, type: "email-verification" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("lets whoever confirms the email set the password, so an earlier sign-up by someone else can't keep a way in", async () => {
    const to = address();
    await post("/api/auth/sign-up/email", { name: "Not Maya", email: to, password: "someone else's" });
    // Maya signs up later (nothing happens, the email is taken), then asks for a code and confirms.
    await post("/api/auth/sign-up/email", { name: "Maya", email: to, password: PASSWORD });
    await post("/api/auth/email-otp/send-verification-otp", { email: to, type: "email-verification" });
    const confirmed = await post("/api/auth/email-otp/verify-email", {
      email: to,
      otp: TEST_OTP,
      password: PASSWORD,
    });
    expect(confirmed.status).toBe(200);
    expect((await post("/api/auth/sign-in/email", { email: to, password: "someone else's" })).status).toBe(
      401,
    );
    expect((await post("/api/auth/sign-in/email", { email: to, password: PASSWORD })).status).toBe(200);
  });

  it("won't confirm an email without a password", async () => {
    const to = address();
    await post("/api/auth/sign-up/email", { name: "Maya", email: to, password: PASSWORD });
    const res = await post("/api/auth/email-otp/verify-email", { email: to, otp: TEST_OTP });
    expect(res.status).toBe(400);
    expect(res.headers.getSetCookie()).toEqual([]);
    const short = await post("/api/auth/email-otp/verify-email", {
      email: to,
      otp: TEST_OTP,
      password: "short",
    });
    expect(short.status).toBe(400);
  });

  it("refuses a password that's too short or too long without using up the code", async () => {
    const to = address();
    await post("/api/auth/sign-up/email", { name: "Maya", email: to, password: PASSWORD });
    for (const [password, code] of [
      ["short", "PASSWORD_TOO_SHORT"],
      ["x".repeat(129), "PASSWORD_TOO_LONG"],
    ] as const) {
      const res = await post("/api/auth/email-otp/verify-email", { email: to, otp: TEST_OTP, password });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code, message: expect.stringMatching(/characters/) });
      expect(res.headers.getSetCookie()).toEqual([]);
    }
    const edge = "x".repeat(128);
    const ok = await post("/api/auth/email-otp/verify-email", { email: to, otp: TEST_OTP, password: edge });
    expect(ok.status).toBe(200);
    expect((await post("/api/auth/sign-in/email", { email: to, password: edge })).status).toBe(200);
  });

  it("doesn't confirm the email when saving the password fails, and works when tried again", async () => {
    const to = address();
    await post("/api/auth/sign-up/email", { name: "Not Maya", email: to, password: "someone else's" });
    await env.DB.prepare(
      "CREATE TRIGGER IF NOT EXISTS no_password BEFORE UPDATE OF password ON account BEGIN SELECT RAISE(ABORT, 'down'); END",
    ).run();
    try {
      const failed = await post("/api/auth/email-otp/verify-email", {
        email: to,
        otp: TEST_OTP,
        password: PASSWORD,
      });
      expect(failed.status).toBe(500);
      expect(await failed.json()).toMatchObject({
        code: "PASSWORD_NOT_SAVED",
        message: expect.stringContaining("couldn't save your password"),
      });
      expect(failed.headers.getSetCookie()).toEqual([]);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS no_password").run();
    }
    // Still waiting to be confirmed, so the old password gets nobody in.
    const early = await post("/api/auth/sign-in/email", { email: to, password: "someone else's" });
    expect(early.status).toBe(403);
    expect(early.headers.getSetCookie()).toEqual([]);
    // The same code still works.
    const again = await post("/api/auth/email-otp/verify-email", {
      email: to,
      otp: TEST_OTP,
      password: PASSWORD,
    });
    expect(again.status).toBe(200);
    expect((await post("/api/auth/sign-in/email", { email: to, password: "someone else's" })).status).toBe(
      401,
    );
    expect((await post("/api/auth/sign-in/email", { email: to, password: PASSWORD })).status).toBe(200);
  });

  it("leaves a confirmed account's password alone when a second request with the same code loses the race", async () => {
    const to = address();
    await post("/api/auth/sign-up/email", { name: "Maya", email: to, password: "first password" });
    // Right after the code checks out, another request confirms the account (the first of two with the same code).
    // Hashing the new password is the step between the check and the read of the account.
    const real = auth.createAuth;
    let raced = false;
    vi.spyOn(auth, "createAuth").mockImplementation((e) => {
      const a = real(e);
      a.$context = a.$context.then((ctx) => {
        const hash = ctx.password.hash;
        ctx.password.hash = async (password) => {
          const hashed = await hash(password);
          await env.DB.prepare("UPDATE user SET email_verified = 1 WHERE email = ?")
            .bind(to.toLowerCase())
            .run();
          raced = true;
          return hashed;
        };
        return ctx;
      });
      return a;
    });
    const res = await post("/api/auth/email-otp/verify-email", {
      email: to,
      otp: TEST_OTP,
      password: PASSWORD,
    });
    vi.restoreAllMocks();
    expect(raced).toBe(true);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "INVALID_OTP", message: expect.any(String) });
    expect(res.headers.getSetCookie()).toEqual([]);
    expect((await post("/api/auth/sign-in/email", { email: to, password: "first password" })).status).toBe(
      200,
    );
    expect((await post("/api/auth/sign-in/email", { email: to, password: PASSWORD })).status).toBe(401);
  });

  it("says so in plain words, and logs no email, when checking the code hits a database failure", async () => {
    const to = address();
    await post("/api/auth/sign-up/email", { name: "Maya", email: to, password: PASSWORD });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await env.DB.prepare(
      "CREATE TRIGGER IF NOT EXISTS no_code BEFORE UPDATE ON verification BEGIN SELECT RAISE(ABORT, 'down'); END",
    ).run();
    let res: Response;
    try {
      res = await post("/api/auth/email-otp/verify-email", { email: to, otp: TEST_OTP, password: PASSWORD });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS no_code").run();
    }
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "OTP_CHECK_FAILED", message: expect.any(String) });
    expect(JSON.stringify(log.mock.calls)).not.toContain(to.toLowerCase());
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("says so in plain words, and logs no email, when using the code up hits a database failure", async () => {
    const to = address();
    await post("/api/auth/sign-up/email", { name: "Maya", email: to, password: PASSWORD });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await env.DB.prepare(
      "CREATE TRIGGER IF NOT EXISTS no_code BEFORE DELETE ON verification BEGIN SELECT RAISE(ABORT, 'down'); END",
    ).run();
    let res: Response;
    try {
      res = await post("/api/auth/email-otp/verify-email", { email: to, otp: TEST_OTP, password: PASSWORD });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS no_code").run();
    }
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ code: "PASSWORD_NOT_SAVED", message: expect.any(String) });
    expect(JSON.stringify(log.mock.calls)).not.toContain(to.toLowerCase());
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("says so in plain words, and logs no email, when looking up the account fails after the code checks out", async () => {
    const to = address();
    await post("/api/auth/sign-up/email", { name: "Maya", email: to, password: PASSWORD });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const real = auth.createAuth;
    vi.spyOn(auth, "createAuth").mockImplementation((e) => {
      const a = real(e);
      a.$context = a.$context.then((ctx) => {
        const lookup = ctx.internalAdapter.findUserByEmail;
        // Checking the code reads the user too; only the read that comes after it (with accounts) fails.
        ctx.internalAdapter.findUserByEmail = (async (
          email: string,
          options?: { includeAccounts: boolean },
        ) => {
          if (options?.includeAccounts) throw new Error(`database down for ${to.toLowerCase()}`);
          return lookup(email, options);
        }) as typeof lookup;
        return ctx;
      });
      return a;
    });
    const res = await post("/api/auth/email-otp/verify-email", {
      email: to,
      otp: TEST_OTP,
      password: PASSWORD,
    });
    vi.restoreAllMocks();
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({
      code: "PASSWORD_NOT_SAVED",
      message: expect.stringContaining("Try again in a moment"),
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain(to.toLowerCase());
    expect(res.headers.getSetCookie()).toEqual([]);
    // The code is still good.
    const again = await post("/api/auth/email-otp/verify-email", {
      email: to,
      otp: TEST_OTP,
      password: PASSWORD,
    });
    expect(again.status).toBe(200);
  });

  it("drops the unsent code when a confirmed account asks for one", async () => {
    const to = address();
    await signIn(to);
    await post("/api/auth/email-otp/send-verification-otp", { email: to, type: "email-verification" });
    const res = await post("/api/auth/email-otp/verify-email", {
      email: to,
      otp: TEST_OTP,
      password: PASSWORD,
    });
    expect(res.ok).toBe(false);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("won't make an account from a code", async () => {
    const res = await post("/api/auth/sign-in/email-otp", { email: address(), otp: TEST_OTP });
    expect(res.ok).toBe(false);
    expect(res.headers.getSetCookie()).toEqual([]);
  });

  it("resets a forgotten password with an emailed code", async () => {
    const to = address();
    await signIn(to);
    const send = vi.spyOn(email, "sendEmail");
    const asked = await post("/api/auth/email-otp/request-password-reset", { email: to });
    expect(asked.status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
    // The code works on the device that asked, which sends the cookie it was given back.
    const device = asked.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const fresh = "a whole new password";
    const reset = await post(
      "/api/auth/email-otp/reset-password",
      { email: to, otp: TEST_OTP, password: fresh },
      {},
      device,
    );
    expect(reset.status).toBe(200);
    expect((await post("/api/auth/sign-in/email", { email: to, password: PASSWORD })).status).toBe(401);
    expect((await post("/api/auth/sign-in/email", { email: to, password: fresh })).status).toBe(200);
  });
});

describe("shared test account", () => {
  afterEach(() => vi.restoreAllMocks());

  it("signs in by its bare name, every time", async () => {
    for (const name of ["bagel", "Bagel "]) {
      const res = await post("/api/auth/sign-in/email", { email: name, password: "bagel" });
      expect(res.status).toBe(200);
      expect(res.headers.getSetCookie().length).toBeGreaterThan(0);
    }
  });

  it("puts itself back if someone changes its password or takes its email first", async () => {
    await post("/api/auth/sign-in/email", { email: "bagel", password: "bagel" });
    const ctx = await createAuth(env).$context;
    const found = await ctx.internalAdapter.findUserByEmail("bagel@buildpair.app");
    await ctx.internalAdapter.updatePassword(found!.user.id, await ctx.password.hash("someone else's"));
    await ctx.internalAdapter.updateUser(found!.user.id, { emailVerified: false });
    const res = await post("/api/auth/sign-in/email", { email: "bagel", password: "bagel" });
    expect(res.status).toBe(200);
  });

  it("needs its password", async () => {
    const res = await post("/api/auth/sign-in/email", { email: "bagel", password: "wrong" });
    expect(res.status).toBe(401);
  });

  it("never sends it email", async () => {
    await post("/api/auth/sign-in/email", { email: "bagel", password: "bagel" });
    const send = vi.spyOn(email, "sendEmail");
    await post("/api/auth/email-otp/request-password-reset", { email: "bagel@buildpair.app" });
    expect(send).not.toHaveBeenCalled();
  });

  it("doesn't exist in production", () => {
    expect(testLogin({ ...env, ENVIRONMENT: "production", TEST_LOGIN: "bagel:bagel" })).toBeNull();
    expect(testLogin({ ...env, TEST_LOGIN: "bagel:bagel" })?.email).toBe("bagel@buildpair.app");
    expect(testLogin({ ...env, TEST_LOGIN: undefined })).toBeNull();
    expect(testLogin({ ...env, TEST_LOGIN: "bagel:" })).toBeNull();
  });
});
