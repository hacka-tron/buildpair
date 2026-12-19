import { Command, type CommandInput, SpaceEvent } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import {
  applyEvents,
  canSee,
  decide,
  decideRemove,
  emptySpace,
  NUDGE_SAME_PERSON_MS,
  NUDGE_UNDO_GRACE_MS,
  NUDGE_UNDO_MS,
  NUDGES_PER_HOUR,
  newId,
  normalizeSpace,
  type SpaceState,
  sequence,
} from "../src";

const T0 = Date.parse("2026-10-10T09:00:00.000Z");
const iso = (ms: number) => new Date(T0 + ms).toISOString();
const cmd = (c: Omit<CommandInput, "id" | "at">, afterMs = 0) =>
  Command.parse({ id: newId(), at: iso(afterMs), ...c });

const joined = (seq: number, userId: string, name: string, role: "owner" | "supporter"): SpaceEvent => ({
  seq,
  type: "member.joined",
  actorId: userId,
  commandId: null,
  at: iso(0),
  payload: { member: { userId, role, name } },
});

/** Maya (owner), Jordan and Sam. */
function space(): SpaceState {
  return applyEvents(emptySpace(), [
    joined(1, "maya", "Maya", "owner"),
    joined(2, "jordan", "Jordan", "supporter"),
    joined(3, "sam", "Sam", "supporter"),
  ]);
}

function run(state: SpaceState, c: Command, actor: string) {
  const d = decide(state, c, actor);
  if (!d.ok) throw new Error(d.reason);
  const events = sequence(d.events, state.seq);
  return { state: applyEvents(state, events), events };
}
const nudge = (targetId: string, afterMs = 0, messageId = newId()) =>
  cmd({ type: "nudge.send", payload: { messageId, targetId } }, afterMs);
const nudges = (s: SpaceState) => s.messages.filter((m) => m.kind === "nudge");

describe("nudging", () => {
  it("posts a line from one member to another, seen by everyone", () => {
    const { state, events } = run(space(), nudge("maya"), "jordan");
    expect(nudges(state)).toMatchObject([{ authorId: "jordan", targetId: "maya", body: "", itemId: null }]);
    for (const who of ["maya", "jordan", "sam"]) expect(canSee(state, who, events[0]!)).toBe(true);
  });

  it("never lets you nudge yourself", () => {
    const d = decide(space(), nudge("jordan"), "jordan");
    expect(d.ok).toBe(false);
  });

  it("never nudges someone who isn't a member", () => {
    expect(decide(space(), nudge("stranger"), "jordan").ok).toBe(false);
    const gone = run(
      space(),
      cmd({ type: "message.send", payload: { messageId: newId(), body: "hi" } }),
      "jordan",
    ).state;
    const left = decideRemove(gone, "sam", "sam", iso(0));
    if (!left.ok) throw new Error(left.reason);
    const after = applyEvents(gone, sequence(left.events, gone.seq));
    expect(decide(after, nudge("sam"), "jordan").ok).toBe(false);
  });

  it("never lets someone outside the space nudge", () => {
    expect(decide(space(), nudge("maya"), "stranger").ok).toBe(false);
  });

  it("does nothing when the same line is sent again", () => {
    const c = nudge("maya");
    const first = run(space(), c, "jordan");
    const again = decide(first.state, c, "jordan");
    expect(again).toEqual({ ok: true, events: [] });
  });
});

describe("the limits", () => {
  it("never lets the same person be nudged twice within the wait", () => {
    const s = run(space(), nudge("maya"), "jordan").state;
    expect(decide(s, nudge("maya", NUDGE_SAME_PERSON_MS - 1), "jordan").ok).toBe(false);
    expect(decide(s, nudge("maya", NUDGE_SAME_PERSON_MS), "jordan").ok).toBe(true);
  });

  it("lets someone else nudge the same person, and you nudge someone else", () => {
    const s = run(space(), nudge("maya"), "jordan").state;
    expect(decide(s, nudge("maya", 1000), "sam").ok).toBe(true);
    expect(decide(s, nudge("sam", 1000), "jordan").ok).toBe(true);
  });

  it("never allows more than the hourly number, and frees up as the hour passes", () => {
    // Maya and Sam take turns as targets, 11 minutes apart, so only the hourly limit can say no.
    let s = space();
    for (let i = 0; i < NUDGES_PER_HOUR; i++)
      s = run(s, nudge(i % 2 ? "maya" : "sam", i * 11 * 60_000), "jordan").state;
    expect(nudges(s)).toHaveLength(NUDGES_PER_HOUR);
    const late = 55 * 60_000;
    const d = decide(s, nudge("maya", late), "jordan");
    expect(d.ok).toBe(false);
    expect(decide(s, nudge("maya", 61 * 60_000), "jordan").ok).toBe(true);
  });

  it("lets you nudge the same person again right after taking one back", () => {
    const id = newId();
    let s = run(space(), nudge("maya", 0, id), "jordan").state;
    s = run(s, cmd({ type: "nudge.undo", payload: { messageId: id } }, 1000), "jordan").state;
    expect(decide(s, nudge("maya", 2000), "jordan").ok).toBe(true);
  });

  it("never lets nudge and undo in a loop get past the hourly number", () => {
    let s = space();
    for (let i = 0; i < NUDGES_PER_HOUR; i++) {
      const id = newId();
      s = run(s, nudge("maya", i * 2000, id), "jordan").state;
      s = run(s, cmd({ type: "nudge.undo", payload: { messageId: id } }, i * 2000 + 500), "jordan").state;
    }
    expect(nudges(s)).toHaveLength(0);
    expect(decide(s, nudge("maya", 20_000), "jordan").ok).toBe(false);
    // The hour passes and it frees up.
    expect(decide(s, nudge("maya", 3_600_000 + 20_000), "jordan").ok).toBe(true);
  });

  it("keeps the memory of taken-back nudges to the hour, and forgets it when the person goes", () => {
    const id = newId();
    let s = run(space(), nudge("maya", 0, id), "jordan").state;
    s = run(s, cmd({ type: "nudge.undo", payload: { messageId: id } }, 500), "jordan").state;
    expect(s.undone.jordan).toHaveLength(1);
    // A later undo drops entries older than an hour.
    const id2 = newId();
    s = run(s, nudge("sam", 3_700_000, id2), "jordan").state;
    s = run(s, cmd({ type: "nudge.undo", payload: { messageId: id2 } }, 3_700_500), "jordan").state;
    expect(s.undone.jordan).toHaveLength(1);
    const gone = applyEvents(s, [
      {
        seq: s.seq + 1,
        type: "member.erased",
        actorId: "jordan",
        commandId: null,
        at: iso(0),
        payload: { userId: "jordan" },
      },
    ]);
    expect(gone.undone).toEqual({});
  });

  it("counts only the sender's own nudges", () => {
    let s = space();
    s = run(s, nudge("sam", 0), "maya").state;
    expect(decide(s, nudge("maya", 1000), "jordan").ok).toBe(true);
  });
});

describe("taking a nudge back", () => {
  it("removes the line for everyone, within five seconds", () => {
    const id = newId();
    const posted = run(space(), nudge("maya", 0, id), "jordan");
    const undone = run(
      posted.state,
      cmd({ type: "nudge.undo", payload: { messageId: id } }, NUDGE_UNDO_MS),
      "jordan",
    );
    expect(nudges(undone.state)).toHaveLength(0);
    // Every member gets the event.
    for (const who of ["maya", "jordan", "sam"])
      expect(canSee(undone.state, who, undone.events[0]!)).toBe(true);
  });

  it("works a little past five seconds for a slow network, and never after that", () => {
    const id = newId();
    const s = run(space(), nudge("maya", 0, id), "jordan").state;
    const undo = (afterMs: number) =>
      decide(s, cmd({ type: "nudge.undo", payload: { messageId: id } }, afterMs), "jordan");
    expect(undo(NUDGE_UNDO_MS + NUDGE_UNDO_GRACE_MS).ok).toBe(true);
    expect(undo(NUDGE_UNDO_MS + NUDGE_UNDO_GRACE_MS + 1).ok).toBe(false);
  });

  it("only works for the person who sent it, even the owner can't", () => {
    const id = newId();
    const s = run(space(), nudge("maya", 0, id), "jordan").state;
    for (const who of ["maya", "sam"])
      expect(decide(s, cmd({ type: "nudge.undo", payload: { messageId: id } }, 1000), who).ok).toBe(false);
  });

  it("only takes back nudges, never other lines", () => {
    const messageId = newId();
    const s = run(
      space(),
      cmd({ type: "message.send", payload: { messageId, body: "hello" } }),
      "jordan",
    ).state;
    const d = decide(s, cmd({ type: "nudge.undo", payload: { messageId } }, 1000), "jordan");
    expect(d).toEqual({ ok: true, events: [] });
    expect(s.messages).toHaveLength(1);
  });
});

describe("endings", () => {
  const set = (s: SpaceState, who: string, text: string) =>
    run(s, cmd({ type: "nudge.ending", payload: { text } }), who);

  it("sets, changes and clears your own ending", () => {
    let s = set(space(), "maya", "  and owes them a coffee ").state;
    expect(s.endings).toEqual({ maya: "and owes them a coffee" });
    s = set(s, "maya", "and brings snacks").state;
    expect(s.endings.maya).toBe("and brings snacks");
    s = set(s, "maya", "").state;
    expect(s.endings).toEqual({});
  });

  it("keeps each person's ending to themselves", () => {
    const s = set(set(space(), "maya", "one").state, "jordan", "two").state;
    expect(s.endings).toEqual({ maya: "one", jordan: "two" });
  });

  const text = (t: string) =>
    Command.safeParse({ id: newId(), at: iso(0), type: "nudge.ending", payload: { text: t } });

  it("never accepts more than the cap, counted in characters people see", () => {
    expect(text("a".repeat(40)).success).toBe(true);
    expect(text("a".repeat(41)).success).toBe(false);
    // An emoji is two UTF-16 units but one character.
    expect(text("😀".repeat(40)).success).toBe(true);
    expect(text("😀".repeat(41)).success).toBe(false);
  });

  it("never accepts anything but one visible line", () => {
    for (const bad of [
      "two\nlines",
      "tab\there",
      "a\u2028b",
      "a\u2029b",
      "a\u0085b",
      "a\u0000b",
      "left\u200Emark",
      "right\u200Fmark",
      "over\u202Eride",
      "iso\u2066late",
      "arabic\u061Cmark",
      "\u200B",
      "\u200D",
      "\u2800",
    ])
      expect(text(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it("still takes accented, Arabic, Hebrew, CJK and joined emoji text, and an empty one to clear", () => {
    for (const good of [
      "café au lait",
      "وقهوة على حسابي",
      "וקפה על חשבוני",
      "コーヒーをおごる",
      "👨‍👩‍👧 and cake",
      "",
    ])
      expect(text(good).success, good).toBe(true);
  });

  it("says nothing when nothing changes", () => {
    const s = set(space(), "maya", "hi").state;
    expect(decide(s, cmd({ type: "nudge.ending", payload: { text: "hi" } }), "maya")).toEqual({
      ok: true,
      events: [],
    });
    expect(decide(space(), cmd({ type: "nudge.ending", payload: { text: "" } }), "maya")).toEqual({
      ok: true,
      events: [],
    });
  });

  it("never lets a non-member set one", () => {
    expect(decide(space(), cmd({ type: "nudge.ending", payload: { text: "hi" } }), "stranger").ok).toBe(
      false,
    );
  });

  it("goes to every member, so everyone can draw the line the same way", () => {
    const r = set(space(), "maya", "hi");
    for (const who of ["maya", "jordan", "sam"]) expect(canSee(r.state, who, r.events[0]!)).toBe(true);
  });
});

describe("reactions", () => {
  it("never lets anyone react to a nudge line", () => {
    const id = newId();
    const s = run(space(), nudge("maya", 0, id), "jordan").state;
    const d = decide(s, cmd({ type: "reaction.toggle", payload: { messageId: id, emoji: "👍" } }), "maya");
    expect(d.ok).toBe(false);
  });
});

describe("leaving and erasing", () => {
  const setup = () => {
    let s = run(space(), cmd({ type: "nudge.ending", payload: { text: "and a coffee" } }), "maya").state;
    s = run(s, nudge("maya"), "jordan").state; // names Maya
    s = run(s, nudge("jordan", 0), "maya").state; // by Maya, names Jordan
    s = run(s, nudge("sam", 0), "jordan").state; // unrelated to Maya
    return s;
  };
  const gone = (type: "member.removed" | "member.erased", s: SpaceState): SpaceState =>
    applyEvents(s, [
      { seq: s.seq + 1, type, actorId: "maya", commandId: null, at: iso(0), payload: { userId: "maya" } },
    ]);

  it("erasing removes the ending, their nudges and nudges naming them", () => {
    const after = gone("member.erased", setup());
    expect(after.endings).toEqual({});
    expect(nudges(after).map((m) => [m.authorId, m.targetId])).toEqual([["jordan", "sam"]]);
  });

  it("leaving removes the ending and nudges naming them, as they have no name to show", () => {
    const after = gone("member.removed", setup());
    expect(after.endings).toEqual({});
    expect(nudges(after).some((m) => m.targetId === "maya")).toBe(false);
    // Their own nudges stay, like their other messages.
    expect(nudges(after).some((m) => m.authorId === "maya")).toBe(true);
  });
});

describe("older saved data", () => {
  it("loads a snapshot without endings", () => {
    const old = {
      ...space(),
      messages: [
        {
          id: newId(),
          seq: 4,
          authorId: "jordan",
          kind: "text",
          body: "hi",
          itemId: null,
          createdAt: iso(0),
        },
      ],
    } as unknown as SpaceState;
    delete (old as Partial<SpaceState>).endings;
    const s = normalizeSpace(old);
    expect(s.endings).toEqual({});
    expect(s.messages[0]?.targetId).toBeUndefined();
  });

  it("reads a stored message event saved without a target", () => {
    const stored = {
      seq: 4,
      type: "message.posted",
      actorId: "jordan",
      commandId: null,
      at: iso(0),
      payload: {
        message: {
          id: newId(),
          seq: 4,
          authorId: "jordan",
          kind: "text",
          body: "hi",
          itemId: null,
          createdAt: iso(0),
        },
      },
    };
    const event = SpaceEvent.parse(stored);
    expect(event.type === "message.posted" && event.payload.message.targetId).toBeUndefined();
  });
});
