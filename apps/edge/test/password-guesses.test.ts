import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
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

  it("stops, and then refuses even the right password for a while", async () => {
    const to = address();
    await signIn(to);
    const answers = await guessUntilStopped(to);
    expect(answers.slice(0, 10).map((r) => r.status)).toEqual(Array(10).fill(401));
    expect(answers[10]?.status).toBe(429);
    const stopped = answers.find((r) => r.status === 429);
    expect(stopped).toBeDefined();
    expect(await stopped?.json()).toMatchObject({
      code: "TOO_MANY_PASSWORD_TRIES",
      message: expect.stringMatching(
        /Wait 10 minutes, then try again\. Forgot it\? Reset your password by email\./,
      ),
    });
    expect(stopped?.headers.get("retry-after")).toMatch(/^\d+$/);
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

  /** The app with the names of the counters it asks for written down. */
  const watched = (names: string[]) =>
    ({
      ...env,
      USER_HUB: {
        idFromName: (name: string) => {
          names.push(name);
          return env.USER_HUB.idFromName(name);
        },
        get: (id: DurableObjectId) => env.USER_HUB.get(id),
      },
    }) as unknown as typeof env;
  const signInRequest = (email: string) =>
    new Request(`${BASE}/api/auth/sign-in/email`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: ORIGIN },
      body: JSON.stringify({ email, password: WRONG }),
    });

  it("names the counter by a keyed hash, never the email, the same for every spelling", async () => {
    const names: string[] = [];
    const to = `Jordan.${newId()}@Example.com`;
    for (const email of [to, to.toLowerCase(), ` ${to} `])
      await app.fetch(signInRequest(email), watched(names));
    expect(names).toHaveLength(3);
    expect(new Set(names).size).toBe(1);
    expect(names[0]).toMatch(/^signin:account:[0-9a-f]{32}$/);
    // A different secret gives a different name, so it can't be worked out from the email alone.
    const other: string[] = [];
    await app.fetch(signInRequest(to), {
      ...watched(other),
      BETTER_AUTH_SECRET: "another-secret-0123456789abcdef0123456789",
    });
    expect(other[0]).not.toBe(names[0]);
  });

  it("refuses the 11th try, also when they all come at once from different addresses, even with the right password", async () => {
    const to = address();
    await signIn(to);
    const right = await Promise.all(Array.from({ length: 11 }, () => signInAs(to, PASSWORD)));
    expect(right.filter((r) => r.status === 200)).toHaveLength(10);
    expect(right.filter((r) => r.status === 429)).toHaveLength(1);
    const wrong = await Promise.all(Array.from({ length: 25 }, () => signInAs(address(), WRONG)));
    expect(wrong.filter((r) => r.status === 429)).toHaveLength(0);
    const same = address();
    const burst = await Promise.all(Array.from({ length: 25 }, () => signInAs(same, WRONG)));
    expect(burst.filter((r) => r.status === 401)).toHaveLength(10);
    expect(burst.filter((r) => r.status === 429)).toHaveLength(15);
  });

  it("starts counting again once the window is over, and leaves nothing stored after the alarm", async () => {
    const names: string[] = [];
    const to = address();
    for (let i = 0; i < 11; i++) await app.fetch(signInRequest(to), watched(names));
    const stub = env.USER_HUB.get(env.USER_HUB.idFromName(names[0] as string));
    const stored = () =>
      runInDurableObject(stub, async (_hub, state) => ({
        values: [...state.storage.kv.list()].length,
        tables: state.storage.sql
          .exec(
            "SELECT count(*) AS n FROM sqlite_master WHERE name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%'",
          )
          .one().n,
        alarm: await state.storage.getAlarm(),
      }));
    const before = await stored();
    expect(before).toMatchObject({ values: 1, tables: 0 });
    expect(before.alarm).not.toBeNull();
    expect((await app.fetch(signInRequest(to), watched(names))).status).toBe(429);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 10 * 60_000 + 1000);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await stored()).toEqual({ values: 0, tables: 0, alarm: null });
      expect((await app.fetch(signInRequest(to), watched(names))).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts a new count after the window even before the alarm has run", async () => {
    const to = address();
    await guessUntilStopped(to);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 10 * 60_000 + 1000);
      expect((await signInAs(to, WRONG)).status).toBe(401);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps counters apart from a person's own hub, and made-up addresses leave no tables", async () => {
    const names: string[] = [];
    await app.fetch(signInRequest(address()), watched(names));
    const stub = env.USER_HUB.get(env.USER_HUB.idFromName(names[0] as string));
    const tables = await runInDurableObject(stub, async (_hub, state) =>
      state.storage.sql
        .exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('reads', 'seen', 'erased')")
        .toArray(),
    );
    expect(tables).toEqual([]);
    const email = address();
    const owner = await signIn(email);
    await guessUntilStopped(email);
    const me = (await (await owner.get("/api/auth/get-session")).json()) as { user: { id: string } };
    expect(names[0]).not.toBe(me.user.id);
    const hub = env.USER_HUB.get(env.USER_HUB.idFromName(me.user.id));
    expect(await runInDurableObject(hub, (_h, state) => [...state.storage.kv.list()].length)).toBe(0);
  });

  it("refuses the try, in words, when the counter can't be reached", async () => {
    const to = address();
    await signIn(to);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const broken = {
      ...env,
      USER_HUB: {
        idFromName: (n: string) => env.USER_HUB.idFromName(n),
        get: () => {
          throw new Error(`down for ${to}`);
        },
      },
    } as unknown as typeof env;
    const res = await app.fetch(signInRequest(to), broken);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ message: expect.stringContaining("try again") });
    expect(JSON.stringify(log.mock.calls)).not.toContain(to);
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
    const reset = await send(
      "/api/auth/email-otp/reset-password",
      { email: to, otp: TEST_OTP, password: fresh },
      { cookie: cookiesOf(ask) },
    );
    expect(reset.status).toBe(200);
    const device = cookiesOf(reset);
    expect(device).toContain("better-auth.device_");
    // The stranger keeps going, and this device, without its cookie, would still be held off.
    expect((await guessUntilStopped(to)).map((r) => r.status)).toContain(429);
    expect((await signInAs(to, fresh)).status).toBe(429);
    expect((await signInAs(to, fresh, device)).status).toBe(200);
  });

  it("gives a device that used up its own tries a fresh counter when the owner resets by email", async () => {
    const to = address();
    const owner = await signIn(to);
    for (let i = 0; i < 11; i++) await signInAs(to, WRONG, owner.cookie);
    expect((await signInAs(to, PASSWORD, owner.cookie)).status).toBe(429);
    const fresh = "a whole new password";
    const asked = await send(
      "/api/auth/email-otp/request-password-reset",
      { email: to },
      { cookie: owner.cookie },
    );
    const reset = await send(
      "/api/auth/email-otp/reset-password",
      { email: to, otp: TEST_OTP, password: fresh },
      { cookie: `${owner.cookie}; ${cookiesOf(asked)}` },
    );
    expect(reset.status).toBe(200);
    const after = (await signInAs(to, fresh, cookiesOf(reset))).status;
    expect(after).toBe(200);
  });

  it("keeps the device id through an ordinary sign-in, so a success never hands out a fresh counter", async () => {
    const to = address();
    const owner = await signIn(to);
    const id = (c: string) => /better-auth\.device_\w+=([^.]+)\./.exec(c)?.[1];
    const again = await signInAs(to, PASSWORD, owner.cookie);
    expect(again.status).toBe(200);
    expect(id(owner.cookie)).toBeTruthy();
    expect(id(deviceCookieOf(again))).toBe(id(owner.cookie));
  });

  it("doesn't tell someone changing their password or deleting their account to reset it by email", async () => {
    const me = await signIn(address());
    const answers = [];
    for (let i = 0; i < 12; i++)
      answers.push(
        await me.post("/api/auth/change-password", { currentPassword: WRONG, newPassword: "x".repeat(12) }),
      );
    const stopped = answers.find((r) => r.status === 429);
    const body = (await stopped?.json()) as { message: string };
    expect(body.message).toMatch(/Wait \d+ minutes?, then try again\./);
    expect(body.message).not.toMatch(/reset/i);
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
