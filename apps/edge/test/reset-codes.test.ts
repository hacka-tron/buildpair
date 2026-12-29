import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import { TEST_OTP } from "../src/auth";
import * as email from "../src/email";
import { PASSWORD, signIn } from "./helpers";

const BASE = "http://localhost:8787";
const ORIGIN = "http://localhost:8081";
const WRONG = "000000";
const FRESH = "a whole new password";

// Every call comes from a new network address, so the per-address limit never gets in the way here.
let n = 0;
const nextIp = () => `10.${(n >> 8) & 255}.${n++ & 255}.9`;

function send(path: string, body: unknown, cookie = "") {
  return SELF.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      "cf-connecting-ip": nextIp(),
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}
const resetCookie = (res: Response) =>
  (res.headers.getSetCookie().find((c) => c.startsWith("better-auth.reset_")) ?? "").split(";")[0] ?? "";
const allCookies = (res: Response) =>
  res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
/** A new device asks for a code. Returns the answer and the cookie that device keeps. */
async function ask(to: string, cookie = "") {
  const res = await send("/api/auth/email-otp/request-password-reset", { email: to }, cookie);
  const kept = cookie.split("; ").filter((c) => c && !c.startsWith("better-auth.reset_"));
  return { res, cookie: [...kept, resetCookie(res)].filter(Boolean).join("; ") };
}
const reset = (to: string, otp: string, cookie: string, password = FRESH) =>
  send("/api/auth/email-otp/reset-password", { email: to, otp, password }, cookie);
const signInWith = (to: string, password: string) => send("/api/auth/sign-in/email", { email: to, password });
const address = () => `maya-${newId()}@example.com`;
const codeRows = async (like: string) =>
  (
    await env.DB.prepare("SELECT identifier FROM verification WHERE identifier LIKE ?")
      .bind(like)
      .all<{ identifier: string }>()
  ).results;

describe("a reset code belongs to the device that asked for it", () => {
  afterEach(() => vi.restoreAllMocks());

  it("resets the password, and the old one stops working", async () => {
    const to = address();
    const owner = await signIn(to);
    const { cookie } = await ask(to);
    const done = await reset(to, TEST_OTP, cookie);
    expect(done.status).toBe(200);
    expect(await done.json()).toEqual({ success: true });
    // The device gets a new device id, as before.
    expect(allCookies(done)).toContain("better-auth.device_");
    expect((await signInWith(to, PASSWORD)).status).toBe(401);
    expect((await signInWith(to, FRESH)).status).toBe(200);
    // Other sessions end.
    expect((await owner.get("/api/auth/get-session")).status).toBe(200);
    expect(await (await owner.get("/api/auth/get-session")).text()).toBe("null");
  });

  it("confirms an address that was still waiting to be confirmed", async () => {
    const to = address();
    await send("/api/auth/sign-up/email", { name: "Maya", email: to, password: PASSWORD });
    const { cookie } = await ask(to);
    expect((await reset(to, TEST_OTP, cookie)).status).toBe(200);
    expect((await signInWith(to, FRESH)).status).toBe(200);
  });

  it("uses the code up", async () => {
    const to = address();
    await signIn(to);
    const { cookie } = await ask(to);
    expect((await reset(to, TEST_OTP, cookie)).status).toBe(200);
    expect((await reset(to, TEST_OTP, cookie, "another new password")).status).toBe(400);
    expect((await signInWith(to, FRESH)).status).toBe(200);
  });

  it("is not used up by a stranger's five wrong tries", async () => {
    const to = address();
    await signIn(to);
    const owner = await ask(to);
    const stranger = await ask(to);
    for (let i = 0; i < 5; i++) expect((await reset(to, WRONG, stranger.cookie)).status).toBe(400);
    // Even the right code is no use to the stranger's own request now.
    const late = await reset(to, TEST_OTP, stranger.cookie);
    expect(late.status).toBe(403);
    expect(await late.json()).toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
    expect((await reset(to, TEST_OTP, owner.cookie)).status).toBe(200);
  });

  it("is not used up by tries with no request of their own, and says to ask on this device", async () => {
    const to = address();
    await signIn(to);
    const owner = await ask(to);
    for (let i = 0; i < 8; i++) {
      const res = await reset(to, WRONG, "");
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: "RESET_NOT_REQUESTED",
        message: expect.stringMatching(/Ask for a code on this device first/),
      });
    }
    expect((await reset(to, TEST_OTP, owner.cookie)).status).toBe(200);
  });

  it("is not replaced by someone else asking again", async () => {
    const to = address();
    await signIn(to);
    const owner = await ask(to);
    await ask(to);
    await ask(to);
    expect((await reset(to, TEST_OTP, owner.cookie)).status).toBe(200);
  });

  it("is replaced by the same device asking again, and the old code is gone", async () => {
    const to = address();
    await signIn(to);
    const first = await ask(to);
    // A wrong try on the first request doesn't carry over to the second.
    for (let i = 0; i < 4; i++) await reset(to, WRONG, first.cookie);
    const second = await ask(to, first.cookie);
    expect(resetCookie(second.res)).not.toBe("");
    expect(second.cookie.split("; ").filter((c) => c.startsWith("better-auth.reset_"))).toHaveLength(1);
    for (let i = 0; i < 4; i++) expect((await reset(to, WRONG, second.cookie)).status).toBe(400);
    expect((await reset(to, TEST_OTP, second.cookie)).status).toBe(200);
  });

  it("counts tries sent at the same moment, so only five get through", async () => {
    const to = address();
    await signIn(to);
    const { cookie } = await ask(to);
    const answers = await Promise.all(Array.from({ length: 12 }, () => reset(to, WRONG, cookie)));
    const codes = await Promise.all(answers.map(async (r) => ((await r.json()) as { code: string }).code));
    expect(codes.filter((c) => c === "INVALID_OTP")).toHaveLength(5);
    expect(codes.filter((c) => c === "TOO_MANY_ATTEMPTS")).toHaveLength(7);
    expect((await reset(to, TEST_OTP, cookie)).status).toBe(403);
  });

  it("lets only one of several right codes sent at the same moment through", async () => {
    const to = address();
    await signIn(to);
    const { cookie } = await ask(to);
    const answers = await Promise.all(Array.from({ length: 4 }, () => reset(to, TEST_OTP, cookie)));
    expect(answers.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it("stops working after ten minutes", async () => {
    const to = address();
    await signIn(to);
    const { cookie } = await ask(to);
    await env.DB.prepare("UPDATE verification SET expires_at = ? WHERE identifier LIKE 'reset-code-%'")
      .bind(Date.now() - 1000)
      .run();
    const res = await reset(to, TEST_OTP, cookie);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "OTP_EXPIRED" });
    expect((await signInWith(to, PASSWORD)).status).toBe(200);
  });

  it("works from each of the owner's own devices, and a success ends the others", async () => {
    const to = address();
    await signIn(to);
    const phone = await ask(to);
    const laptop = await ask(to);
    expect((await reset(to, TEST_OTP, laptop.cookie)).status).toBe(200);
    const after = await reset(to, TEST_OTP, phone.cookie, "yet another password");
    expect(after.status).toBe(400);
    expect((await signInWith(to, FRESH)).status).toBe(200);
  });

  it("refuses a device with no cookie, without telling more", async () => {
    const to = address();
    await signIn(to);
    await ask(to);
    const res = await reset(to, TEST_OTP, "");
    expect(res.status).toBe(400);
    expect((await signInWith(to, FRESH)).status).toBe(401);
  });

  it("refuses the cookie of another address", async () => {
    const mine = address();
    const theirs = address();
    await signIn(mine);
    await signIn(theirs);
    const stranger = await ask(mine);
    await ask(theirs);
    // Their own request is for their address only. Sent for the other address the cookie isn't even looked at.
    expect((await reset(theirs, TEST_OTP, stranger.cookie)).status).toBe(400);
    // Renaming the cookie to the other address's name finds nothing either.
    const name = (await ask(theirs)).cookie.split("=")[0];
    const value = stranger.cookie.split("=")[1];
    expect((await reset(theirs, TEST_OTP, `${name}=${value}`)).status).toBe(400);
    expect((await signInWith(theirs, PASSWORD)).status).toBe(200);
  });

  it("looks the same for an address with no account", async () => {
    const known = address();
    const unknown = address();
    await signIn(known);
    const a = await ask(known);
    const b = await ask(unknown);
    const shape = (r: Response) =>
      r.headers
        .getSetCookie()
        .map((c) => c.replace(/^([^=]+)=[^;]*/, "$1=X").replace(/Expires=[^;]+/i, "Expires=X"))
        .map((c) =>
          c
            .replace(/better-auth\.reset_[0-9a-f]+/, "better-auth.reset_N")
            .replace(/Max-Age=\d+/, "Max-Age=N"),
        );
    expect(b.res.status).toBe(a.res.status);
    expect(await b.res.text()).toBe(await a.res.clone().text());
    expect(shape(b.res)).toEqual(shape(a.res));
    expect(resetCookie(b.res).split("=")[1]).toHaveLength(64);
    // Tries behave the same too: wrong codes, then too many, then even the right one is refused.
    const walk = async (to: string, cookie: string) => {
      const seen: Array<[number, string]> = [];
      for (let i = 0; i < 6; i++) {
        const r = await reset(to, WRONG, cookie);
        seen.push([r.status, ((await r.json()) as { code: string }).code]);
      }
      const r = await reset(to, TEST_OTP, cookie);
      seen.push([r.status, ((await r.json()) as { code: string }).code]);
      return seen;
    };
    expect(await walk(unknown, b.cookie)).toEqual(await walk(known, a.cookie));
    // And with no cookie.
    const x = await reset(unknown, TEST_OTP, "");
    const y = await reset(known, TEST_OTP, "");
    expect([x.status, await x.text()]).toEqual([y.status, await y.text()]);
  });

  it("is not pushed out by a stranger asking many times", async () => {
    const to = address();
    await signIn(to);
    const owner = await ask(to);
    for (let i = 0; i < 12; i++) await ask(to);
    expect((await ask(to)).res.status).toBe(429);
    expect((await reset(to, TEST_OTP, owner.cookie)).status).toBe(200);
  });

  it("emails the code to a known address only, saying it works on the device that asked", async () => {
    const to = address();
    await signIn(to);
    const sent = vi.spyOn(email, "sendEmail");
    const ask1 = (addr: string, overrides: Partial<typeof env> = {}) =>
      app.fetch(
        new Request(`${BASE}/api/auth/email-otp/request-password-reset`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: ORIGIN },
          body: JSON.stringify({ email: addr }),
        }),
        { ...env, ...overrides },
      );
    const known = await ask1(to);
    expect(known.status).toBe(200);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]?.[1]).toMatchObject({
      to: to.toLowerCase(),
      subject: `${TEST_OTP} is your Buildpair code`,
      text: expect.stringMatching(/works on the device that asked for it/),
    });
    const unknown = await ask1(address());
    expect(unknown.status).toBe(200);
    expect(await unknown.text()).toBe(await known.text());
    expect(sent).toHaveBeenCalledTimes(1);
    // Not on the list: no email, and a plain refusal that depends on the address only.
    const listed = await ask1(to, { ALLOWED_EMAILS: "someone@example.com" });
    expect(listed.status).toBe(403);
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("is deleted with the account", async () => {
    const to = address();
    const owner = await signIn(to);
    const { id } = (await (await owner.get("/me")).json()) as { id: string };
    await ask(to);
    await ask(to);
    expect((await codeRows(`reset-code-${id}:%`)).length).toBe(2);
    expect((await owner.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    expect(await codeRows(`reset-code-${id}:%`)).toHaveLength(0);
  });

  it("holds no code or secret in the clear", async () => {
    const to = address();
    await signIn(to);
    const { cookie } = await ask(to);
    const secret = cookie.split("=")[1] ?? "x";
    const rows = (
      await env.DB.prepare(
        "SELECT identifier, value FROM verification WHERE identifier LIKE 'reset-code-%'",
      ).all<{
        identifier: string;
        value: string;
      }>()
    ).results;
    const text = JSON.stringify(rows);
    expect(text).not.toContain(secret);
    expect(text).not.toContain(TEST_OTP);
    expect(text).not.toContain(to);
  });

  it("is not a way in through the older routes", async () => {
    const to = address();
    await signIn(to);
    expect((await send("/api/auth/forget-password/email-otp", { email: to })).status).toBe(404);
    const viaSend = await send("/api/auth/email-otp/send-verification-otp", {
      email: to,
      type: "forget-password",
    });
    expect(viaSend.status).toBe(200);
    // The code asked for this way also belongs to the device that asked.
    expect(resetCookie(viaSend)).not.toBe("");
    expect((await reset(to, TEST_OTP, "")).status).toBe(400);
    expect((await reset(to, TEST_OTP, resetCookie(viaSend))).status).toBe(200);
    const checked = await send("/api/auth/email-otp/check-verification-otp", {
      email: to,
      type: "forget-password",
      otp: TEST_OTP,
    });
    expect(checked.ok).toBe(false);
  });
});

const ASK_PATH = "/api/auth/email-otp/request-password-reset";
const RESET_PATH = "/api/auth/email-otp/reset-password";
const asApp = (
  path: string,
  body: unknown,
  headers: Record<string, string>,
  overrides: Partial<typeof env> = {},
) =>
  app.fetch(
    new Request(`${BASE}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    }),
    { ...env, ...overrides },
  );

describe("the origin check Better Auth does on its own routes", () => {
  it("refuses an untrusted or missing origin when cookies are sent, on all three routes", async () => {
    const to = address();
    await signIn(to);
    const { cookie } = await ask(to);
    const calls: Array<[string, unknown]> = [
      [ASK_PATH, { email: to }],
      [RESET_PATH, { email: to, otp: TEST_OTP, password: FRESH }],
      ["/api/auth/email-otp/send-verification-otp", { email: to, type: "forget-password" }],
    ];
    for (const [path, body] of calls) {
      for (const headers of [{ origin: "https://evil.example" }, {}] as Array<Record<string, string>>) {
        const res = await asApp(path, body, { cookie, ...headers });
        expect(res.status).toBe(403);
        expect(res.headers.getSetCookie()).toEqual([]);
      }
    }
    expect((await signInWith(to, PASSWORD)).status).toBe(200);
  });

  it("passes a trusted origin, the phone app's expo-origin, and a call with no cookies", async () => {
    const to = address();
    await signIn(to);
    const a = await asApp(ASK_PATH, { email: to }, { cookie: "x=1", origin: ORIGIN });
    expect(a.status).toBe(200);
    const b = await asApp(ASK_PATH, { email: to }, { cookie: "x=1", "expo-origin": "buildpair://" });
    expect(b.status).toBe(200);
    const c = await asApp(ASK_PATH, { email: to }, {});
    expect(c.status).toBe(200);
  });
});

/** A D1 database that runs `hook` before each statement runs, with its SQL and the values bound to it. */
function watched(db: D1Database, hook: (sql: string, args: unknown[]) => Promise<void> | void): D1Database {
  const wrap = (st: D1PreparedStatement, sql: string, args: unknown[]): D1PreparedStatement =>
    new Proxy(st, {
      get(target, key) {
        const v = Reflect.get(target, key, target) as unknown;
        if (typeof v !== "function") return v;
        if (key === "bind") return (...a: unknown[]) => wrap(target.bind(...(a as [])), sql, a);
        if (key === "run" || key === "first" || key === "all" || key === "raw")
          return async (...x: unknown[]) => {
            await hook(sql, args);
            return (v as (...a: unknown[]) => unknown).apply(target, x);
          };
        return (v as (...a: unknown[]) => unknown).bind(target);
      },
    });
  return new Proxy(db, {
    get(target, key) {
      const v = Reflect.get(target, key, target) as unknown;
      if (key === "prepare") return (sql: string) => wrap(target.prepare(sql), sql, []);
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

/** Fails the Nth statement with an error that carries its values, as a real database error does. */
const failing = (n: number) => {
  let seen = 0;
  return watched(env.DB, (sql, args) => {
    if (++seen === n) throw new Error(`D1_ERROR: ${sql} with ${JSON.stringify(args)}`);
  });
};
const logged = () => {
  const spies = (["error", "warn", "log", "info", "debug"] as const).map((k) => vi.spyOn(console, k));
  return () => JSON.stringify(spies.flatMap((s) => s.mock.calls.map((c) => c.map(String))));
};

describe("a failing database", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is answered plainly and logs nothing about the person, whichever statement fails while asking", async () => {
    const to = address();
    const known = (await signIn(to), to);
    const unknown = address();
    const seenBodies: string[] = [];
    for (const addr of [known, unknown]) {
      for (let n = 1; n < 40; n++) {
        const log = logged();
        const res = await asApp(ASK_PATH, { email: addr }, { origin: ORIGIN }, { DB: failing(n) });
        const text = await res.clone().text();
        const out = log();
        expect(out).not.toContain(addr.toLowerCase());
        expect(out).not.toContain("D1_ERROR");
        expect(text).not.toContain("D1_ERROR");
        vi.restoreAllMocks();
        if (res.status === 200) break;
        expect(res.status).toBe(500);
        const body = JSON.parse(text) as Record<string, string>;
        expect(body.code && body.error && body.message).toBeTruthy();
        seenBodies.push(`${addr === known ? "k" : "u"}${n}:${text}`);
      }
    }
    // The same statement failing gives the same words for a known and an unknown address.
    const strip = (k: string) =>
      seenBodies.filter((b) => b.startsWith(k)).map((b) => b.slice(b.indexOf(":") + 1));
    expect(new Set(strip("k"))).toEqual(new Set(strip("u")));
  });

  it("says to try again, and keeps the code, when it fails before the code is used up", async () => {
    const to = address();
    await signIn(to);
    let failedBeforeClaim = 0;
    for (let n = 1; n < 40; n++) {
      const { cookie } = await ask(to);
      const log = logged();
      const res = await asApp(
        RESET_PATH,
        { email: to, otp: TEST_OTP, password: FRESH },
        { origin: ORIGIN, cookie },
        { DB: failing(n) },
      );
      const out = log();
      vi.restoreAllMocks();
      const text = await res.text();
      for (const secret of [to.toLowerCase(), cookie.split("=")[1] ?? "?", FRESH])
        expect(out).not.toContain(secret);
      expect(out + text).not.toContain("D1_ERROR");
      if (res.status === 200) break;
      expect(res.status).toBe(500);
      const body = JSON.parse(text) as { code: string; error: string; message: string };
      expect(body.code && body.error).toBeTruthy();
      if (/couldn't save your password/.test(body.message)) {
        expect(body.message).toBe("We couldn't save your password. Ask for a new code and try again.");
        // The code is used up.
        expect((await reset(to, TEST_OTP, cookie)).status).toBe(400);
      } else {
        failedBeforeClaim++;
        expect(body.message).toMatch(/didn't work just now.*try again/i);
        // The code still works.
        expect((await reset(to, TEST_OTP, cookie)).status).toBe(200);
        // Put the old password back for the next round.
        const ctx = await (await import("../src/auth")).createAuth(env).$context;
        const found = await ctx.internalAdapter.findUserByEmail(to);
        await ctx.internalAdapter.updatePassword(found!.user.id, await ctx.password.hash(PASSWORD));
      }
    }
    expect(failedBeforeClaim).toBeGreaterThan(0);
  });
});

describe("sessions after a reset", () => {
  afterEach(() => vi.restoreAllMocks());

  it("ends a session made with the old password while the reset was saving", async () => {
    const to = address();
    await signIn(to);
    const { cookie } = await ask(to);
    let late = "";
    let done = false;
    const db = watched(env.DB, async (sql) => {
      // Just before the new password is saved, someone signs in with the old one.
      if (!done && /update "account"/i.test(sql)) {
        done = true;
        late = allCookies(await signInWith(to, PASSWORD));
      }
    });
    const res = await asApp(
      RESET_PATH,
      { email: to, otp: TEST_OTP, password: FRESH },
      { origin: ORIGIN, cookie },
      { DB: db },
    );
    expect(res.status).toBe(200);
    expect(late).toContain("better-auth.session_token");
    const session = await SELF.fetch(`${BASE}/api/auth/get-session`, {
      headers: { cookie: late, origin: ORIGIN },
    });
    expect(await session.text()).toBe("null");
  });

  it("still answers that the password was set when ending the sessions again fails", async () => {
    const to = address();
    await signIn(to);
    const { cookie } = await ask(to);
    let sessionDeletes = 0;
    const db = watched(env.DB, (sql, args) => {
      if (/delete from "session"/i.test(sql) && ++sessionDeletes === 2)
        throw new Error(`D1_ERROR ${JSON.stringify(args)}`);
    });
    const log = logged();
    const res = await asApp(
      RESET_PATH,
      { email: to, otp: TEST_OTP, password: FRESH },
      { origin: ORIGIN, cookie },
      { DB: db },
    );
    const out = log();
    expect(sessionDeletes).toBeGreaterThanOrEqual(2);
    expect(res.status).toBe(200);
    expect(out).not.toContain("D1_ERROR");
    expect(out).not.toContain(to.toLowerCase());
    expect((await signInWith(to, FRESH)).status).toBe(200);
  });
});

describe("at most ten reset codes a day for one account", () => {
  afterEach(() => vi.restoreAllMocks());

  const DAY = 24 * 60 * 60_000;
  const deviceOf = (cookies: string) =>
    cookies.split("; ").find((c) => c.startsWith("better-auth.device_")) ?? "";
  const statuses = async (to: string, times: number, cookie = "") => {
    const seen: number[] = [];
    for (let i = 0; i < times; i++) seen.push((await ask(to, cookie)).res.status);
    return seen;
  };
  const ten = Array(10).fill(200);
  /** Asks inside the test's own Worker, so the emails and the counters' names can be seen. */
  const askHere = (to: string, overrides: Partial<typeof env> = {}, path = ASK_PATH, extra = {}) =>
    asApp(path, { email: to, ...extra }, { origin: ORIGIN }, overrides);

  it("refuses the eleventh, in words, from any address, and sends ten emails", async () => {
    const to = address();
    await signIn(to);
    const sent = vi.spyOn(email, "sendEmail");
    const answers: Response[] = [];
    // Both routes that ask for a reset code, and every spelling of the address, share the count.
    for (let i = 0; i < 12; i++)
      answers.push(
        i % 2
          ? await askHere(to.toUpperCase())
          : await askHere(` ${to} `, {}, "/api/auth/email-otp/send-verification-otp", {
              type: "forget-password",
            }),
      );
    expect(answers.map((r) => r.status)).toEqual([...ten, 429, 429]);
    expect(sent).toHaveBeenCalledTimes(10);
    const last = answers[11] as Response;
    expect(await last.json()).toMatchObject({
      code: "TOO_MANY_RESET_CODES",
      message:
        "Too many reset codes were asked for with this email. Wait 24 hours, then try again, or ask on a device where you've signed in before.",
    });
    expect(Number(last.headers.get("retry-after"))).toBeGreaterThan(86_000);
    // No request opened, so nothing pretends a code is coming.
    expect(resetCookie(last)).toBe("");
  });

  it("lets ten of many sent at the same moment through", async () => {
    const to = address();
    const answers = await Promise.all(Array.from({ length: 25 }, () => ask(to)));
    expect(answers.filter((a) => a.res.status === 200)).toHaveLength(10);
    expect(answers.filter((a) => a.res.status === 429)).toHaveLength(15);
  });

  it("answers the same for an address with no account", async () => {
    const known = address();
    const unknown = address();
    await signIn(known);
    expect(await statuses(known, 11)).toEqual([...ten, 429]);
    expect(await statuses(unknown, 11)).toEqual([...ten, 429]);
    const [a, b] = [(await ask(known)).res, (await ask(unknown)).res];
    expect(await b.text()).toBe(await a.text());
  });

  it("counts a device that signed in before apart, both ways", async () => {
    const to = address();
    const device = deviceOf((await signIn(to)).cookie);
    expect(device).not.toBe("");
    expect(await statuses(to, 11)).toEqual([...ten, 429]);
    // The owner's device still gets its codes, and one of them works.
    const { res, cookie } = await ask(to, device);
    expect(res.status).toBe(200);
    // It has a limit of its own, and says so without pointing to another device.
    expect(await statuses(to, 10, device)).toEqual([...Array(9).fill(200), 429]);
    const over = (await ask(to, device)).res;
    expect(((await over.json()) as { message: string }).message).toMatch(/Wait 24 hours, then try again\.$/);
    expect((await reset(to, TEST_OTP, cookie)).status).toBe(200);
    // And using that up takes nothing from the shared count.
    const other = address();
    const theirs = deviceOf((await signIn(other)).cookie);
    expect(await statuses(other, 11, theirs)).toEqual([...ten, 429]);
    expect((await ask(other)).res.status).toBe(200);
  });

  it("does not count apart with a forged cookie or another account's", async () => {
    const to = address();
    const real = deviceOf((await signIn(to)).cookie);
    const other = deviceOf((await signIn(address())).cookie);
    await statuses(to, 10);
    const name = real.split("=")[0];
    for (const bad of [
      `${name}=${other.split("=")[1]}`,
      `${name}=${"a".repeat(32)}.${Math.floor(Date.now() / 1000) + 999}.${"b".repeat(32)}`,
      other,
    ])
      expect((await ask(to, bad)).res.status).toBe(429);
  });

  it("leaves signing in alone, and signing in leaves it alone", async () => {
    const to = address();
    await signIn(to);
    await statuses(to, 11);
    expect((await signInWith(to, PASSWORD)).status).toBe(200);
    const guessed = address();
    for (let i = 0; i < 11; i++) await signInWith(guessed, WRONG);
    expect((await ask(guessed)).res.status).toBe(200);
  });

  it("starts again after a day, names no email, and leaves nothing stored", async () => {
    const to = address();
    const names: string[] = [];
    const hubs = {
      idFromName: (name: string) => {
        names.push(name);
        return env.USER_HUB.idFromName(name);
      },
      get: (id: DurableObjectId) => env.USER_HUB.get(id),
    } as unknown as typeof env.USER_HUB;
    for (let i = 0; i < 11; i++) await askHere(to, { USER_HUB: hubs });
    expect(new Set(names).size).toBe(1);
    expect(names[0]).toMatch(/^reset:account:[0-9a-f]{32}$/);
    const stub = env.USER_HUB.get(env.USER_HUB.idFromName(names[0] as string));
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      // Long after a password counter would have ended, and an early alarm changes nothing.
      vi.setSystemTime(start + DAY - 60_000);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      const late = await askHere(to);
      expect(late.status).toBe(429);
      expect(((await late.json()) as { message: string }).message).toContain("Wait 1 hour, then");
      vi.setSystemTime(start + DAY + 1000);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      const left = await runInDurableObject(stub, async (_hub, state) => [
        [...state.storage.kv.list()].length,
        await state.storage.getAlarm(),
      ]);
      expect(left).toEqual([0, null]);
      expect((await askHere(to)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing when the counter can't be reached, and says to try again", async () => {
    const to = address();
    await signIn(to);
    const sent = vi.spyOn(email, "sendEmail");
    const out = logged();
    const down = {
      idFromName: (name: string) => env.USER_HUB.idFromName(name),
      get: () => {
        throw new Error(`down for ${to}`);
      },
    } as unknown as typeof env.USER_HUB;
    const res = await askHere(to, { USER_HUB: down });
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ message: expect.stringContaining("try again") });
    expect(sent).not.toHaveBeenCalled();
    expect(out()).not.toContain(to);
  });
});
