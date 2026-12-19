import { env, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import { TEST_OTP } from "../src/auth";
import { PASSWORD, signIn } from "./helpers";

const BASE = "http://localhost:8787";
const ORIGIN = "http://localhost:8081";
const WRONG = "definitely not the password";

// Every call comes from a new address, as someone using many addresses would, so only a limit on the
// account itself can stop them. (The limit counts in fixed one-minute windows, so within two windows at most
// twice the allowance passes: 12 tries always reach it.)
let n = 0;
const nextIp = () => `10.${(n >> 8) & 255}.${n++ & 255}.7`;

function send(path: string, body: unknown, extra: Record<string, string> = {}) {
  return SELF.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: ORIGIN, "cf-connecting-ip": nextIp(), ...extra },
    body: JSON.stringify(body),
  });
}
const signInAs = (email: string, password: string) => send("/api/auth/sign-in/email", { email, password });
const address = () => `maya-${newId()}@example.com`;

async function guessUntilStopped(email: string, tries = 12): Promise<Response[]> {
  const answers: Response[] = [];
  for (let i = 0; i < tries; i++) answers.push(await signInAs(email, WRONG));
  return answers;
}

describe("guessing one account's password from many addresses", () => {
  afterEach(() => vi.restoreAllMocks());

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

  it("lets the owner reset the password by email while it's stopped, and sign in with the new one", async () => {
    const to = address();
    const owner = await signIn(to);
    await guessUntilStopped(to);
    expect((await signInAs(to, PASSWORD)).status).toBe(429);
    // Someone signed in already is not affected.
    expect((await owner.get("/api/auth/get-session")).status).toBe(200);
    const ask = await send("/api/auth/email-otp/request-password-reset", { email: to });
    expect(ask.status).toBe(200);
    const fresh = "a whole new password";
    const reset = await send("/api/auth/email-otp/reset-password", {
      email: to,
      otp: TEST_OTP,
      password: fresh,
    });
    expect(reset.status).toBe(200);
    expect((await signInAs(to, fresh)).status).toBe(200);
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
