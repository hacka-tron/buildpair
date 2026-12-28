import { env, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { describe, expect, it, vi } from "vitest";
import { INVITATIONS_PER_DAY } from "../src/invitations";
import { type Client, command, join, PASSWORD, signIn } from "./helpers";

type Person = { client: Client; id: string; name: string };
type Received = {
  spaceId: string;
  name: string;
  purpose: string;
  symbol: unknown;
  from: string;
  fromUserId: string;
  fromOwner: boolean;
  sentAt: number;
};
type Sent = {
  id: string;
  person: { userId: string; name: string } | null;
  buildpairId: string | null;
  sentAt: number;
};

async function person(name: string): Promise<Person> {
  const client = await signIn(`${name}-${newId()}@example.com`);
  const me = (await (await client.get("/me")).json()) as { id: string; name: string };
  return { client, id: me.id, name: me.name };
}
const spaceOf = async (owner: Person, name = "Life") =>
  ((await (await owner.client.post("/spaces", { name, purpose: "Family" })).json()) as { id: string }).id;
async function setup() {
  const maya = await person("maya");
  return { maya, home: await spaceOf(maya) };
}
/** Maya's space, and Priya, who shares another space with her. */
async function known() {
  const ctx = await setup();
  const priya = await person("priya");
  const work = await spaceOf(ctx.maya, "Work");
  await join(ctx.maya.client, priya.client, work);
  return { ...ctx, priya, work };
}

const codeOf = async (who: Person) =>
  ((await (await who.client.get("/me/buildpair-id")).json()) as { buildpairId: string }).buildpairId;
const invite = (who: Person, spaceId: string, body: unknown) =>
  who.client.post(`/spaces/${spaceId}/invitations`, body);
const inviteId = async (who: Person, spaceId: string, them: Person) =>
  invite(who, spaceId, { buildpairId: await codeOf(them) });
const inbox = async (who: Person) =>
  ((await (await who.client.get("/me/invitations")).json()) as { invitations: Received[] }).invitations;
const sent = async (who: Person, spaceId: string) =>
  ((await (await who.client.get(`/spaces/${spaceId}/invitations`)).json()) as { invitations: Sent[] })
    .invitations;
const accept = (who: Person, spaceId: string) => who.client.post(`/me/invitations/${spaceId}/accept`);
const decline = (who: Person, spaceId: string) => who.client.post(`/me/invitations/${spaceId}/decline`);
const takeBack = (who: Person, spaceId: string, id: string) =>
  who.client.post(`/spaces/${spaceId}/invitations/${id}/remove`);
const inSpace = async (who: Person, spaceId: string) =>
  (await who.client.get(`/spaces/${spaceId}/events?after=0`)).status === 200;
const requests = async (owner: Person, spaceId: string) =>
  (
    (await (await owner.client.get(`/spaces/${spaceId}/requests`)).json()) as {
      requests: { userId: string }[];
    }
  ).requests.map((r) => r.userId);
const events = async (who: Person, spaceId: string) =>
  (
    (await (await who.client.get(`/spaces/${spaceId}/events?after=0`)).json()) as {
      events: { type: string; actorId: string }[];
    }
  ).events;
const joins = async (who: Person, spaceId: string, them: Person) =>
  (await events(who, spaceId)).filter((e) => e.type === "member.joined" && e.actorId === them.id).length;
const block = async (who: Person, them: Person) =>
  expect((await who.client.post("/me/blocks", { userId: them.id })).status).toBe(200);
const archive = async (owner: Person, spaceId: string, archived: boolean) =>
  expect(
    (
      await owner.client.post(`/spaces/${spaceId}/commands`, {
        commands: [command({ type: "space.archive", payload: { archived } })],
      })
    ).status,
  ).toBe(200);
const remove = async (by: Person, spaceId: string, them: Person) =>
  expect((await by.client.post(`/spaces/${spaceId}/members/${them.id}/remove`)).status).toBe(200);
const deleteAccount = async (who: Person) =>
  expect((await who.client.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
const count = async (sql: string, ...args: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...args)
    .first<{ n: number }>())!.n;
const answer = async (res: Response) => ({ status: res.status, body: await res.json() });

type Room = ReturnType<typeof env.SPACE_ROOM.get>;
/** Runs `fn` with some room calls replaced (they get the real room first), then puts everything back. */
async function withRoom(
  overrides: Record<string, (real: Room, ...args: never[]) => Promise<unknown>>,
  fn: () => Promise<void>,
) {
  const original = env.SPACE_ROOM;
  const wrap = (real: Room) =>
    new Proxy(real, {
      get(target, prop) {
        if (typeof prop !== "string" || prop === "then") return undefined;
        const o = overrides[prop];
        if (o) return (...args: never[]) => o(target, ...args);
        return (...args: unknown[]) =>
          (target as never as Record<string, (...a: unknown[]) => unknown>)[prop]?.(...args);
      },
    });
  Object.defineProperty(env, "SPACE_ROOM", {
    configurable: true,
    value: {
      idFromName: (n: string) => original.idFromName(n),
      get: (id: DurableObjectId) => wrap(original.get(id)),
    },
  });
  try {
    await fn();
  } finally {
    Object.defineProperty(env, "SPACE_ROOM", { configurable: true, value: original });
  }
}

describe("Buildpair ID", () => {
  it("is random, made on the first read, the same ever after, even when two first reads race", async () => {
    const maya = await person("maya");
    const count_ = () => count("SELECT count(*) n FROM buildpair_ids WHERE user_id = ?", maya.id);
    // An account has none until it is read, so accounts made before this need no backfill.
    expect(await count_()).toBe(0);
    const [a, b] = await Promise.all([codeOf(maya), codeOf(maya)]);
    expect(a).toBe(b);
    expect(await codeOf(maya)).toBe(a);
    expect(await count_()).toBe(1);
    expect(a).toMatch(/^BP(-[2-9A-HJKMNP-Z]{4}){3}$/);
    expect(await codeOf(await person("jordan"))).not.toBe(a);
    await expect(
      env.DB.prepare("INSERT INTO buildpair_ids (user_id, code) SELECT ?, code FROM buildpair_ids LIMIT 1")
        .bind((await person("sam")).id)
        .run(),
    ).rejects.toThrow(/UNIQUE/);
  });

  it("is read by its owner only and shows up in no other answer or event", async () => {
    const { maya, home, priya, work } = await known();
    const code = await codeOf(priya);
    const bare = code.slice(3).replace(/-/g, "");
    expect((await SELF.fetch("http://localhost:8787/me/buildpair-id")).status).toBe(401);
    await invite(maya, home, { userId: priya.id });
    for (const path of [
      "/me",
      "/api/auth/get-session",
      `/people/${priya.id}`,
      "/spaces",
      `/spaces/${home}/invitations`,
      `/spaces/${work}/events?after=0`,
    ]) {
      const text = await (await maya.client.get(path)).text();
      expect(text).not.toContain(bare);
      expect(text).not.toContain(code);
    }
  });

  it("is taken in any case, with or without BP, dashes and spaces", async () => {
    const { maya, home } = await setup();
    const code = await codeOf(await person("jordan"));
    const bare = code.slice(3).replace(/-/g, "");
    for (const typed of [
      code,
      code.toLowerCase(),
      bare,
      ` bp ${bare} `,
      code.replace(/-/g, "–"),
      `bp${bare}`,
    ])
      expect((await invite(maya, home, { buildpairId: typed })).status).toBe(200);
    expect(await sent(maya, home)).toMatchObject([{ buildpairId: code }]);
    for (const typed of ["", "BP-1234", `${code}A`, "BP-0000-OOOO-1111"])
      expect((await invite(maya, home, { buildpairId: typed })).status).toBe(400);
    expect((await invite(maya, home, { buildpairId: await codeOf(maya) })).status).toBe(400);
    expect((await invite(maya, home, {})).status).toBe(400);
  });
});

/** Every statement the database is asked to prepare while `fn` runs. */
async function statements(fn: () => Promise<unknown>) {
  const spy = vi.spyOn(env.DB, "prepare");
  try {
    await fn();
    return spy.mock.calls.map(([sql]) => sql);
  } finally {
    spy.mockRestore();
  }
}

describe("a failing database", () => {
  /** Fails the statements that match, as D1 would, while `fn` runs. Returns what was logged. */
  async function logged(match: RegExp, fn: () => Promise<Response>) {
    const real = env.DB.prepare.bind(env.DB);
    const fail = async () => {
      throw new Error("D1_ERROR: database is down");
    };
    const broken = { bind: () => broken, all: fail, raw: fail, run: fail, first: fail };
    const prepare = vi
      .spyOn(env.DB, "prepare")
      .mockImplementation((sql) => (match.test(sql) ? (broken as never) : real(sql)));
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      expect((await fn()).status).toBe(500);
      return log.mock.calls
        .flat()
        .map((a) => (a instanceof Error ? `${a.message} ${a.stack} ${String(a.cause)}` : String(a)))
        .join(" ");
    } finally {
      prepare.mockRestore();
      log.mockRestore();
    }
  }

  it("never puts a Buildpair ID in the log", async () => {
    const { maya, home } = await setup();
    const made = await logged(/insert into "buildpair_ids"/i, () => maya.client.get("/me/buildpair-id"));
    expect(made).toContain("Buildpair ID");
    expect(made).not.toMatch(/[2-9A-HJKMNP-Z]{12}/);
    await codeOf(maya);
    const looked = await logged(/"buildpair_ids"\."code" = /, () =>
      invite(maya, home, { buildpairId: "BP-2222-3333-4444" }),
    );
    expect(looked).toContain("Buildpair ID");
    expect(looked).not.toContain("222233334444");
  });
});

describe("inviting", () => {
  it("asks the database the same things for a real ID and for nobody's", async () => {
    const { maya, home } = await setup();
    const real = await codeOf(await person("real"));
    await codeOf(maya);
    const run = (buildpairId: string) => statements(() => invite(maya, home, { buildpairId }));
    const nobody = await run("BP-2222-3333-4444");
    expect(nobody.length).toBeGreaterThan(5);
    expect(await run(real)).toEqual(nobody);
  });

  it("answers and lists the same for any ID, whoever or nobody it belongs to", async () => {
    const { maya, home } = await setup();
    const real = await person("real");
    const blocker = await person("blocker");
    const going = await person("going");
    const member = await person("member");
    await join(maya.client, member.client, home);
    // They can only block someone they've shared a space with.
    const theirs = await spaceOf(maya, "Theirs");
    await join(maya.client, blocker.client, theirs);
    await block(blocker, maya);
    const codes = [await codeOf(real), await codeOf(blocker), await codeOf(going), await codeOf(member)];
    codes.push("BP-2222-3333-4444");
    await env.DB.prepare("INSERT INTO account_erasures (user_id, started_at) VALUES (?, ?)")
      .bind(going.id, Date.now())
      .run();
    for (const buildpairId of codes)
      expect(await answer(await invite(maya, home, { buildpairId }))).toEqual({
        status: 200,
        body: { status: "invited" },
      });
    const list = await sent(maya, home);
    expect(list.map((i) => i.buildpairId).sort()).toEqual([...codes].sort());
    for (const i of list) {
      expect(i.person).toBeNull();
      expect(Object.keys(i).sort()).toEqual(["buildpairId", "id", "person", "sentAt"]);
    }
    expect(await inbox(real)).toHaveLength(1);
    expect(await inbox(blocker)).toEqual([]);
    expect(await inbox(member)).toEqual([]);
    expect((await accept(blocker, home)).status).toBe(410);
  });

  it("takes someone you share a space with, and refuses everyone else alike", async () => {
    const { maya, home, priya, work } = await known();
    const stranger = await person("stranger");
    const gone = await person("gone");
    await join(maya.client, gone.client, work);
    await remove(maya, work, gone);
    const refusals = [];
    for (const userId of [stranger.id, gone.id, "nobody"])
      refusals.push(await answer(await invite(maya, home, { userId })));
    expect(refusals[0]?.status).toBe(404);
    expect(new Set(refusals.map((r) => JSON.stringify(r))).size).toBe(1);
    expect((await invite(maya, home, { userId: priya.id })).status).toBe(200);
    expect(await sent(maya, home)).toMatchObject([{ person: { userId: priya.id, name: priya.name } }]);
    // Sharing is read from the space itself, so a list row left by a failed removal doesn't count.
    await env.DB.prepare(
      "INSERT INTO memberships (space_id, user_id, role, joined_at) VALUES (?, ?, 'supporter', ?)",
    )
      .bind(work, stranger.id, Date.now())
      .run();
    expect((await invite(maya, home, { userId: stranger.id })).status).toBe(404);
  });

  it("reads the same to the inviter when the person picked by name has blocked them", async () => {
    const { maya, home, priya } = await known();
    await block(priya, maya);
    expect(await answer(await invite(maya, home, { userId: priya.id }))).toEqual({
      status: 200,
      body: { status: "invited" },
    });
    expect(await sent(maya, home)).toMatchObject([{ person: { userId: priya.id } }]);
    expect(await inbox(priya)).toEqual([]);
    expect((await accept(priya, home)).status).toBe(410);
  });

  it("says someone is already in only when picked by name", async () => {
    const { maya, home, priya } = await known();
    await join(maya.client, priya.client, home);
    expect(await (await invite(maya, home, { userId: priya.id })).json()).toEqual({ status: "member" });
    expect(await (await inviteId(maya, home, priya)).json()).toEqual({ status: "invited" });
    expect(await inbox(priya)).toEqual([]);
  });

  it("is for members of a space that isn't archived", async () => {
    const { maya, home, priya, work } = await known();
    expect((await invite(priya, home, { userId: maya.id })).status).toBe(404);
    expect((await priya.client.get(`/spaces/${home}/invitations`)).status).toBe(404);
    await archive(maya, home, true);
    expect((await invite(maya, home, { userId: priya.id })).status).toBe(409);
    expect((await invite(maya, work, { userId: priya.id })).status).toBe(200);
  });

  it("keeps one open per person, and inviting again renews nothing", async () => {
    const { maya, home, priya } = await known();
    await invite(maya, home, { userId: priya.id });
    const first = await sent(maya, home);
    await env.DB.prepare("UPDATE invitations SET created_at = created_at - 1000 WHERE space_id = ?")
      .bind(home)
      .run();
    expect(await (await invite(maya, home, { userId: priya.id })).json()).toEqual({ status: "invited" });
    expect(await sent(maya, home)).toEqual([{ ...first[0], sentAt: first[0]!.sentAt - 1000 }]);
    expect(await inbox(priya)).toHaveLength(1);
  });

  it(`stops at ${INVITATIONS_PER_DAY} tries a day, also when they come at once`, async () => {
    const { maya, home } = await setup();
    const tries = await Promise.all(
      Array.from({ length: INVITATIONS_PER_DAY + 4 }, (_, i) =>
        invite(
          maya,
          home,
          // Refused ones count like the rest.
          i % 2 ? { userId: `nobody${i}` } : { buildpairId: "BP-2222-3333-4444" },
        ),
      ),
    );
    expect(tries.filter((r) => r.status === 429)).toHaveLength(4);
    await env.DB.prepare("UPDATE invitation_tries SET created_at = created_at - 86400001 WHERE user_id = ?")
      .bind(maya.id)
      .run();
    expect((await invite(maya, home, { buildpairId: "BP-2222-3333-4444" })).status).toBe(200);
  });
});

describe("answering", () => {
  it("shows the space's name, purpose, symbol and who asked, and nothing else", async () => {
    const { maya, home, priya } = await known();
    await invite(maya, home, { userId: priya.id });
    const [got, ...more] = await inbox(priya);
    expect(more).toEqual([]);
    expect(got).toEqual({
      spaceId: home,
      name: "Life",
      purpose: "Family",
      symbol: null,
      from: maya.name,
      fromUserId: maya.id,
      fromOwner: true,
      sentAt: expect.any(Number),
    });
    // Invited is not in.
    expect(await inSpace(priya, home)).toBe(false);
    expect((await priya.client.post(`/spaces/${home}/ticket`)).status).toBe(404);
    expect(await joins(maya, home, priya)).toBe(0);
  });

  it("lets someone the owner invited in, once, however often they accept", async () => {
    const { maya, home, priya } = await known();
    await inviteId(maya, home, priya);
    const both = await Promise.all([accept(priya, home), accept(priya, home)]);
    // The second finds it done, being done, or gone from the list it was on.
    expect(both.map((r) => r.status)).toContain(200);
    for (const r of both) expect([200, 409, 410]).toContain(r.status);
    expect(await answer(await accept(priya, home))).toEqual({
      status: 200,
      body: { spaceId: home, spaceName: "Life", status: "member" },
    });
    expect(await joins(maya, home, priya)).toBe(1);
    expect(await inbox(priya)).toEqual([]);
    // Sent to an ID, so it stays "waiting", as one to an ID nobody has would.
    expect(await sent(maya, home)).toMatchObject([{ buildpairId: await codeOf(priya) }]);
  });

  it("leaves a supporter's list of IDs alone when a real one accepts", async () => {
    const { maya, home, priya } = await known();
    const jordan = await person("jordan");
    await join(maya.client, jordan.client, home);
    await inviteId(jordan, home, priya);
    await invite(jordan, home, { buildpairId: "BP-2222-3333-4444" });
    const before = await sent(jordan, home);
    expect(before).toHaveLength(2);
    expect(await (await accept(priya, home)).json()).toMatchObject({ status: "requested" });
    expect(await sent(jordan, home)).toEqual(before);
    expect(await inbox(priya)).toEqual([]);
    // Again, now as someone who is in.
    await maya.client.post(`/spaces/${home}/requests/${priya.id}/approve`);
    expect(await (await accept(priya, home)).json()).toMatchObject({ status: "member" });
    expect(await sent(jordan, home)).toEqual(before);
  });

  it("leaves a supporter's ID invitation when the person joins on the owner's by name", async () => {
    const { maya, home, priya } = await known();
    const jordan = await person("jordan");
    await join(maya.client, jordan.client, home);
    await inviteId(jordan, home, priya);
    await invite(maya, home, { userId: priya.id });
    const before = await sent(jordan, home);
    expect(await (await accept(priya, home)).json()).toMatchObject({ status: "member" });
    expect(await sent(jordan, home)).toEqual(before);
    expect(await sent(maya, home)).toEqual([]);
    expect(await count("SELECT count(*) n FROM invitations WHERE user_id = ?", priya.id)).toBe(0);
  });

  it("leaves it too when someone already in by a link accepts", async () => {
    const { maya, home, priya } = await known();
    await inviteId(maya, home, priya);
    const before = await sent(maya, home);
    await join(maya.client, priya.client, home);
    expect(await (await accept(priya, home)).json()).toMatchObject({ status: "member" });
    expect(await sent(maya, home)).toEqual(before);
  });

  it("says before answering whether the owner or a supporter invited", async () => {
    const { maya, home, priya } = await known();
    const sam = await person("sam");
    await join(maya.client, priya.client, home);
    await inviteId(priya, home, sam);
    expect(await inbox(sam)).toMatchObject([{ from: priya.name, fromOwner: false }]);
    // The owner's comes first once there is one.
    await inviteId(maya, home, sam);
    expect(await inbox(sam)).toMatchObject([{ from: maya.name, fromOwner: true }]);
  });

  it("asks the owner first when a supporter did the inviting", async () => {
    const { maya, home, priya } = await known();
    const jordan = await person("jordan");
    await join(maya.client, jordan.client, home);
    await inviteId(jordan, home, priya);
    expect(await (await accept(priya, home)).json()).toMatchObject({ status: "requested" });
    expect(await inSpace(priya, home)).toBe(false);
    expect(await requests(maya, home)).toEqual([priya.id]);
    await maya.client.post(`/spaces/${home}/requests/${priya.id}/approve`);
    expect(await inSpace(priya, home)).toBe(true);
  });

  it("puts the owner's invitation before a supporter's", async () => {
    const { maya, home, priya } = await known();
    const jordan = await person("jordan");
    await join(maya.client, jordan.client, home);
    await inviteId(maya, home, priya);
    await inviteId(jordan, home, priya);
    expect(await inbox(priya)).toMatchObject([{ from: maya.name }]);
    expect(await (await accept(priya, home)).json()).toMatchObject({ status: "member" });
    expect(await requests(maya, home)).toEqual([]);
  });

  it("does not tell the inviter about a decline, and can be sent again after taking it back", async () => {
    const { maya, home, priya } = await known();
    await invite(maya, home, { userId: priya.id });
    await inviteId(maya, home, priya);
    const before = await sent(maya, home);
    expect((await decline(priya, home)).status).toBe(200);
    expect(await sent(maya, home)).toEqual(before);
    expect(await inbox(priya)).toEqual([]);
    expect((await accept(priya, home)).status).toBe(410);
    await invite(maya, home, { userId: priya.id });
    expect(await inbox(priya)).toEqual([]);
    for (const i of before) await takeBack(maya, home, i.id);
    await invite(maya, home, { userId: priya.id });
    expect(await inbox(priya)).toHaveLength(1);
  });

  it("can be taken back by whoever sent it, and by nobody else", async () => {
    const { maya, home, priya } = await known();
    await invite(maya, home, { userId: priya.id });
    const [mine] = await sent(maya, home);
    expect((await takeBack(priya, home, mine!.id)).status).toBe(200);
    expect(await inbox(priya)).toHaveLength(1);
    expect((await takeBack(maya, home, mine!.id)).status).toBe(200);
    expect(await sent(maya, home)).toEqual([]);
    expect(await inbox(priya)).toEqual([]);
    expect((await accept(priya, home)).status).toBe(410);
    expect(await inSpace(priya, home)).toBe(false);
  });

  it("ends in one of two sane ways when taken back while being accepted", async () => {
    const { maya, home, priya } = await known();
    await invite(maya, home, { userId: priya.id });
    const [mine] = await sent(maya, home);
    const [got] = await Promise.all([accept(priya, home), takeBack(maya, home, mine!.id)]);
    expect([200, 409, 410]).toContain(got.status);
    expect(await inSpace(priya, home)).toBe(got.status === 200);
    expect(await sent(maya, home)).toEqual([]);
    expect(await inbox(priya)).toEqual([]);
  });

  it("keeps the invitation when the room fails halfway, so accepting again works", async () => {
    const { maya, home, priya } = await known();
    await invite(maya, home, { userId: priya.id });
    await withRoom(
      {
        addMember: async () => {
          throw new Error("unreachable");
        },
      },
      async () => {
        expect((await accept(priya, home)).status).toBe(503);
      },
    );
    expect(await inSpace(priya, home)).toBe(false);
    expect(await inbox(priya)).toHaveLength(1);
    // The list row the failed join left is gone again, so the space is not in their list.
    expect(await (await priya.client.get("/spaces")).text()).not.toContain(home);
    expect((await accept(priya, home)).status).toBe(200);
    expect(await inSpace(priya, home)).toBe(true);
    expect(await joins(maya, home, priya)).toBe(1);
  });

  it("lets the room have the last word when something lands in the middle of accepting", async () => {
    for (const cross of ["archive", "remove"] as const) {
      const { maya, home, priya } = await known();
      if (cross === "remove") {
        // Removed once before, so the owner can remove them again while they aren't in.
        await join(maya.client, priya.client, home);
        await remove(maya, home, priya);
      }
      await invite(maya, home, { userId: priya.id });
      await withRoom(
        {
          addMember: async (room, ...args) => {
            if (cross === "archive") await archive(maya, home, true);
            else await remove(maya, home, priya);
            return (room as never as { addMember(...a: never[]): Promise<boolean> }).addMember(...args);
          },
        },
        async () => {
          expect((await accept(priya, home)).status).toBe(410);
        },
      );
      expect(await inSpace(priya, home)).toBe(false);
      expect(await inbox(priya)).toEqual([]);
      expect(await (await priya.client.get("/spaces")).text()).not.toContain(home);
    }
  });

  it("undoes the join when an account deletion starts while it is accepted", async () => {
    const { maya, home, priya } = await known();
    await invite(maya, home, { userId: priya.id });
    await env.DB.prepare(
      "CREATE TRIGGER vanish AFTER INSERT ON memberships WHEN NEW.role = 'supporter' BEGIN INSERT OR IGNORE INTO account_erasures (user_id, started_at) VALUES (NEW.user_id, CAST(strftime('%s','now') AS INTEGER) * 1000); END",
    ).run();
    try {
      expect((await accept(priya, home)).status).toBe(409);
    } finally {
      await env.DB.prepare("DROP TRIGGER vanish").run();
    }
    expect(await inSpace(priya, home)).toBe(false);
    expect(await inbox(priya)).toHaveLength(1);
  });

  const down = async (): Promise<never> => {
    throw new Error("unreachable");
  };
  const allDown = { addMember: down, isMember: down, isArchived: down };

  it("touches nothing and says so while the room can't be reached", async () => {
    const { maya, home, priya } = await known();
    await invite(maya, home, { userId: priya.id });
    await withRoom(allDown, async () => {
      for (let i = 0; i < 2; i++) expect((await accept(priya, home)).status).toBe(503);
    });
    expect(
      await count("SELECT count(*) n FROM memberships WHERE space_id = ? AND user_id = ?", home, priya.id),
    ).toBe(0);
    expect((await accept(priya, home)).status).toBe(200);
    expect(await inSpace(priya, home)).toBe(true);
  });

  it("doesn't take a list row left by a failed join for being in", async () => {
    const { maya, home, priya } = await known();
    await invite(maya, home, { userId: priya.id });
    await withRoom({ addMember: down }, async () => {
      expect((await accept(priya, home)).status).toBe(503);
    });
    await withRoom(allDown, async () => {
      expect((await accept(priya, home)).status).toBe(503);
    });
    expect(await inbox(priya)).toHaveLength(1);
    expect(await inSpace(priya, home)).toBe(false);
    expect((await accept(priya, home)).status).toBe(200);
    expect(await inSpace(priya, home)).toBe(true);
  });

  it("brings back nothing that ended while the room was failing", async () => {
    for (const end of ["take back", "archive", "block"] as const) {
      const { maya, home, priya } = await known();
      await invite(maya, home, { userId: priya.id });
      await inviteId(maya, home, priya);
      const list = await sent(maya, home);
      await withRoom(
        {
          addMember: async () => {
            if (end === "take back") for (const i of list) await takeBack(maya, home, i.id);
            else if (end === "archive") await archive(maya, home, true);
            else await block(priya, maya);
            throw new Error("unreachable");
          },
        },
        async () => {
          expect((await accept(priya, home)).status, end).toBe(503);
        },
      );
      if (end === "archive") await archive(maya, home, false);
      if (end === "block") await priya.client.post(`/me/blocks/${maya.id}/remove`);
      expect(await inbox(priya), end).toEqual([]);
      expect((await accept(priya, home)).status, end).toBe(410);
      expect(await sent(maya, home), end).toEqual(end === "block" ? list : []);
    }
  });

  it("waits, and lets nobody in, while the invited person's account is being deleted", async () => {
    const { maya, home, priya } = await known();
    await invite(maya, home, { userId: priya.id });
    await env.DB.prepare("INSERT INTO account_erasures (user_id, started_at) VALUES (?, ?)")
      .bind(priya.id, Date.now())
      .run();
    expect((await accept(priya, home)).status).toBe(409);
    expect(await inSpace(priya, home)).toBe(false);
    expect(await inbox(priya)).toHaveLength(1);
  });

  it("reaches an open app with the notice join requests use", async () => {
    const { maya, home, priya } = await known();
    const { ticket } = (await (await priya.client.post("/me/ticket")).json()) as { ticket: string };
    const res = await SELF.fetch(`http://localhost:8787/me/ws?ticket=${ticket}`, {
      headers: { upgrade: "websocket" },
    });
    const ws = res.webSocket!;
    const got: unknown[] = [];
    ws.accept();
    ws.addEventListener("message", (e) => got.push(JSON.parse(e.data as string)));
    await invite(maya, home, { userId: priya.id });
    await expect.poll(() => got).toContainEqual({ t: "requests", spaceId: home });
    ws.close();
  });
});

describe("what ends an invitation", () => {
  async function invited() {
    const ctx = await known();
    await invite(ctx.maya, ctx.home, { userId: ctx.priya.id });
    return ctx;
  }
  const ended = async (who: Person, spaceId: string) => {
    expect(await inbox(who)).toEqual([]);
    expect((await accept(who, spaceId)).status).toBe(410);
  };

  it("a week", async () => {
    const { maya, home, priya } = await invited();
    await env.DB.prepare("UPDATE invitations SET created_at = ? WHERE space_id = ?")
      .bind(Date.now() - 7 * 86_400_000 - 1000, home)
      .run();
    await ended(priya, home);
    expect(await sent(maya, home)).toEqual([]);
    await invite(maya, home, { userId: priya.id });
    expect(await inbox(priya)).toHaveLength(1);
  });

  it("the inviter leaving or being removed, for good", async () => {
    const { maya, home, priya } = await known();
    const jordan = await person("jordan");
    for (const by of [jordan, maya]) {
      await join(maya.client, jordan.client, home);
      await inviteId(jordan, home, priya);
      expect(await inbox(priya)).toHaveLength(1);
      await remove(by, home, jordan);
      await ended(priya, home);
      // Coming back doesn't bring it back.
      await join(maya.client, jordan.client, home);
      await ended(priya, home);
      expect(await sent(jordan, home)).toEqual([]);
      await remove(jordan, home, jordan);
    }
  });

  it("archiving the space, even once it is back", async () => {
    const { maya, home, priya } = await invited();
    await archive(maya, home, true);
    await ended(priya, home);
    expect(await sent(maya, home)).toEqual([]);
    await archive(maya, home, false);
    await ended(priya, home);
    expect(await count("SELECT count(*) n FROM invitations WHERE space_id = ?", home)).toBe(0);
  });

  it("an archive the list hasn't heard of yet", async () => {
    const { home, priya } = await invited();
    await withRoom({ isArchived: async () => true }, async () => {
      await ended(priya, home);
    });
  });

  it("the space being deleted", async () => {
    const { maya, home, priya } = await invited();
    await deleteAccount(maya);
    await ended(priya, home);
    expect(await count("SELECT count(*) n FROM invitations WHERE space_id = ?", home)).toBe(0);
  });

  it("a block, either way, without changing what the inviter sees, and unblocking brings nothing back", async () => {
    for (const byInviter of [true, false]) {
      const { maya, home, priya } = await invited();
      await inviteId(maya, home, priya);
      const before = await sent(maya, home);
      const [blocker, other] = byInviter ? [maya, priya] : [priya, maya];
      await block(blocker, other);
      await ended(priya, home);
      expect(await sent(maya, home)).toEqual(before);
      await blocker.client.post(`/me/blocks/${other.id}/remove`);
      await ended(priya, home);
    }
  });

  it("the owner blocking the person, even when a supporter invited them", async () => {
    const { maya, home, priya } = await known();
    const jordan = await person("jordan");
    await join(maya.client, jordan.client, home);
    await inviteId(jordan, home, priya);
    await block(maya, priya);
    await ended(priya, home);
    for (const i of await sent(jordan, home)) await takeBack(jordan, home, i.id);
    expect(await (await inviteId(jordan, home, priya)).json()).toEqual({ status: "invited" });
    await ended(priya, home);
    expect(await requests(maya, home)).toEqual([]);
  });

  it("deleting an account removes what it sent and what was waiting for it", async () => {
    const { maya, home, priya, work } = await known();
    const jordan = await person("jordan");
    await join(maya.client, jordan.client, home);
    await join(maya.client, jordan.client, work);
    await inviteId(maya, home, priya);
    await invite(jordan, home, { userId: priya.id });
    await invite(maya, work, { userId: priya.id });
    const byId = (await sent(maya, home))[0]!;
    await deleteAccount(priya);
    // The one sent to the ID stays as it was, like one sent to an ID nobody has. The one by name goes.
    expect(await sent(maya, home)).toEqual([byId]);
    expect(await sent(jordan, home)).toEqual([]);
    expect(
      await count("SELECT count(*) n FROM invitations WHERE user_id = ? OR target = ?", priya.id, priya.id),
    ).toBe(0);
    await deleteAccount(maya);
    expect(await count("SELECT count(*) n FROM invitations WHERE inviter_id = ?", maya.id)).toBe(0);
    expect(await count("SELECT count(*) n FROM buildpair_ids WHERE user_id = ?", priya.id)).toBe(0);
  });
});

describe("someone the owner removed", () => {
  async function removed() {
    const ctx = await setup();
    const jordan = await person("jordan");
    await join(ctx.maya.client, jordan.client, ctx.home);
    await remove(ctx.maya, ctx.home, jordan);
    return { ...ctx, jordan };
  }

  it("comes back when the owner invites them and they accept", async () => {
    const { maya, home, jordan } = await removed();
    await inviteId(maya, home, jordan);
    expect(await inSpace(jordan, home)).toBe(false);
    expect(await (await accept(jordan, home)).json()).toMatchObject({ status: "member" });
    expect(await inSpace(jordan, home)).toBe(true);
  });

  it("only asks the owner when a supporter invites them", async () => {
    const { maya, home, jordan } = await removed();
    const sam = await person("sam");
    await join(maya.client, sam.client, home);
    await inviteId(sam, home, jordan);
    expect(await (await accept(jordan, home)).json()).toMatchObject({ status: "requested" });
    expect(await inSpace(jordan, home)).toBe(false);
    expect(await requests(maya, home)).toEqual([jordan.id]);
  });

  it("stays out when removed again after the invitation", async () => {
    const { maya, home, jordan } = await removed();
    await inviteId(maya, home, jordan);
    const before = await sent(maya, home);
    await remove(maya, home, jordan);
    expect(await sent(maya, home)).toEqual(before);
    expect((await accept(jordan, home)).status).toBe(410);
    expect(await inSpace(jordan, home)).toBe(false);
  });
});

describe("blocking who invited you", () => {
  const tryBlock = async (who: Person, them: Person) =>
    (await who.client.post("/me/blocks", { userId: them.id })).status;
  const blockedBy = async (who: Person) =>
    ((await (await who.client.get("/me/blocks")).json()) as { blocks: { userId: string }[] }).blocks.map(
      (b) => b.userId,
    );
  /** Maya's invitation to Sam, who shares nothing with her. */
  async function stranger() {
    const ctx = await setup();
    const sam = await person("sam");
    await inviteId(ctx.maya, ctx.home, sam);
    return { ...ctx, sam };
  }

  it("works with an open invitation and no space in common, and the inviter can't tell", async () => {
    const { maya, home, sam } = await stranger();
    const [got] = await inbox(sam);
    expect(got?.fromUserId).toBe(maya.id);
    const before = await sent(maya, home);
    await block(sam, maya);
    expect(await sent(maya, home)).toEqual(before);
    expect(await inbox(sam)).toEqual([]);
    expect((await accept(sam, home)).status).toBe(410);
    // Again, as after a lost reply.
    expect(await tryBlock(sam, maya)).toBe(200);
    expect(await blockedBy(sam)).toEqual([maya.id]);
    // Sending it again answers and lists as before, and reaches nobody.
    expect((await takeBack(maya, home, before[0]!.id)).status).toBe(200);
    expect(await answer(await inviteId(maya, home, sam))).toEqual({
      status: 200,
      body: { status: "invited" },
    });
    expect((await sent(maya, home)).map((s) => s.buildpairId)).toEqual([before[0]!.buildpairId]);
    expect(await inbox(sam)).toEqual([]);
  });

  it("is refused without an invitation, and for one that reaches someone else", async () => {
    const { maya, sam } = await stranger();
    const lee = await person("lee");
    expect(await tryBlock(lee, maya)).toBe(404);
    // The invitation runs one way: it gives the sender nothing.
    expect(await tryBlock(maya, sam)).toBe(404);
    expect(await blockedBy(lee)).toEqual([]);
    expect(await blockedBy(maya)).toEqual([]);
  });

  it.each([
    [
      "taken back",
      async (maya: Person, home: string) => {
        const [one] = await sent(maya, home);
        await takeBack(maya, home, one!.id);
      },
    ],
    [
      "declined",
      async (_maya: Person, home: string, sam: Person) => {
        await decline(sam, home);
      },
    ],
    [
      "a week old",
      async (_maya: Person, home: string) => {
        await env.DB.prepare("UPDATE invitations SET created_at = ? WHERE space_id = ?")
          .bind(Date.now() - 7 * 86_400_000 - 1000, home)
          .run();
      },
    ],
    [
      "ended by archiving",
      async (maya: Person, home: string) => {
        await archive(maya, home, true);
      },
    ],
  ])("is refused once the invitation is %s", async (_name, end) => {
    const { maya, home, sam } = await stranger();
    await end(maya, home, sam);
    expect(await tryBlock(sam, maya)).toBe(404);
    expect(await blockedBy(sam)).toEqual([]);
  });
});
