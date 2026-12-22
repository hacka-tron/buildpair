import { env } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";
import { app } from "../src/app";

const listEnv = { ...env, SIGNUP_MODE: "list" as const };
const accountEnv = { ...env, SIGNUP_MODE: "account" as const };

const post = (path: string, body: unknown, e: typeof env = listEnv, headers: Record<string, string> = {}) =>
  app.fetch(
    new Request(`http://localhost:8787${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: "http://localhost:8788", ...headers },
      body: JSON.stringify(body),
    }),
    e,
  );

const rows = async (email: string) =>
  (await env.DB.prepare("select email, created_at from early_access where email = ?").bind(email).all())
    .results;

describe("early access list", () => {
  it("stores an address once and answers the same for a repeat", async () => {
    const email = `list-${crypto.randomUUID()}@example.com`;
    const first = await post("/early-access", { email: `  ${email.toUpperCase()} ` });
    expect(first.status).toBe(200);
    const firstBody = await first.text();
    const second = await post("/early-access", { email });
    expect(second.status).toBe(200);
    expect(await second.text()).toBe(firstBody);
    const found = await rows(email);
    expect(found).toHaveLength(1);
    expect(found[0]?.created_at).toBeTypeOf("number");
  });

  it("never logs the address when the database fails", async () => {
    const email = `fail-${crypto.randomUUID()}@example.com`;
    const broken = {
      prepare: () => {
        throw new Error(`Failed query params: ${email}`);
      },
    };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await post("/early-access", { email }, { ...listEnv, DB: broken as unknown as D1Database });
    expect(res.status).toBe(500);
    expect(JSON.stringify(logged.mock.calls)).not.toContain(email);
    logged.mockRestore();
  });

  it("refuses an address that isn't one, and stores nothing", async () => {
    for (const email of ["", "nope", "a@b", "a b@c.d", 5, null, `${"x".repeat(250)}@example.com`]) {
      const res = await post("/early-access", { email });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { message: string }).message).toContain("doesn't look right");
    }
    expect(
      (await env.DB.prepare("select count(*) as n from early_access where email = ''").first<{ n: number }>())
        ?.n,
    ).toBe(0);
  });

  it("refuses a body that isn't JSON", async () => {
    const res = await app.fetch(
      new Request("http://localhost:8787/early-access", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "a@example.com",
      }),
      listEnv,
    );
    expect(res.status).toBe(415);
  });

  it("slows down one network address", async () => {
    const limit = vi.fn(async () => ({ success: false }));
    const email = `slow-${crypto.randomUUID()}@example.com`;
    const res = await post(
      "/early-access",
      { email },
      { ...listEnv, AUTH_LIMIT: { limit } },
      { "cf-connecting-ip": "203.0.113.9" },
    );
    expect(res.status).toBe(429);
    expect(limit).toHaveBeenCalledOnce();
    expect(await rows(email)).toHaveLength(0);
  });

  it("is not there in account mode", async () => {
    const email = `acct-${crypto.randomUUID()}@example.com`;
    expect((await post("/early-access", { email }, accountEnv)).status).toBe(404);
    expect(await rows(email)).toHaveLength(0);
  });

  it("refuses sign-up, sign-in and email codes in list mode, in plain words", async () => {
    const body = { name: "Maya", email: "maya@example.com", password: "correct horse battery" };
    for (const path of [
      "/api/auth/sign-up/email",
      "/api/auth/sign-in/email",
      "/api/auth/sign-in/social",
      "/api/auth/email-otp/send-verification-otp",
      "/api/auth/email-otp/verify-email",
      "/api/auth/email-otp/request-password-reset",
      "/api/auth/email-otp/reset-password",
      "/API/auth/Sign-Up/email",
    ]) {
      const res = await post(path, body);
      expect(res.status, path).toBe(403);
      const json = (await res.json()) as { message: string };
      expect(json.message).toBe("Buildpair isn't open yet. Join the list on buildpair.app.");
    }
  });

  it("leaves sign-up alone in account mode", async () => {
    const res = await post(
      "/api/auth/sign-up/email",
      { name: "Maya", email: `m-${crypto.randomUUID()}@example.com`, password: "correct horse battery" },
      accountEnv,
    );
    expect(res.status).toBe(200);
  });
});
