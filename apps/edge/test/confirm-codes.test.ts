import { env, runDurableObjectAlarm, runInDurableObject, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import * as auth from "../src/auth";
import { createAuth, TEST_OTP } from "../src/auth";
import * as email from "../src/email";
import { keyed } from "../src/keyed";
import { PASSWORD, signIn } from "./helpers";

const BASE = "http://localhost:8787";
const ORIGIN = "http://localhost:8081";
const WRONG = "000000";
const COOKIE = "better-auth.confirm_";

// Every call comes from a new network address, so the per-address limit never gets in the way here.
let n = 0;
const nextIp = () => `10.${(n >> 8) & 255}.${n++ & 255}.11`;

function send(path: string, body: unknown, cookie = "", headers: Record<string, string> = {}) {
  return SELF.fetch(`${BASE}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: ORIGIN,
      "cf-connecting-ip": nextIp(),
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}
const mine = (res: Response) =>
  (res.headers.getSetCookie().find((c) => c.startsWith(COOKIE)) ?? "").split(";")[0] ?? "";
const address = () => `maya-${newId()}@example.com`;

/** A new device makes an account. Returns the answer and the cookie that device keeps. */
async function signUp(to: string, cookie = "") {
  const res = await send("/api/auth/sign-up/email", { name: "Maya", email: to, password: PASSWORD }, cookie);
  return { res, cookie: mine(res) };
}
/** A device asks for a new code. */
async function ask(to: string, cookie = "") {
  const res = await send(
    "/api/auth/email-otp/send-verification-otp",
    { email: to, type: "email-verification" },
    cookie,
  );
  return { res, cookie: mine(res) };
}
const confirm = (to: string, otp: string, cookie: string, password = PASSWORD) =>
  send("/api/auth/email-otp/verify-email", { email: to, otp, password }, cookie);
const signInWith = (to: string, password: string) => send("/api/auth/sign-in/email", { email: to, password });
const rows = async (like: string) =>
  (
    await env.DB.prepare(
      `SELECT identifier, value FROM verification WHERE identifier ${like.includes("%") ? "LIKE" : "="} ?`,
    )
      .bind(like)
      .all<{ identifier: string; value: string }>()
  ).results;

/** What an address's requests are held under: a keyed hash of the address, whether or not it has an account. */
const held = async (to: string) => `confirm-code-x${await keyed(env, "ghost", to.toLowerCase())}:%`;

describe("a confirmation code belongs to the device that asked for it", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is asked for by making an account, and confirms with the cookie that device was given", async () => {
    const to = address();
    const made = await signUp(to);
    expect(made.res.status).toBe(200);
    expect(made.cookie).toMatch(/^better-auth\.confirm_[0-9a-f]{12}=[0-9a-f]{64}$/);
    const header = made.res.headers.getSetCookie().find((c) => c.startsWith(COOKIE)) ?? "";
    expect(header).toMatch(/HttpOnly/i);
    expect(header).toMatch(/Max-Age=600/i);
    const done = await confirm(to, TEST_OTP, made.cookie);
    expect(done.status).toBe(200);
    expect(done.headers.getSetCookie().some((c) => c.startsWith("better-auth.session_token="))).toBe(true);
    expect((await signInWith(to, PASSWORD)).status).toBe(200);
  });

  it("is not used up by a stranger's five wrong tries", async () => {
    const to = address();
    const owner = await signUp(to);
    const stranger = await ask(to);
    for (let i = 0; i < 5; i++) expect((await confirm(to, WRONG, stranger.cookie)).status).toBe(400);
    const late = await confirm(to, TEST_OTP, stranger.cookie);
    expect(late.status).toBe(403);
    expect(await late.json()).toMatchObject({ code: "TOO_MANY_ATTEMPTS" });
    expect((await confirm(to, TEST_OTP, owner.cookie)).status).toBe(200);
  });

  it("is not used up by tries with no request of their own, and says to ask on this device", async () => {
    const to = address();
    const owner = await signUp(to);
    for (let i = 0; i < 8; i++) {
      const res = await confirm(to, WRONG, "");
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({
        code: "CONFIRM_NOT_REQUESTED",
        message: expect.stringMatching(/Ask for a new code on this device first/),
      });
    }
    expect((await confirm(to, TEST_OTP, owner.cookie)).status).toBe(200);
  });

  it("is not replaced by someone else asking again, however often", async () => {
    const to = address();
    const owner = await signUp(to);
    for (let i = 0; i < 12; i++) await ask(to);
    expect((await ask(to)).res.status).toBe(429);
    await signUp(to);
    expect((await confirm(to, TEST_OTP, owner.cookie)).status).toBe(200);
  });

  it("is replaced by the same device asking again, and its tries start over", async () => {
    const to = address();
    const first = await signUp(to);
    for (let i = 0; i < 4; i++) await confirm(to, WRONG, first.cookie);
    const second = await ask(to, first.cookie);
    expect(second.cookie).not.toBe("");
    expect(second.cookie).not.toBe(first.cookie);
    expect(await rows(await held(to))).toHaveLength(1);
    for (let i = 0; i < 4; i++) expect((await confirm(to, WRONG, second.cookie)).status).toBe(400);
    expect((await confirm(to, TEST_OTP, second.cookie)).status).toBe(200);
  });

  it("counts tries sent at the same moment, so only five get through", async () => {
    const to = address();
    const { cookie } = await signUp(to);
    const answers = await Promise.all(Array.from({ length: 12 }, () => confirm(to, WRONG, cookie)));
    const codes = await Promise.all(answers.map(async (r) => ((await r.json()) as { code: string }).code));
    expect(codes.filter((c) => c === "INVALID_OTP")).toHaveLength(5);
    expect(codes.filter((c) => c === "TOO_MANY_ATTEMPTS")).toHaveLength(7);
    expect((await confirm(to, TEST_OTP, cookie)).status).toBe(403);
  });

  it("lets only one of several right codes sent at the same moment through", async () => {
    const to = address();
    const { cookie } = await signUp(to);
    const answers = await Promise.all(Array.from({ length: 4 }, () => confirm(to, TEST_OTP, cookie)));
    expect(answers.filter((r) => r.status === 200)).toHaveLength(1);
  });

  it("stops working after ten minutes, and old requests go when anyone asks", async () => {
    const to = address();
    const { cookie } = await signUp(to);
    const mineRows = await held(to);
    await env.DB.prepare("UPDATE verification SET expires_at = ? WHERE identifier LIKE ?")
      .bind(Date.now() - 1000, mineRows)
      .run();
    const res = await confirm(to, TEST_OTP, cookie);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: "OTP_EXPIRED" });
    expect(await rows(mineRows)).toHaveLength(1);
    await ask(address());
    expect(await rows(mineRows)).toHaveLength(0);
  });

  it("is used up by confirming, and another device's request is no use on a confirmed account", async () => {
    const to = address();
    const phone = await signUp(to);
    const laptop = await ask(to);
    expect((await confirm(to, TEST_OTP, laptop.cookie)).status).toBe(200);
    // The other request stays until it expires, and answers like any wrong code.
    expect(await rows(await held(to))).toHaveLength(1);
    const late = await confirm(to, TEST_OTP, phone.cookie, "another password");
    expect(late.status).toBe(400);
    expect(await late.json()).toMatchObject({ code: "INVALID_OTP" });
    expect((await signInWith(to, PASSWORD)).status).toBe(200);
  });

  it("gives the device its device cookie and no other cookie is needed to go on", async () => {
    const to = address();
    const { cookie } = await signUp(to);
    const done = await confirm(to, TEST_OTP, cookie);
    expect(done.headers.getSetCookie().some((c) => c.startsWith("better-auth.device_"))).toBe(true);
  });

  it("works after signing in to a confirmed-late account from a second device, and says plainly on a third", async () => {
    const to = address();
    await signUp(to);
    // The second device signs in, is told the address isn't confirmed, and asks for a code of its own.
    const refused = await signInWith(to, PASSWORD);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: "EMAIL_NOT_VERIFIED" });
    expect(refused.headers.getSetCookie()).toEqual([]);
    const second = await ask(to);
    expect((await confirm(to, TEST_OTP, second.cookie)).status).toBe(200);
    // A device that never asked reads what to do.
    const third = await confirm(to, TEST_OTP, "");
    expect(third.status).toBe(400);
    expect(await third.json()).toMatchObject({ code: "CONFIRM_NOT_REQUESTED" });
  });

  it("is asked for again by making the account again on the same device, and a new code is sent", async () => {
    const to = address();
    const sent = vi.spyOn(email, "sendEmail");
    const first = await signUp(to);
    const second = await signUp(to, first.cookie);
    expect(sent).toHaveBeenCalledTimes(2);
    expect(second.cookie).not.toBe("");
    expect(second.cookie).not.toBe(first.cookie);
    // The newest request is the one that works on this device, and the old one is replaced.
    expect((await confirm(to, TEST_OTP, first.cookie)).status).toBe(400);
    expect((await confirm(to, TEST_OTP, second.cookie)).status).toBe(200);
  });

  it("is asked for by a second sign-up from another device without disturbing the first", async () => {
    const to = address();
    const first = await signUp(to);
    const second = await signUp(to);
    expect((await confirm(to, TEST_OTP, second.cookie)).status).toBe(200);
    expect((await confirm(to, TEST_OTP, first.cookie, "another password")).status).toBe(400);
  });

  it("sends nothing when the address is already confirmed, and the answer looks the same", async () => {
    const to = address();
    await signIn(to);
    const sent = vi.spyOn(email, "sendEmail");
    const again = await signUp(to);
    expect(again.res.status).toBe(200);
    expect(again.cookie).not.toBe("");
    expect(sent).not.toHaveBeenCalled();
  });

  it("looks the same for an address with no account, and for one already confirmed", async () => {
    const unconfirmed = address();
    const confirmed = address();
    const unknown = address();
    await signUp(unconfirmed);
    await signIn(confirmed);
    const shape = (r: Response) =>
      r.headers
        .getSetCookie()
        .map((c) => c.replace(/^([^=]+)=[^;]*/, "$1=X").replace(/Expires=[^;]+/i, "Expires=X"))
        .map((c) =>
          c
            .replace(/better-auth\.confirm_[0-9a-f]+/, "better-auth.confirm_N")
            .replace(/Max-Age=\d+/, "Max-Age=N"),
        );
    const a = await ask(unconfirmed);
    for (const other of [confirmed, unknown]) {
      const b = await ask(other);
      expect(b.res.status).toBe(a.res.status);
      expect(await b.res.text()).toBe(await a.res.clone().text());
      expect(shape(b.res)).toEqual(shape(a.res));
      expect(b.cookie.split("=")[1]).toHaveLength(64);
      const walk = async (to: string, cookie: string) => {
        const seen: Array<[number, string]> = [];
        for (let i = 0; i < 6; i++) {
          const r = await confirm(to, WRONG, cookie);
          seen.push([r.status, ((await r.json()) as { code: string }).code]);
        }
        const r = await confirm(to, TEST_OTP, cookie);
        seen.push([r.status, ((await r.json()) as { code: string }).code]);
        return seen;
      };
      expect(await walk(other, b.cookie)).toEqual(await walk(unconfirmed, (await ask(unconfirmed)).cookie));
      const x = await confirm(other, TEST_OTP, "");
      const y = await confirm(unconfirmed, TEST_OTP, "");
      expect([x.status, await x.text()]).toEqual([y.status, await y.text()]);
    }
    // And the same for making an account on an address that is taken, or is not.
    const fresh = await signUp(address());
    const taken = await signUp(confirmed);
    expect(taken.res.status).toBe(fresh.res.status);
    expect(shape(taken.res)).toEqual(shape(fresh.res));
  });

  it("emails a code to an unconfirmed account only, saying it works on the device that asked", async () => {
    const to = address();
    const sent = vi.spyOn(email, "sendEmail");
    await signUp(to);
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0]?.[1].text).toContain("device");
    await ask(to);
    expect(sent).toHaveBeenCalledTimes(2);
    await ask(address());
    const done = address();
    await signIn(done);
    sent.mockClear();
    await ask(done);
    expect(sent).not.toHaveBeenCalled();
  });

  it("is refused for an address not on the list, without a cookie", async () => {
    const res = await app.fetch(
      new Request(`${BASE}/api/auth/email-otp/send-verification-otp`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ email: "stranger@example.com", type: "email-verification" }),
      }),
      { ...env, ALLOWED_EMAILS: "maya@example.com" },
    );
    expect(res.status).toBe(403);
    expect(mine(res)).toBe("");
  });

  it("is deleted with the account", async () => {
    const to = address();
    const owner = await signIn(to);
    await ask(to);
    await ask(to);
    expect((await rows(await held(to))).length).toBe(2);
    expect((await owner.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    expect(await rows(await held(to))).toHaveLength(0);
  });

  it("holds no code or secret in the clear, and Better Auth keeps no code of its own", async () => {
    const to = address();
    const { cookie } = await signUp(to);
    const secret = cookie.split("=")[1] ?? "x";
    const text = JSON.stringify(await rows(await held(to)));
    expect(text).not.toContain(secret);
    expect(text).not.toContain(TEST_OTP);
    expect(text).not.toContain(to);
    expect(await rows(`email-verification-otp-${to.toLowerCase()}`)).toHaveLength(0);
    await ask(to);
    expect(await rows(`email-verification-otp-${to.toLowerCase()}`)).toHaveLength(0);
  });

  it("never works for the other purpose, in either direction", async () => {
    const to = address();
    await signIn(to);
    const resetAsk = await send("/api/auth/email-otp/request-password-reset", { email: to });
    const resetCookie = (
      resetAsk.headers.getSetCookie().find((c) => c.startsWith("better-auth.reset_")) ?? ""
    ).split(";")[0] as string;
    const other = address();
    const made = await signUp(other);
    // A reset cookie is no request to confirm, and a confirmation cookie is none to reset.
    expect((await confirm(to, TEST_OTP, resetCookie)).status).toBe(400);
    const asReset = (name: string, value: string) => `${name.replace("confirm_", "reset_")}=${value}`;
    const [name, value] = made.cookie.split("=") as [string, string];
    const crossed = await send(
      "/api/auth/email-otp/reset-password",
      { email: other, otp: TEST_OTP, password: "a whole new password" },
      made.cookie,
    );
    expect(crossed.status).toBe(400);
    // The same secret renamed for the other purpose finds nothing either.
    const renamed = await send(
      "/api/auth/email-otp/reset-password",
      { email: other, otp: TEST_OTP, password: "a whole new password" },
      asReset(name, value),
    );
    expect(renamed.status).toBe(400);
    expect((await confirm(other, TEST_OTP, `${name.replace("confirm_", "reset_")}=${value}`)).status).toBe(
      400,
    );
    expect((await confirm(other, TEST_OTP, made.cookie)).status).toBe(200);
    expect(await rows(await held(other))).toHaveLength(0);
  });

  it("is not a way in through Better Auth's own routes, under any spelling", async () => {
    const to = address();
    await signUp(to);
    const paths = [
      "/api/auth/email-otp/check-verification-otp",
      "/api/auth/email-otp/check-verification-otp/",
      "/api/auth/Email-OTP/check-verification-otp",
      "/api/auth//email-otp/check-verification-otp",
      "/api/auth/email-otp/check%2Dverification-otp",
      "/api/auth/send-verification-email",
      "/api/auth/Send-Verification-Email",
      "/api/auth/send-verification-email/",
    ];
    for (const path of paths) {
      const res = await send(path, { email: to, type: "email-verification", otp: TEST_OTP });
      expect(res.ok, path).toBe(false);
      expect(res.headers.getSetCookie(), path).toEqual([]);
    }
    // Other spellings of verify-email and send-verification-otp end up at ours, or nowhere, never at the plugin.
    for (const path of [
      "/api/auth/email-otp/verify-email/",
      "/api/auth/Email-OTP/Verify-Email",
      "/api/auth//email-otp/verify-email",
      "/api/auth/email-otp/verify%2Demail",
    ]) {
      const res = await send(path, { email: to, otp: TEST_OTP, password: PASSWORD });
      expect(res.ok, path).toBe(false);
    }
    for (const path of [
      "/api/auth/Email-OTP/Send-Verification-OTP",
      "/api/auth//email-otp/send-verification-otp",
    ]) {
      await send(path, { email: to, type: "email-verification" });
    }
    expect(await rows(`email-verification-otp-${to.toLowerCase()}`)).toHaveLength(0);
    expect((await signInWith(to, PASSWORD)).status).toBe(403);
  });

  it("is refused for another type of code, and for a code that only the old plugin could have kept", async () => {
    const to = address();
    await signUp(to);
    const res = await send("/api/auth/email-otp/send-verification-otp", { email: to, type: "change-email" });
    expect(res.ok).toBe(false);
    // A row in Better Auth's own format is not a code.
    await env.DB.prepare(
      "INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
      .bind(newId(), `email-verification-otp-${to.toLowerCase()}`, `${TEST_OTP}:0`, Date.now() + 60000, 1, 1)
      .run();
    expect((await confirm(to, TEST_OTP, "")).ok).toBe(false);
    const cookie = (await ask(to)).cookie;
    expect((await confirm(to, "123456", cookie)).status).toBe(400);
  });
});

describe("the origin check Better Auth does on its own routes", () => {
  it("refuses an untrusted or missing origin when cookies are sent, on making an account, asking and confirming", async () => {
    const to = address();
    const { cookie } = await signUp(to);
    for (const origin of ["https://evil.example", "null", ""]) {
      for (const [path, body] of [
        ["/api/auth/email-otp/send-verification-otp", { email: to, type: "email-verification" }],
        ["/api/auth/email-otp/verify-email", { email: to, otp: TEST_OTP, password: PASSWORD }],
      ] as const) {
        const res = await SELF.fetch(`${BASE}${path}`, {
          method: "POST",
          headers: { "content-type": "application/json", cookie, ...(origin ? { origin } : {}) },
          body: JSON.stringify(body),
        });
        expect(res.status, `${path} ${origin}`).toBe(403);
      }
    }
    expect((await confirm(to, TEST_OTP, cookie)).status).toBe(200);
  });

  it("passes a trusted origin, the phone app's expo-origin, and a call with no cookies", async () => {
    const to = address();
    const via = await send(
      "/api/auth/email-otp/send-verification-otp",
      { email: to, type: "email-verification" },
      "",
      { origin: "" },
    );
    expect(via.status).toBe(200);
    const cookie = mine(via);
    const phone = await SELF.fetch(`${BASE}/api/auth/email-otp/verify-email`, {
      method: "POST",
      headers: { "content-type": "application/json", cookie, "expo-origin": "buildpair://" },
      body: JSON.stringify({ email: to, otp: WRONG, password: PASSWORD }),
    });
    expect(phone.status).toBe(400);
  });
});

describe("a failing database", () => {
  afterEach(() => vi.restoreAllMocks());

  it("is answered plainly and logs nothing about the person, whichever statement fails while asking", async () => {
    const to = address();
    await signUp(to);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [trigger, on] of [
      ["no_insert", "BEFORE INSERT ON verification"],
      ["no_remove", "BEFORE DELETE ON verification"],
    ] as const) {
      await env.DB.prepare(
        `CREATE TRIGGER IF NOT EXISTS ${trigger} ${on} BEGIN SELECT RAISE(ABORT, 'down ${to}'); END`,
      ).run();
      try {
        const own = (await ask(to)).cookie;
        const res = await send(
          "/api/auth/email-otp/send-verification-otp",
          { email: to, type: "email-verification" },
          own || "x",
        );
        expect([200, 500]).toContain(res.status);
        if (res.status === 500) {
          expect(await res.json()).toMatchObject({ message: expect.any(String) });
          expect(res.headers.getSetCookie()).toEqual([]);
        }
      } finally {
        await env.DB.prepare(`DROP TRIGGER IF EXISTS ${trigger}`).run();
      }
    }
    expect(JSON.stringify(log.mock.calls)).not.toContain(to.toLowerCase());
    expect(JSON.stringify(log.mock.calls)).not.toContain("down");
  });

  it("answers a failure while making an account in plain words, and logs one fixed line", async () => {
    const to = address();
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await env.DB.prepare(
      `CREATE TRIGGER IF NOT EXISTS no_insert BEFORE INSERT ON verification BEGIN SELECT RAISE(ABORT, 'down ${to}'); END`,
    ).run();
    let res: Response;
    try {
      res = await send("/api/auth/sign-up/email", { name: "Maya", email: to, password: PASSWORD });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS no_insert").run();
    }
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({ message: expect.any(String) });
    expect(JSON.stringify(log.mock.calls)).not.toContain(to.toLowerCase());
    expect(JSON.stringify(log.mock.calls)).not.toContain("down");
    // Asking again works.
    const again = await ask(to);
    expect(again.res.status).toBe(200);
    expect((await confirm(to, TEST_OTP, again.cookie)).status).toBe(200);
  });
});

describe("the landing page and the earlier app", () => {
  it("still read the answers they always did: the same URLs, bodies and success shapes", async () => {
    const to = address();
    const made = await signUp(to);
    expect(await made.res.json()).toMatchObject({ token: null, user: { email: to.toLowerCase() } });
    const asked = await ask(to, made.cookie);
    expect(await asked.res.json()).toEqual({ success: true });
    const done = await confirm(to, TEST_OTP, asked.cookie);
    expect(await done.json()).toMatchObject({
      status: true,
      token: expect.any(String),
      user: { email: to.toLowerCase() },
    });
  });
});

describe("confirms sent at the same moment", () => {
  afterEach(() => vi.restoreAllMocks());
  const passwords = ["first password here", "second password here", "third password here"];
  const works = async (to: string) =>
    (await Promise.all(passwords.map((p) => signInWith(to, p)))).map((r) => r.status === 200);

  it("let one through from one device, and only its password stays", async () => {
    const to = address();
    const { cookie } = await signUp(to);
    const answers = await Promise.all(passwords.map((p) => confirm(to, TEST_OTP, cookie, p)));
    const won = answers.flatMap((r, i) => (r.status === 200 ? [i] : []));
    expect(won).toHaveLength(1);
    expect(await works(to)).toEqual(passwords.map((_, i) => i === won[0]));
    expect(await signInWith(to, PASSWORD).then((r) => r.status)).toBe(401);
  });

  it("let one through from two devices with a request each, and the other changes nothing", async () => {
    const to = address();
    const phone = await signUp(to);
    const laptop = await ask(to);
    const [a, b] = await Promise.all([
      confirm(to, TEST_OTP, phone.cookie, passwords[0] as string),
      confirm(to, TEST_OTP, laptop.cookie, passwords[1] as string),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 400]);
    const winner = a.status === 200 ? 0 : 1;
    expect(await works(to)).toEqual([winner === 0, winner === 1, false]);
    // The winner's session is still good.
    const kept = (a.status === 200 ? a : b).headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    expect((await SELF.fetch(`${BASE}/me`, { headers: { cookie: kept, origin: ORIGIN } })).status).toBe(200);
  });

  it("leave the account unconfirmed, the old password and the code as they were when any one write fails", async () => {
    for (const [name, on] of [
      ["no_password", "BEFORE UPDATE ON account"],
      ["no_confirm", "BEFORE UPDATE ON user"],
      ["no_claim", "BEFORE DELETE ON verification"],
    ] as const) {
      const to = address();
      const { cookie } = await signUp(to);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      await env.DB.prepare(
        `CREATE TRIGGER IF NOT EXISTS ${name} ${on} BEGIN SELECT RAISE(ABORT, 'down ${to}'); END`,
      ).run();
      let res: Response;
      try {
        res = await confirm(to, TEST_OTP, cookie, passwords[0] as string);
      } finally {
        await env.DB.prepare(`DROP TRIGGER IF EXISTS ${name}`).run();
      }
      expect(res.status, name).toBe(500);
      expect(res.headers.getSetCookie(), name).toEqual([]);
      expect(JSON.stringify(log.mock.calls), name).not.toContain("down");
      log.mockRestore();
      const early = await signInWith(to, PASSWORD);
      expect(early.status, name).toBe(403);
      expect((await signInWith(to, passwords[0] as string)).status, name).toBe(401);
      // The same code still works.
      expect((await confirm(to, TEST_OTP, cookie, passwords[0] as string)).status, name).toBe(200);
      expect((await signInWith(to, passwords[0] as string)).status, name).toBe(200);
    }
  });

  it("make the password when the account has none, and leave nothing behind when that fails", async () => {
    const to = address();
    const { cookie } = await signUp(to);
    await env.DB.prepare("DELETE FROM account WHERE user_id = (SELECT id FROM user WHERE email = ?)")
      .bind(to.toLowerCase())
      .run();
    await env.DB.prepare(
      "CREATE TRIGGER IF NOT EXISTS no_insert_account BEFORE INSERT ON account BEGIN SELECT RAISE(ABORT, 'down'); END",
    ).run();
    try {
      expect((await confirm(to, TEST_OTP, cookie)).status).toBe(500);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS no_insert_account").run();
    }
    expect(
      (
        await env.DB.prepare("SELECT email_verified AS v FROM user WHERE email = ?")
          .bind(to.toLowerCase())
          .first<{ v: number }>()
      )?.v,
    ).toBe(0);
    expect((await confirm(to, TEST_OTP, cookie)).status).toBe(200);
    expect((await signInWith(to, PASSWORD)).status).toBe(200);
  });
});

describe("what the answers show about an address", () => {
  it("is the same for someone who asked before the account existed, before it was confirmed and after", async () => {
    const to = address();
    const watcher = await ask(to);
    const tries = async (n: number) => {
      const seen: string[] = [];
      for (let i = 0; i < n; i++)
        seen.push(((await (await confirm(to, WRONG, watcher.cookie)).json()) as { code: string }).code);
      return seen;
    };
    const seen = [...(await tries(2))];
    const owner = await signUp(to);
    seen.push(...(await tries(2)));
    expect((await confirm(to, TEST_OTP, owner.cookie)).status).toBe(200);
    seen.push(...(await tries(2)));
    expect(seen).toEqual([
      "INVALID_OTP",
      "INVALID_OTP",
      "INVALID_OTP",
      "INVALID_OTP",
      "INVALID_OTP",
      "TOO_MANY_ATTEMPTS",
    ]);
    // And the watcher's code, whatever it was, never works on the account.
    const fresh = await ask(to);
    expect((await confirm(to, TEST_OTP, fresh.cookie)).status).toBe(400);
  });
});

describe("the rest of confirming", () => {
  afterEach(() => vi.restoreAllMocks());

  it("refuses an address that is not on the list before any try is counted", async () => {
    const res = await app.fetch(
      new Request(`${BASE}/api/auth/email-otp/verify-email`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify({ email: "stranger@example.com", otp: WRONG, password: PASSWORD }),
      }),
      { ...env, ALLOWED_EMAILS: "maya@example.com" },
    );
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: "NOT_INVITED" });
  });

  it("stores the network address and browser of the session it makes", async () => {
    const to = address();
    const { cookie } = await signUp(to);
    await send("/api/auth/email-otp/verify-email", { email: to, otp: TEST_OTP, password: PASSWORD }, cookie, {
      "user-agent": "Confirm-Test/1.0",
    });
    const row = await env.DB.prepare(
      "SELECT user_agent AS ua FROM session WHERE user_id = (SELECT id FROM user WHERE email = ?)",
    )
      .bind(to.toLowerCase())
      .first<{ ua: string | null }>();
    expect(row?.ua).toBe("Confirm-Test/1.0");
  });

  it("says to sign in when only the session could not be made", async () => {
    const to = address();
    const { cookie } = await signUp(to);
    const real = auth.createAuth;
    vi.spyOn(auth, "createAuth").mockImplementation((e) => {
      const a = real(e);
      a.api.confirmEmailSession = (async () => {
        throw new Error(`down ${to}`);
      }) as unknown as typeof a.api.confirmEmailSession;
      return a;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await confirm(to, TEST_OTP, cookie);
    vi.restoreAllMocks();
    expect(res.status).toBe(500);
    expect(await res.json()).toMatchObject({
      code: "CONFIRMED_NOT_SIGNED_IN",
      message: expect.stringMatching(/Sign in with your email and password/),
    });
    expect((await signInWith(to, PASSWORD)).status).toBe(200);
  });
});

describe("the session made after confirming", () => {
  it("is refused for an account that isn't confirmed, and confirms nothing itself", async () => {
    const id = newId();
    const to = `quinn-${id}@example.com`.toLowerCase();
    await env.DB.prepare(
      "INSERT INTO user (id, name, email, email_verified, created_at, updated_at) VALUES (?, 'Quinn', ?, 0, 0, 0)",
    )
      .bind(id, to)
      .run();
    await expect(createAuth(env).api.confirmEmailSession({ body: { userId: id } })).rejects.toThrow();
    const row = await env.DB.prepare(
      "SELECT email_verified AS ok, (SELECT count(*) FROM session WHERE user_id = ?1) AS sessions FROM user WHERE id = ?1",
    )
      .bind(id)
      .first();
    expect(row).toEqual({ ok: 0, sessions: 0 });
  });
});

describe("at most ten confirmation codes a day for one address", () => {
  afterEach(() => vi.restoreAllMocks());

  const DAY = 24 * 60 * 60_000;
  const ten = Array(10).fill(200);
  const SIGN_UP = "/api/auth/sign-up/email";
  const ASK = "/api/auth/email-otp/send-verification-otp";
  /** Asks inside the test's own Worker, so the emails and the counters' names can be seen. */
  const here = (path: string, to: string, overrides: Partial<typeof env> = {}) =>
    app.fetch(
      new Request(`${BASE}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: ORIGIN },
        body: JSON.stringify(
          path === SIGN_UP
            ? { name: "Maya", email: to, password: PASSWORD }
            : { email: to, type: "email-verification" },
        ),
      }),
      { ...env, ...overrides },
    );
  const accounts = async (to: string) =>
    (await env.DB.prepare("SELECT count(*) AS n FROM user WHERE email = ?")
      .bind(to.toLowerCase())
      .first<{ n: number }>())!.n;

  it("counts making the account and asking together, sends ten emails, then says how long to wait", async () => {
    const to = address();
    const sent = vi.spyOn(email, "sendEmail");
    const answers: Response[] = [];
    for (let i = 0; i < 12; i++)
      answers.push(await here(i % 3 ? ASK : SIGN_UP, i % 2 ? to.toUpperCase() : to));
    expect(answers.map((r) => r.status)).toEqual([...ten, 429, 429]);
    expect(sent).toHaveBeenCalledTimes(10);
    const over = [answers[11] as Response, await here(SIGN_UP, to)];
    for (const res of over) {
      expect(res.status).toBe(429);
      expect(res.headers.getSetCookie()).toEqual([]);
      expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(86_000);
      expect(await res.json()).toMatchObject({
        code: "TOO_MANY_CONFIRM_CODES",
        message: "Too many codes were asked for with this email. Wait 24 hours, then try again.",
      });
    }
  });

  it("lets ten of many sent at the same moment through", async () => {
    const to = address();
    await signUp(to);
    const sent = vi.spyOn(email, "sendEmail");
    const answers = await Promise.all(Array.from({ length: 25 }, () => here(ASK, to)));
    expect(answers.filter((r) => r.status === 200)).toHaveLength(9);
    expect(sent).toHaveBeenCalledTimes(9);
  });

  it("makes no account over the limit", async () => {
    const to = address();
    for (let i = 0; i < 10; i++) await ask(to);
    expect((await signUp(to)).res.status).toBe(429);
    expect(await accounts(to)).toBe(0);
  });

  it("keeps a code already sent working, and leaves signing in and resetting alone", async () => {
    const to = address();
    const { cookie } = await signUp(to);
    for (let i = 0; i < 12; i++) await ask(to);
    const reset = await send("/api/auth/email-otp/request-password-reset", { email: to });
    expect(reset.status).toBe(200);
    expect((await confirm(to, TEST_OTP, cookie)).status).toBe(200);
    expect((await signInWith(to, PASSWORD)).status).toBe(200);
  });

  it("answers the same for an unknown, an unconfirmed and a confirmed address", async () => {
    const unknown = address();
    const waiting = address();
    const confirmed = address();
    await signUp(waiting);
    await signIn(confirmed);
    await ask(unknown);
    const walk = async (to: string) => {
      const seen: string[] = [];
      for (let i = 0; i < 10; i++) {
        const { res } = await ask(to);
        seen.push(`${res.status} ${await res.text()}`);
      }
      const { res } = await signUp(to);
      return [...seen, `${res.status} ${await res.text()}`];
    };
    const a = await walk(unknown);
    expect(a[8]).toMatch(/^200/);
    expect(a[9]).toMatch(/^429/);
    expect(await walk(waiting)).toEqual(a);
    expect(await walk(confirmed)).toEqual(a);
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
    for (let i = 0; i < 11; i++) await here(i ? ASK : SIGN_UP, to, { USER_HUB: hubs });
    expect(new Set(names).size).toBe(1);
    expect(names[0]).toMatch(/^confirm:address:[0-9a-f]{32}$/);
    const stub = env.USER_HUB.get(env.USER_HUB.idFromName(names[0] as string));
    const start = Date.now();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(start + DAY - 60_000);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect((await here(ASK, to)).status).toBe(429);
      vi.setSystemTime(start + DAY + 1000);
      expect(await runDurableObjectAlarm(stub)).toBe(true);
      expect(await runInDurableObject(stub, (_hub, state) => [...state.storage.kv.list()].length)).toBe(0);
      expect((await here(ASK, to)).status).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes no account and sends nothing when the counter can't be reached, and says to try again", async () => {
    const to = address();
    const sent = vi.spyOn(email, "sendEmail");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const down = {
      idFromName: (name: string) => env.USER_HUB.idFromName(name),
      get: () => {
        throw new Error(`down for ${to}`);
      },
    } as unknown as typeof env.USER_HUB;
    for (const path of [SIGN_UP, ASK]) {
      const res = await here(path, to, { USER_HUB: down });
      expect(res.status).toBe(500);
      expect(await res.json()).toMatchObject({ message: expect.stringContaining("try again") });
    }
    expect(await accounts(to)).toBe(0);
    expect(sent).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain(to);
  });
});
