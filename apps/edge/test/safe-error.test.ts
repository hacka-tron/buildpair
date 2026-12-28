import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import { LEFT_OUT, safeError } from "../src/safe-error";
import { signIn } from "./helpers";

/** What must never be in a log. */
const EMAIL = "maya@example.com";
const TITLE = "Call the clinic";
const TOKEN = "example_invite_token";
const SECRETS = [EMAIL, "maya", TITLE, "clinic", TOKEN];

/** Everything that can be reached from a value, as a log might print it: own properties, hidden ones, causes. */
function all(value: unknown, seen = new Set<unknown>()): string {
  if (typeof value !== "object" || value === null) return String(value);
  if (seen.has(value)) return "";
  seen.add(value);
  const own = Reflect.ownKeys(value).map((k) => `${String(k)}=${all((value as never)[k], seen)}`);
  return [String(value), ...own].join("\n");
}
const expectClean = (value: unknown) => {
  const said = all(value);
  for (const secret of SECRETS) expect(said).not.toContain(secret);
  return said;
};

/** An error with something personal in every part of it. */
function loaded(): Error {
  const cause = Object.assign(new Error(`D1_ERROR: ${EMAIL}: SQLITE_CONSTRAINT`), { params: [EMAIL, TITLE] });
  return Object.assign(
    new TypeError(`Failed query column\nparams: ${EMAIL}\n    at ${TOKEN} (clinic.ts:1:1)\n${TITLE}`, {
      cause,
    }),
    { params: [EMAIL], query: TITLE, code: TOKEN, [TITLE]: 1 },
  );
}

const listen = () => {
  const lines: unknown[][] = [];
  for (const level of ["error", "warn", "info", "log", "debug"] as const)
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void lines.push(args));
  return lines;
};
afterEach(() => vi.restoreAllMocks());

describe("safeError", () => {
  it("keeps the kind, the code and the place, and nothing else", () => {
    const e = safeError(loaded());
    const said = expectClean(e);
    expect(e).toBeInstanceOf(Error);
    expect(e.message).toBe(`${LEFT_OUT} (SQLITE_CONSTRAINT, caused by Error)`);
    expect(e.stack).toMatch(/^TypeError: Details left out/);
    expect(said).toMatch(/at loaded \(.*safe-error\.test\.ts:\d+:\d+\)/);
  });

  it("keeps no stack when the message was changed after the error was made", () => {
    const e = new Error(`a\n    at ${TOKEN} (clinic.ts:1:1)`);
    e.message = "";
    expect(safeError(e).stack).toBe(`Error: ${LEFT_OUT}`);
    e.message = "Network connection lost.";
    expectClean(safeError(e));
  });

  it("leaves out what follows the path in an address, and lines that are no place", () => {
    const e = new Error("x");
    e.stack = `Error: x\n    at go (https://a.dev/src/a.js?t=${TOKEN}:3:4)\n    at ${EMAIL}\n${TITLE}\n    at b.ts:1:2`;
    expect(safeError(e).stack).toBe(
      `Error: ${LEFT_OUT}\n    at go (https://a.dev/src/a.js:3:4)\n    at b.ts:1:2`,
    );
  });

  it("does not take a name or a code from outside for one", () => {
    const e = Object.assign(new Error("x"), { name: TITLE, code: TOKEN });
    expect(expectClean(safeError(e))).toContain(`Error: ${LEFT_OUT}`);
  });

  it("takes anything that is thrown", () => {
    const odd = new Proxy(new Error("x"), {
      get() {
        throw new Error(TITLE);
      },
    });
    for (const thrown of [TITLE, null, undefined, 5, { message: TITLE }, { stack: TITLE }, odd])
      expect(expectClean(safeError(thrown))).toContain(LEFT_OUT);
  });

  it("keeps fixed texts, and only whole ones", () => {
    for (const known of [
      "Email provider returned 503",
      "A Buildpair ID query failed",
      "Network connection lost.",
    ])
      expect(safeError(new Error(known)).message).toBe(known);
    expectClean(safeError(new Error(`Email provider returned 503 ${EMAIL}`)));
    expectClean(safeError(new Error("Network connection lost.", { cause: new Error(TITLE) })));
    expectClean(safeError(Object.assign(new Error("Network connection lost."), { remote: TITLE })));
  });

  it("passes on an error of the platform as it is, and one it made", () => {
    const lost = Object.assign(new Error("Network connection lost."), { retryable: true });
    expect(safeError(lost)).toBe(lost);
    const e = safeError(loaded());
    expect(safeError(e)).toBe(e);
  });
});

describe("what the API logs", () => {
  /** The database fails, with the values of the query in the error, as Drizzle and D1 do. */
  const broken = {
    ...env,
    DB: {
      prepare: () => {
        throw loaded();
      },
    } as unknown as D1Database,
  };
  const call = (path: string, e: typeof env, cookie?: string, body?: unknown) =>
    app.fetch(
      new Request(`http://localhost:8787${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost:8081",
          ...(cookie ? { cookie } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      e,
    );

  it("says what failed on a route and where, with the route and not the address", async () => {
    const { cookie } = await signIn(`p-${newId()}@example.com`);
    let reads = 0;
    // The session is read, then the route's own query fails.
    const DB = {
      prepare(query: string) {
        if (/"?(session|user|account_erasures)"?/.test(query) && !query.includes("invites"))
          return env.DB.prepare(query);
        reads++;
        throw loaded();
      },
    } as unknown as D1Database;
    const lines = listen();
    const res = await call(`/invites/${TOKEN}/accept?q=${TITLE}`, { ...env, DB }, cookie, { a: TITLE });
    expect(reads).toBe(1);
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({
      error: "Something failed on our side. Try again in a moment.",
      code: "server_error",
    });
    expect(lines).toHaveLength(1);
    const said = expectClean(lines);
    expect(said).toContain("TypeError");
    expect(said).toContain("SQLITE_CONSTRAINT");
    expect(said).toMatch(/\.ts:\d+:\d+/);
    expect(lines[0]![1]).toEqual({ method: "POST", route: "/invites/:token/accept" });
  });

  it("covers Better Auth: signing in, signing up and reading a session", async () => {
    const { cookie } = await signIn(`p-${newId()}@example.com`);
    const lines = listen();
    const signedIn = await call("/api/auth/sign-in/email", broken, undefined, {
      email: EMAIL,
      password: "correct horse battery",
    });
    // The answer Better Auth gives by itself.
    expect([signedIn.status, signedIn.statusText, await signedIn.text()]).toEqual([
      500,
      "Internal Server Error",
      "",
    ]);
    expect(signedIn.headers.get("access-control-allow-origin")).toBe("http://localhost:8081");
    expect(all(lines)).toMatch(/A route failed[\s\S]*safe-error\.test\.ts:\d+:\d+/);
    const signedUp = await call("/api/auth/sign-up/email", broken, undefined, {
      name: TITLE,
      email: EMAIL,
      password: "correct horse battery",
    });
    expect(signedUp.status).toBe(500);
    const session = await call("/api/auth/get-session", broken, cookie);
    expect(session.status).toBe(500);
    expect(await session.json()).toMatchObject({ code: "FAILED_TO_GET_SESSION" });
    expect(lines.length).toBeGreaterThanOrEqual(3);
    expectClean(lines);
  });

  it("leaves the address out of Better Auth's own lines, and keeps its refusals", async () => {
    const { cookie } = await signIn(`p-${newId()}@example.com`);
    const lines = listen();
    const res = await app.fetch(
      new Request("http://localhost:8787/api/auth/sign-out", {
        method: "POST",
        headers: { "content-type": "application/json", origin: `https://${TOKEN}.example.com`, cookie },
        body: "{}",
      }),
      env,
    );
    const wrong = await call("/api/auth/sign-in/email", env, undefined, {
      email: EMAIL,
      password: "not the one",
    });
    expect(wrong.status).toBe(401);
    expect(await wrong.json()).toMatchObject({ code: "INVALID_EMAIL_OR_PASSWORD" });
    expect(expectClean(lines)).toContain("User not found");
    expect([200, 403]).toContain(res.status);
  });
});

describe("what leaves a Durable Object", () => {
  const room = () => env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(newId()));
  /** A stored line that can't be read: the error of JSON.parse quotes it. */
  const spoil = (stub: ReturnType<typeof room>) =>
    runInDurableObject(stub, (_room, state) => {
      state.storage.sql.exec(
        "INSERT INTO events (seq, type, actor_id, at, payload) VALUES (1, 'x', 'y', 'z', ?)",
        TITLE,
      );
    });
  const caught = (run: () => unknown) =>
    (async () => run())().then(
      () => {
        throw new Error("nothing was thrown");
      },
      (e: unknown) => e as Error,
    );

  it("a space's room: a call, a socket message and an alarm", async () => {
    const stub = room();
    await spoil(stub);
    await runInDurableObject(stub, async (r, state) => {
      const [client, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      state.acceptWebSocket(server, ["y"]);
      server.serializeAttachment({ userId: "y" });
      for (const run of [
        () => r.isMember("y"),
        () => r.webSocketMessage(server, JSON.stringify({ t: "typing" })),
        () => r.webSocketClose(server, 1000, TITLE),
      ]) {
        const e = await caught(run);
        expect(expectClean(e)).toMatch(/SyntaxError: Details left out[\s\S]*space-room\.ts:\d+:\d+/);
      }
      client.accept();
      client.close();
      state.storage.sql.exec(
        "INSERT INTO outbox (move_id, item_id, to_space, actor_id, items, retry_at) VALUES ('m', 'i', 's', 'y', ?, 1)",
        TITLE,
      );
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    // Still thrown, which is what makes Cloudflare run the alarm again.
    const e = await caught(() => runDurableObjectAlarm(stub));
    expect(expectClean(e)).toContain("SyntaxError");
    await runInDurableObject(stub, (_room, state) => state.storage.deleteAlarm());
    // The Worker that calls it logs no more than that either.
    expectClean(safeError(await caught(() => stub.isMember("y"))));
  });

  it("a person's hub: a call, a socket message and an alarm", async () => {
    const stub = env.USER_HUB.get(env.USER_HUB.idFromName(newId()));
    await runInDurableObject(stub, async (hub, state) => {
      const parts = hub as unknown as { agenda: object; push: object };
      const fail = async () => {
        throw loaded();
      };
      Object.assign(parts.agenda, { run: fail, news: fail, receive: fail });
      const [, server] = Object.values(new WebSocketPair()) as [WebSocket, WebSocket];
      state.acceptWebSocket(server);
      const remind = JSON.stringify({ t: "remind", zone: "UTC", set: {}, all: true });
      for (const run of [
        () => hub.alarm(),
        () => hub.poke("s", 1),
        () => hub.webSocketMessage(server, remind),
      ])
        expect(expectClean(await caught(run))).toMatch(/TypeError: Details left out[\s\S]*\.ts:\d+:\d+/);
      await state.storage.setAlarm(Date.now() + 60_000);
    });
    expect(expectClean(await caught(() => runDurableObjectAlarm(stub)))).toContain(LEFT_OUT);
    await runInDurableObject(stub, (_hub, state) => state.storage.deleteAlarm());
  });
});
