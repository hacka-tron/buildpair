import { env } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { afterEach, describe, expect, it } from "vitest";
import { type Client, command, join, PASSWORD, signIn } from "./helpers";

type Requests = { requests: { userId: string; name: string }[] };

async function setup() {
  const maya = await signIn(`maya-${newId()}@example.com`);
  const { id: spaceId } = (await (
    await maya.post("/spaces", { name: "Life", purpose: "Family" })
  ).json()) as {
    id: string;
  };
  const { token } = (await (await maya.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
  return { maya, spaceId, token };
}
const idOf = async (c: Client) => ((await (await c.get("/me")).json()) as { id: string }).id;
const requests = async (c: Client, spaceId: string) =>
  ((await (await c.get(`/spaces/${spaceId}/requests`)).json()) as Requests).requests;

describe("joining by request", () => {
  it("asks once, shows the owner who's waiting, and lets nothing through until approved", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const asked = await jordan.post(`/invites/${token}/accept`);
    expect(await asked.json()).toEqual({ spaceId, spaceName: "Life", status: "requested" });
    await jordan.post(`/invites/${token}/accept`);
    const jordanId = await idOf(jordan);
    expect((await requests(maya, spaceId)).map((r) => r.userId)).toEqual([jordanId]);
    const { spaces } = (await (await maya.get("/spaces")).json()) as {
      spaces: { requests?: number; newestRequestAt?: number }[];
    };
    expect(spaces[0]?.requests).toBe(1);
    // When the newest one asked, on the server's clock, so a device can tell a later one from what it has seen.
    expect(spaces[0]?.newestRequestAt).toBeGreaterThan(Date.now() - 60_000);
    expect(spaces[0]?.newestRequestAt).toBeLessThanOrEqual(Date.now());

    // Until then, Jordan can't read, write, connect, or see the space in his list.
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(404);
    expect((await jordan.post(`/spaces/${spaceId}/ticket`)).status).toBe(404);
    expect(((await (await jordan.get("/spaces")).json()) as { spaces: unknown[] }).spaces).toEqual([]);
    // And he can't approve himself.
    expect((await jordan.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(404);

    expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(200);
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(200);
    expect(await requests(maya, spaceId)).toEqual([]);
    const again = await jordan.post(`/invites/${token}/accept`);
    expect(await again.json()).toMatchObject({ status: "member" });
  });

  it("lets only the owner see and answer requests, and a decline lets nobody in", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await join(maya, jordan, spaceId);
    const sam = await signIn(`sam-${newId()}@example.com`);
    await sam.post(`/invites/${token}/accept`);
    const samId = await idOf(sam);
    expect((await jordan.get(`/spaces/${spaceId}/requests`)).status).toBe(404);
    expect((await jordan.post(`/spaces/${spaceId}/requests/${samId}/approve`)).status).toBe(404);
    expect((await maya.post(`/spaces/${spaceId}/requests/${samId}/decline`)).status).toBe(200);
    expect(await requests(maya, spaceId)).toEqual([]);
    expect((await sam.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(404);
    // Approving after a decline does nothing: there's no request left.
    expect((await maya.post(`/spaces/${spaceId}/requests/${samId}/approve`)).status).toBe(200);
    expect((await sam.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(404);
  });

  it("stops old links when the owner resets them", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    expect((await jordan.post(`/spaces/${spaceId}/invites/reset`)).status).toBe(404);
    expect((await maya.post(`/spaces/${spaceId}/invites/reset`)).status).toBe(200);
    expect((await jordan.post(`/invites/${token}/accept`)).status).toBe(410);
    expect(await requests(maya, spaceId)).toEqual([]);
  });

  it("forgets a request when the person deletes their account", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await jordan.post(`/invites/${token}/accept`);
    expect((await jordan.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
    expect(await requests(maya, spaceId)).toEqual([]);
  });

  it("undoes a join when the person starts deleting their account while it's approved", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await jordan.post(`/invites/${token}/accept`);
    const jordanId = await idOf(jordan);
    const { env } = await import("cloudflare:test");
    // A trigger marks the account as being deleted the moment the membership is written.
    await env.DB.prepare(
      "CREATE TRIGGER IF NOT EXISTS vanish AFTER INSERT ON memberships WHEN NEW.role = 'supporter' BEGIN INSERT OR IGNORE INTO account_erasures (user_id, started_at) VALUES (NEW.user_id, CAST(strftime('%s','now') AS INTEGER) * 1000); END",
    ).run();
    try {
      expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(409);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS vanish").run();
    }
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(404);
    const { events } = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as {
      events: { type: string; actorId: string }[];
    };
    expect(events.some((e) => e.type === "member.joined" && e.actorId === jordanId)).toBe(false);
  });

  it("treats two approvals at once like one", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    await jordan.post(`/invites/${token}/accept`);
    const jordanId = await idOf(jordan);
    const answers = await Promise.all(
      [1, 2].map(() => maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)),
    );
    expect(answers.map((a) => a.status)).toEqual([200, 200]);
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(200);
  });

  it("puts a member back in the space when they open the link again", async () => {
    const { maya, spaceId, token } = await setup();
    const jordan = await signIn(`jordan-${newId()}@example.com`);
    const jordanId = await idOf(jordan);
    const { env } = await import("cloudflare:test");
    // Let in on the list, but the space never heard (it couldn't be reached at the time).
    await env.DB.prepare(
      "INSERT INTO memberships (space_id, user_id, role, joined_at) VALUES (?, ?, 'supporter', ?)",
    )
      .bind(spaceId, jordanId, Date.now())
      .run();
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(404);
    expect(await (await jordan.post(`/invites/${token}/accept`)).json()).toMatchObject({ status: "member" });
    expect((await jordan.get(`/spaces/${spaceId}/events?after=0`)).status).toBe(200);
    // Opening it again adds nobody twice.
    await jordan.post(`/invites/${token}/accept`);
    const { events } = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as {
      events: { type: string; actorId: string }[];
    };
    expect(events.filter((e) => e.type === "member.joined" && e.actorId === jordanId)).toHaveLength(1);
  });

  describe("removal sticks", () => {
    type Room = ReturnType<typeof stub>;
    const stub = (spaceId: string) => env.SPACE_ROOM.get(env.SPACE_ROOM.idFromName(spaceId));
    const status = async (c: Client, spaceId: string) =>
      (await c.get(`/spaces/${spaceId}/events?after=0`)).status;
    const rows = async (spaceId: string, userId: string) =>
      (
        await env.DB.prepare("SELECT 1 FROM memberships WHERE space_id = ? AND user_id = ?")
          .bind(spaceId, userId)
          .all()
      ).results.length;
    const past = async (spaceId: string, userId: string) =>
      (
        await env.DB.prepare("SELECT 1 FROM past_memberships WHERE space_id = ? AND user_id = ?")
          .bind(spaceId, userId)
          .all()
      ).results.length;
    let restoreRoom: (() => void) | undefined;
    // A timed-out test may never reach its finally.
    afterEach(() => restoreRoom?.());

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
      const restore = () => {
        if (restoreRoom !== restore) return;
        Object.defineProperty(env, "SPACE_ROOM", { configurable: true, value: original });
        restoreRoom = undefined;
      };
      restoreRoom = restore;
      try {
        await fn();
      } finally {
        restore();
      }
    }
    async function member() {
      const ctx = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      const jordanId = await idOf(jordan);
      await jordan.post(`/invites/${ctx.token}/accept`);
      await ctx.maya.post(`/spaces/${ctx.spaceId}/requests/${jordanId}/approve`);
      expect(await status(jordan, ctx.spaceId)).toBe(200);
      return { ...ctx, jordan, jordanId };
    }
    const stuckList = (on: boolean) =>
      on
        ? env.DB.prepare(
            "CREATE TRIGGER IF NOT EXISTS stuck BEFORE DELETE ON memberships WHEN OLD.role = 'supporter' BEGIN SELECT RAISE(ABORT, 'down'); END",
          ).run()
        : env.DB.prepare("DROP TRIGGER IF EXISTS stuck").run();

    it("asks again, and is not let in, when the list update failed after a removal", async () => {
      const { maya, spaceId, token, jordan, jordanId } = await member();
      await stuckList(true);
      try {
        const res = await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
        expect(res.status).toBeGreaterThanOrEqual(500);
      } finally {
        await stuckList(false);
      }
      expect(await rows(spaceId, jordanId)).toBe(1); // the list still has them
      expect(await jordan.post(`/invites/${token}/accept`).then((r) => r.json())).toMatchObject({
        status: "requested",
      });
      expect(await rows(spaceId, jordanId)).toBe(0);
      expect(await status(jordan, spaceId)).toBe(404);
      expect((await requests(maya, spaceId)).map((r) => r.userId)).toEqual([jordanId]);
      // The owner can let them back in on purpose.
      await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
      expect(await status(jordan, spaceId)).toBe(200);
      expect(await rows(spaceId, jordanId)).toBe(1);
    });

    it("asks to join after a normal removal, and an approval lets them back in", async () => {
      const { maya, spaceId, token, jordan, jordanId } = await member();
      await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
      expect(await jordan.post(`/invites/${token}/accept`).then((r) => r.json())).toMatchObject({
        status: "requested",
      });
      expect(await status(jordan, spaceId)).toBe(404);
      await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
      expect(await status(jordan, spaceId)).toBe(200);
      // The removal is forgotten: a later link visit repairs like it does for any member.
      expect(await jordan.post(`/invites/${token}/accept`).then((r) => r.json())).toMatchObject({
        status: "member",
      });
    });

    it("does not treat leaving by yourself as a removal", async () => {
      const { spaceId, token, jordan, jordanId } = await member();
      // They leave, but the list update fails: the room has let them go and doesn't hold it against them.
      await stuckList(true);
      try {
        expect(
          (await jordan.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status,
        ).toBeGreaterThanOrEqual(500);
      } finally {
        await stuckList(false);
      }
      expect(await status(jordan, spaceId)).toBe(404);
      // The link repairs it, as it did before removals were remembered.
      expect(await jordan.post(`/invites/${token}/accept`).then((r) => r.json())).toMatchObject({
        status: "member",
      });
      expect(await status(jordan, spaceId)).toBe(200);
    });

    it("repairs a half-finished supporter join when they open the link", async () => {
      const { spaceId, token } = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      const jordanId = await idOf(jordan);
      await env.DB.prepare(
        "INSERT INTO memberships (space_id, user_id, role, joined_at) VALUES (?, ?, 'supporter', ?)",
      )
        .bind(spaceId, jordanId, Date.now())
        .run();
      expect(await status(jordan, spaceId)).toBe(404);
      expect(await jordan.post(`/invites/${token}/accept`).then((r) => r.json())).toMatchObject({
        status: "member",
      });
      expect(await status(jordan, spaceId)).toBe(200);
    });

    it("puts the approval back for another try when the room can't be reached", async () => {
      const { maya, spaceId, token } = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      const jordanId = await idOf(jordan);
      await jordan.post(`/invites/${token}/accept`);
      for (const failing of ["allowBack", "addMember"]) {
        await withRoom(
          {
            [failing]: async () => {
              throw new Error("unreachable");
            },
          },
          async () => {
            expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(503);
          },
        );
        expect((await requests(maya, spaceId)).map((r) => r.userId)).toEqual([jordanId]);
        expect(await status(jordan, spaceId)).toBe(404);
      }
      expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(200);
      expect(await status(jordan, spaceId)).toBe(200);
      expect(await requests(maya, spaceId)).toEqual([]);
    });

    it("keeps the request, and says why, for an account that is going away", async () => {
      const { maya, spaceId, token } = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      const jordanId = await idOf(jordan);
      await jordan.post(`/invites/${token}/accept`);
      await env.DB.prepare("INSERT INTO account_erasures (user_id, started_at) VALUES (?, ?)")
        .bind(jordanId, Date.now())
        .run();
      await withRoom(
        {
          allowBack: async () => {
            throw new Error("unreachable");
          },
        },
        async () => {
          expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(409);
        },
      );
      // They are deleting their account but it is still there: the request waits, and nobody is let in.
      expect((await requests(maya, spaceId)).map((r) => r.userId)).toEqual([jordanId]);
      expect(await status(jordan, spaceId)).toBe(404);
    });

    it("lets the room refuse the last step of an approval that a removal got ahead of", async () => {
      const { maya, spaceId, token } = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      const jordanId = await idOf(jordan);
      await jordan.post(`/invites/${token}/accept`);
      // The removal lands between the approval's first and last room steps.
      await withRoom(
        {
          addMember: async (real, ...args) => {
            await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
            return (real as never as { addMember: (...a: never[]) => Promise<unknown> }).addMember(...args);
          },
        },
        async () => {
          await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
        },
      );
      expect(await rows(spaceId, jordanId)).toBe(0);
      expect(await status(jordan, spaceId)).toBe(404);
    });

    it("keeps a person the approval put back when its removal finishes last", async () => {
      const { maya, spaceId, jordan, jordanId } = await member();
      // A new request is waiting (made before the removal).
      await env.DB.prepare(
        "INSERT INTO join_requests (space_id, user_id, name, note, created_at) VALUES (?, ?, 'Jordan', NULL, ?)",
      )
        .bind(spaceId, jordanId, Date.now())
        .run();
      // Order: the removal's room step, then the whole approval, then the removal's list delete.
      await withRoom(
        {
          removeMember: async (real, ...args) => {
            const result = await (
              real as never as { removeMember: (...a: never[]) => Promise<unknown> }
            ).removeMember(...args);
            expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(200);
            return result;
          },
        },
        async () => {
          expect((await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(200);
        },
      );
      expect(await status(jordan, spaceId)).toBe(200);
      expect(await rows(spaceId, jordanId)).toBe(1);
    });

    it("doesn't restore the list row of an account that is going away", async () => {
      const { maya, spaceId, jordan, jordanId } = await member();
      await env.DB.prepare(
        "INSERT INTO join_requests (space_id, user_id, name, note, created_at) VALUES (?, ?, 'Jordan', NULL, ?)",
      )
        .bind(spaceId, jordanId, Date.now())
        .run();
      await withRoom(
        {
          removeMember: async (real, ...args) => {
            const result = await (
              real as never as { removeMember: (...a: never[]) => Promise<unknown> }
            ).removeMember(...args);
            await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
            await env.DB.prepare("INSERT INTO account_erasures (user_id, started_at) VALUES (?, ?)")
              .bind(jordanId, Date.now())
              .run();
            return result;
          },
        },
        async () => {
          await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
        },
      );
      expect(await rows(spaceId, jordanId)).toBe(0);
      expect(await status(jordan, spaceId)).toBe(404);
    });

    it("still reaches the room when their account is deleted, after the whole stale-list story", async () => {
      const { maya, spaceId, token, jordan, jordanId } = await member();
      await jordan.post(`/spaces/${spaceId}/commands`, {
        commands: [
          command({ type: "item.create", payload: { itemId: newId(), kind: "todo", title: "Mine" } }),
        ],
      });
      await stuckList(true);
      try {
        await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
      } finally {
        await stuckList(false);
      }
      // They tap Leave (the room says no: they're not in it) and then open the link.
      expect((await jordan.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(409);
      expect(await past(spaceId, jordanId)).toBe(1);
      await jordan.post(`/invites/${token}/accept`);
      expect(await rows(spaceId, jordanId)).toBe(0);
      expect(await past(spaceId, jordanId)).toBe(1);
      expect((await jordan.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
      const { events } = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as {
        events: { actorId: string; payload: unknown }[];
      };
      expect(events.some((e) => e.actorId === jordanId && !JSON.stringify(e).includes("erased"))).toBe(false);
      const { runInDurableObject } = await import("cloudflare:test");
      const left = await runInDurableObject(stub(spaceId), async (_r, state) =>
        state.storage.sql.exec("SELECT user_id FROM removed").toArray(),
      );
      expect(left).toEqual([]);
    });

    it("doesn't let someone delete another person's record of a space by naming their ID", async () => {
      const { spaceId, jordan, maya } = await member();
      const mayaId = await idOf(maya);
      await env.DB.prepare("INSERT INTO past_memberships (space_id, user_id, left_at) VALUES (?, ?, ?)")
        .bind(spaceId, mayaId, Date.now())
        .run();
      // The owner can't be removed, so the room says no (409) and the record that wasn't made here stays.
      expect((await jordan.post(`/spaces/${spaceId}/members/${mayaId}/remove`)).status).toBe(409);
      expect(await past(spaceId, mayaId)).toBe(1);
    });

    /** Calls a room method as it really is, from inside an override. */
    const real = <T>(room: Room, method: string, ...args: unknown[]) =>
      (room as never as Record<string, (...a: unknown[]) => Promise<T>>)[method]!(...args);

    it("keeps the record of a past membership when leaving crosses the owner's removal", async () => {
      const { maya, spaceId, jordan, jordanId } = await member();
      await jordan.post(`/spaces/${spaceId}/commands`, {
        commands: [
          command({ type: "item.create", payload: { itemId: newId(), kind: "todo", title: "Mine" } }),
        ],
      });
      let crossed = false;
      let leaving = 0;
      // Their Leave has written its record. The owner's removal then runs whole, and only after that does
      // the room answer them (they're no longer in it, so it says no).
      await withRoom(
        {
          removeMember: async (room, ...args) => {
            if (!crossed) {
              crossed = true;
              expect((await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(200);
            }
            leaving = await past(spaceId, jordanId);
            return real(room, "removeMember", ...args);
          },
        },
        async () => {
          expect((await jordan.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(409);
        },
      );
      expect(leaving).toBe(1);
      expect(await past(spaceId, jordanId)).toBe(1);
      expect((await jordan.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
      const { events } = (await (await maya.get(`/spaces/${spaceId}/events?after=0`)).json()) as {
        events: { actorId: string; type: string }[];
      };
      expect(events.filter((e) => e.actorId === jordanId && e.type !== "member.erased")).toEqual([]);
    });

    it("keeps the list and the room together when an approval and a removal cross", async () => {
      const { maya, spaceId, token } = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      const jordanId = await idOf(jordan);
      await jordan.post(`/invites/${token}/accept`);
      let removedInRoom = false;
      let approvalAtLastStep = false;
      let removalFinished = false;
      // Workers can lose a promise's continuation when another request settles it. Each request
      // checks the flags using its own timer instead.
      const deadline = Date.now() + 15_000;
      const waitFor = async (ready: () => boolean) => {
        while (!ready()) {
          if (Date.now() >= deadline) throw new Error("Approval and removal did not cross");
          await new Promise<void>((r) => setTimeout(r, 20));
        }
      };
      // Order: the removal's room step, then the whole approval up to its last step (it has cleared the
      // removal and written the list row), then the removal's list delete, then the room takes them in.
      await withRoom(
        {
          removeMember: async (room, ...args) => {
            const result = await real(room, "removeMember", ...args);
            removedInRoom = true;
            await waitFor(() => approvalAtLastStep);
            return result;
          },
          addMember: async (room, ...args) => {
            approvalAtLastStep = true;
            await waitFor(() => removalFinished);
            return real(room, "addMember", ...args);
          },
        },
        async () => {
          const results = await Promise.allSettled([
            (async () => {
              expect((await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(200);
              expect(await rows(spaceId, jordanId)).toBe(0);
              removalFinished = true;
            })(),
            (async () => {
              await waitFor(() => removedInRoom);
              expect((await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`)).status).toBe(200);
            })(),
          ]);
          for (const result of results) if (result.status === "rejected") throw result.reason;
        },
      );
      expect(await status(jordan, spaceId)).toBe(200);
      expect(await rows(spaceId, jordanId)).toBe(1);
    });

    it("drops a stale list row when a second removal lands between the room check and the write", async () => {
      const { maya, spaceId, jordan, jordanId } = await member();
      await env.DB.prepare(
        "INSERT INTO join_requests (space_id, user_id, name, note, created_at) VALUES (?, ?, 'Jordan', NULL, ?)",
      )
        .bind(spaceId, jordanId, Date.now())
        .run();
      let first = true;
      let second = true;
      let nested = false;
      await withRoom(
        {
          // The first removal's room step, then an approval that puts them back before its list delete.
          removeMember: async (room, ...args) => {
            const result = await real(room, "removeMember", ...args);
            if (first) {
              first = false;
              await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`);
            }
            return result;
          },
          // The list says "in the room" once, and then the second removal runs whole.
          isMember: async (room, ...args) => {
            const answer = await real<boolean>(room, "isMember", ...args);
            if (answer && second && !nested) {
              second = false;
              nested = true;
              await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
              nested = false;
            }
            return answer;
          },
        },
        async () => {
          await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
        },
      );
      expect(await status(jordan, spaceId)).toBe(404);
      expect(await rows(spaceId, jordanId)).toBe(0);
    });

    it("leaves a member out of the waiting list when only the support-back join failed", async () => {
      const { maya, spaceId, token } = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      const jordanId = await idOf(jordan);
      const { id: back } = (await (
        await jordan.post("/spaces", { name: "Shipnote", purpose: "Logs" })
      ).json()) as {
        id: string;
      };
      await jordan.post(`/invites/${token}/accept`);
      await env.DB.prepare("UPDATE join_requests SET mutual_space_id = ? WHERE space_id = ? AND user_id = ?")
        .bind(back, spaceId, jordanId)
        .run();
      let calls = 0;
      let answer: { ok: boolean; supportBackJoined?: boolean } | null = null;
      await withRoom(
        {
          addMember: async (room, ...args) => {
            if (++calls === 2) throw new Error("unreachable");
            return real(room, "addMember", ...args);
          },
        },
        async () => {
          const res = await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`, {
            supportBack: true,
          });
          expect(res.status).toBe(200);
          answer = (await res.json()) as typeof answer;
        },
      );
      expect(answer).toMatchObject({ ok: true, supportBackJoined: false });
      expect(await status(jordan, spaceId)).toBe(200);
      expect(await requests(maya, spaceId)).toEqual([]);
      expect(await status(maya, back)).toBe(404);
      expect(await rows(back, await idOf(maya))).toBe(0);
    });

    it("drops the owner's list row for the other space even when it can't be reached at all", async () => {
      const { maya, spaceId, token } = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      const jordanId = await idOf(jordan);
      const { id: back } = (await (
        await jordan.post("/spaces", { name: "Shipnote", purpose: "Logs" })
      ).json()) as {
        id: string;
      };
      await jordan.post(`/invites/${token}/accept`);
      await env.DB.prepare("UPDATE join_requests SET mutual_space_id = ? WHERE space_id = ? AND user_id = ?")
        .bind(back, spaceId, jordanId)
        .run();
      let down = false;
      let calls = 0;
      await withRoom(
        {
          addMember: async (room, ...args) => {
            if (++calls === 2) {
              down = true;
              throw new Error("unreachable");
            }
            return real(room, "addMember", ...args);
          },
          isMember: async (room, ...args) => {
            if (down) throw new Error("unreachable");
            return real(room, "isMember", ...args);
          },
        },
        async () => {
          const res = await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`, {
            supportBack: true,
          });
          expect(res.status).toBe(200);
        },
      );
      expect(await rows(back, await idOf(maya))).toBe(0);
      expect(await status(jordan, spaceId)).toBe(200);
    });

    it("still clears the owner from the other space on account deletion when its answer was lost", async () => {
      const { maya, spaceId, token } = await setup();
      const mayaId = await idOf(maya);
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      const jordanId = await idOf(jordan);
      const { id: back } = (await (
        await jordan.post("/spaces", { name: "Shipnote", purpose: "Logs" })
      ).json()) as {
        id: string;
      };
      await jordan.post(`/invites/${token}/accept`);
      await env.DB.prepare("UPDATE join_requests SET mutual_space_id = ? WHERE space_id = ? AND user_id = ?")
        .bind(back, spaceId, jordanId)
        .run();
      let down = false;
      let calls = 0;
      // The other space does take the owner in, and then nobody hears from it.
      await withRoom(
        {
          addMember: async (room, ...args) => {
            const result = await real(room, "addMember", ...args);
            if (++calls === 2) {
              down = true;
              throw new Error("answer lost");
            }
            return result;
          },
          isMember: async (room, ...args) => {
            if (down) throw new Error("unreachable");
            return real(room, "isMember", ...args);
          },
        },
        async () => {
          const res = await maya.post(`/spaces/${spaceId}/requests/${jordanId}/approve`, {
            supportBack: true,
          });
          expect(res.status).toBe(200);
        },
      );
      const seen = async () => {
        const { events } = (await (await jordan.get(`/spaces/${back}/events?after=0`)).json()) as {
          events: { actorId: string; type: string }[];
        };
        return events.filter((e) => e.actorId === mayaId && e.type !== "member.erased").length;
      };
      expect(await seen()).toBeGreaterThan(0);
      expect((await maya.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
      expect(await seen()).toBe(0);
    });

    it("lets someone with a stale list row leave it, even when the room says they aren't in", async () => {
      const { maya } = await setup();
      const jordan = await signIn(`jordan-${newId()}@example.com`);
      const { id: other } = (await (
        await jordan.post("/spaces", { name: "Shipnote", purpose: "Logs" })
      ).json()) as {
        id: string;
      };
      const mayaId = await idOf(maya);
      await env.DB.prepare(
        "INSERT INTO memberships (space_id, user_id, role, joined_at) VALUES (?, ?, 'supporter', ?)",
      )
        .bind(other, mayaId, Date.now())
        .run();
      expect((await maya.post(`/spaces/${other}/members/${mayaId}/remove`)).status).toBe(409);
      expect(await rows(other, mayaId)).toBe(0);
    });

    it("keeps the list and the room together when a Leave on one device crosses the link on another", async () => {
      const { spaceId, token, jordan, jordanId } = await member();
      let left = false;
      // The link's repair has written its list row. A Leave on another device then runs whole, and only
      // after that does the room take them in again.
      await withRoom(
        {
          addMember: async (room, ...args) => {
            if (!left) {
              left = true;
              expect((await jordan.post(`/spaces/${spaceId}/members/${jordanId}/remove`)).status).toBe(200);
            }
            return real(room, "addMember", ...args);
          },
        },
        async () => {
          await jordan.post(`/invites/${token}/accept`);
        },
      );
      const inRoom = (await status(jordan, spaceId)) === 200;
      expect(inRoom).toBe(true);
      expect(await rows(spaceId, jordanId)).toBe(1);
    });

    it("keeps nothing about a removed person in the room after their account is deleted", async () => {
      const { maya, spaceId, jordan, jordanId } = await member();
      await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
      expect((await jordan.post("/api/auth/delete-user", { password: PASSWORD })).status).toBe(200);
      const { runInDurableObject } = await import("cloudflare:test");
      const left = await runInDurableObject(stub(spaceId), async (_r, state) =>
        state.storage.sql.exec("SELECT user_id FROM removed").toArray(),
      );
      expect(left).toEqual([]);
    });

    it("forgets everything when the space is deleted", async () => {
      const { maya, spaceId, jordanId } = await member();
      await maya.post(`/spaces/${spaceId}/members/${jordanId}/remove`);
      await stub(spaceId).destroy();
      const { runInDurableObject } = await import("cloudflare:test");
      const left = await runInDurableObject(stub(spaceId), async (_r, state) =>
        state.storage.sql.exec("SELECT user_id FROM removed").toArray(),
      );
      expect(left).toEqual([]);
    });

    it("remembers only the owner's removals, not a supporter's", async () => {
      const { spaceId, jordan } = await member();
      const other = await signIn(`other-${newId()}@example.com`);
      const otherId = await idOf(other);
      expect((await jordan.post(`/spaces/${spaceId}/members/${otherId}/remove`)).status).toBe(200);
      expect(await stub(spaceId).addMember({ userId: otherId, role: "supporter", name: "O" })).toBe(true);
    });
  });
});

it("an invite link's token has the shape Cloudflare hides from its request logs", async () => {
  const maya = await signIn(`shape-${newId().slice(-8)}@example.com`);
  const space = (await (await maya.post("/spaces", { name: "Life", purpose: "Testing" })).json()) as {
    id: string;
  };
  const { token } = (await (await maya.post(`/spaces/${space.id}/invites`)).json()) as { token: string };
  // Cloudflare's rule for an ID in an address: 32 or more hex digits in a row (its Tail Handler page).
  expect(token).toMatch(/^[0-9a-f]{32,}$/);
});
