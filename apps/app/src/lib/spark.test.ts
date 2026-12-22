import { emptySpace, type SpaceState } from "@buildpair/domain";
import type { Item, Message } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { dayIn, sparkFor, sparkLabel } from "./spark";

const UTC = "UTC";
const NOW = Date.parse("2026-10-16T12:00:00.000Z");
/** Noon UTC, `n` days before NOW. */
const at = (n: number, hh = "12:00:00") =>
  `${new Date(NOW - n * 86_400_000).toISOString().slice(0, 10)}T${hh}.000Z`;
let n = 0;
const id = () => `01JZ8Q2V9W3X4Y5Z6A7B8C${String(++n).padStart(4, "0")}`;

const item = (over: Partial<Item> = {}): Item => ({
  id: "goal1",
  kind: "goal",
  title: "Half marathon",
  ownerId: "alex",
  parentId: null,
  visibility: "space",
  status: "open",
  dueOn: null,
  dueTime: null,
  timesPerWeek: null,
  doneOn: [],
  skippedOn: [],
  notes: "",
  repeat: null,
  createdAt: at(30),
  ...over,
});

const line = (
  authorId: string,
  kind: Message["kind"],
  when: string,
  over: Partial<Message> = {},
): Message => ({
  id: id(),
  seq: 1,
  authorId,
  kind,
  body: "",
  itemId: null,
  createdAt: when,
  ...over,
});
const done = (when: string, over: Partial<Message> = {}) =>
  line("alex", "completion", when, { itemId: "goal1", ...over });
const hi = (when: string, over: Partial<Message> = {}) => line("sam", "text", when, over);

function view(messages: Message[], extra: Partial<SpaceState> = {}): SpaceState {
  return {
    ...emptySpace(),
    members: {
      alex: { userId: "alex", role: "owner", name: "Alex" },
      sam: { userId: "sam", role: "supporter", name: "Sam" },
    },
    items: { goal1: item() },
    messages,
    ...extra,
  };
}
/** Both show up on each listed day (days ago). */
const both = (...days: number[]) => days.flatMap((d) => [done(at(d)), hi(at(d, "18:00:00"))]);
const run = (v: SpaceState, now = NOW, tz = UTC) => sparkFor(v, now, tz);

describe("sparkFor", () => {
  it("shows nothing before three days", () => {
    expect(run(view(both(1, 0)))).toBeNull();
    expect(run(view([]))).toBeNull();
  });

  it("lights at three counted days, today included", () => {
    expect(run(view(both(2, 1, 0)))).toEqual({ days: 3, dimmed: false });
    expect(sparkLabel({ days: 5, dimmed: false })).toBe("Spark, 5 days running");
  });

  it("leaves today open: a run of finished days shows without today", () => {
    expect(run(view(both(3, 2, 1)))).toEqual({ days: 3, dimmed: false });
  });

  it("today adds one only once both have shown up", () => {
    expect(run(view([...both(3, 2, 1), done(at(0))]))).toEqual({ days: 3, dimmed: false });
    expect(run(view([...both(3, 2, 1), hi(at(0))]))).toEqual({ days: 3, dimmed: false });
    expect(run(view(both(3, 2, 1, 0)))).toEqual({ days: 4, dimmed: false });
  });

  it("dims after one finished missed day and keeps the number", () => {
    expect(run(view(both(4, 3, 2)))).toEqual({ days: 3, dimmed: true });
  });

  it("burns again on the day after one missed day and goes on from the old number", () => {
    // 5 days, one missed (day 1), both back today: 6, not 1 and not 5.
    expect(run(view(both(6, 5, 4, 3, 2, 0)))).toEqual({ days: 6, dimmed: false });
    // Same run, today not yet shown: dimmed at 5.
    expect(run(view(both(6, 5, 4, 3, 2)))).toEqual({ days: 5, dimmed: true });
  });

  it("ends after two finished missed days", () => {
    expect(run(view(both(5, 4, 3)))).toBeNull();
    // Later both come back: starts again at one, not lit.
    expect(run(view([...both(5, 4, 3), ...both(0)]))).toBeNull();
  });

  it("a run that never lit starts over after a missed day", () => {
    expect(run(view(both(5, 4, 2, 1)))).toBeNull();
    expect(run(view(both(6, 5, 3, 2, 1)))).toEqual({ days: 3, dimmed: false });
  });

  it("needs both people on the same day", () => {
    const apart = [done(at(3)), hi(at(2)), done(at(1)), hi(at(0)), done(at(2)), hi(at(3))];
    expect(run(view(apart))).toBeNull();
    expect(run(view([...both(2, 1), done(at(0)), hi(at(3))]))).toBeNull();
  });

  describe("what is progress", () => {
    const withThree = (progress: (when: string) => Message) =>
      view([...[2, 1, 0].flatMap((d) => [progress(at(d)), hi(at(d, "18:00:00"))])]);
    it("counts done lines, goal steps and progress updates", () => {
      expect(run(withThree((w) => done(w)))).not.toBeNull();
      expect(
        run(withThree((w) => line("alex", "update", w, { itemId: "goal1", body: "5k" }))),
      ).not.toBeNull();
      const v = withThree((w) => done(w, { itemId: "step1" }));
      v.items.step1 = item({ id: "step1", kind: "todo", parentId: "goal1" });
      expect(run(v)).not.toBeNull();
    });
    it("does not count skips, won't do, plain chat or reflections from the owner", () => {
      for (const kind of ["skip", "text", "reflection"] as const)
        expect(
          run(withThree((w) => line("alex", kind, w, { itemId: kind === "skip" ? "goal1" : null }))),
        ).toBeNull();
    });
    it("does not count someone else's done line", () => {
      expect(run(withThree((w) => line("sam", "completion", w, { itemId: "goal1" })))).toBeNull();
    });
  });

  describe("what is visible", () => {
    it("never counts items only their owner sees, on any device", () => {
      const v = view(both(2, 1, 0), { items: { goal1: item({ visibility: "owner" }) } });
      expect(run(v)).toBeNull();
      const mixed = view([...both(2, 1), ...[done(at(0), { itemId: "mine" }), hi(at(0, "18:00:00"))]], {
        items: { goal1: item(), mine: item({ id: "mine", visibility: "owner" }) },
      });
      expect(run(mixed)).toBeNull();
    });
    it("does not count a line whose item was deleted or moved away", () => {
      expect(run(view(both(2, 1, 0), { items: {} }))).toBeNull();
    });
    it("does not count a supporter line about an item only the owner sees", () => {
      const msgs = [2, 1, 0].flatMap((d) => [done(at(d)), hi(at(d), { itemId: "mine" })]);
      const v = view(msgs, { items: { goal1: item(), mine: item({ id: "mine", visibility: "owner" }) } });
      expect(run(v)).toBeNull();
    });
  });

  describe("the supporter side", () => {
    it("counts a cheer sticker from a supporter", () => {
      const v = view(
        [2, 1, 0].flatMap((d) => [done(at(d)), line("sam", "sticker", at(d, "18:00:00"), { body: "proud" })]),
      );
      expect(run(v)).toEqual({ days: 3, dimmed: false });
    });
    it("counts a nudge to the owner, not a nudge to someone else", () => {
      const nudges = (target: string) =>
        view(
          [2, 1, 0].flatMap((d) => [done(at(d)), line("sam", "nudge", at(d), { targetId: target })]),
          {
            members: {
              alex: { userId: "alex", role: "owner", name: "Alex" },
              sam: { userId: "sam", role: "supporter", name: "Sam" },
              ana: { userId: "ana", role: "supporter", name: "Ana" },
            },
          },
        );
      expect(run(nudges("alex"))).toEqual({ days: 3, dimmed: false });
      expect(run(nudges("ana"))).toBeNull();
    });
    it("lets any current supporter answer", () => {
      const v = view(
        [2, 1, 0].flatMap((d, i) => [done(at(d)), line(i % 2 ? "ana" : "sam", "text", at(d))]),
        {
          members: {
            alex: { userId: "alex", role: "owner", name: "Alex" },
            sam: { userId: "sam", role: "supporter", name: "Sam" },
            ana: { userId: "ana", role: "supporter", name: "Ana" },
          },
        },
      );
      expect(run(v)).toEqual({ days: 3, dimmed: false });
    });
    it("never shows with no supporters, and a supporter who left counts for nothing", () => {
      const left = view(both(2, 1, 0), {
        members: { alex: { userId: "alex", role: "owner", name: "Alex" } },
      });
      expect(run(left)).toBeNull();
    });
    it("does not count the owner answering themselves", () => {
      expect(run(view([2, 1, 0].flatMap((d) => [done(at(d)), line("alex", "text", at(d))])))).toBeNull();
    });
    it("ignores reactions, which carry no time", () => {
      const msgs = [2, 1, 0].map((d) => done(at(d)));
      const reactions = Object.fromEntries(msgs.map((m) => [m.id, { "👍": ["sam"] }]));
      expect(run(view(msgs, { reactions }))).toBeNull();
    });
  });

  describe("days follow the time zone", () => {
    it("splits a night at the viewer's midnight, not UTC's", () => {
      // 23:30 and 00:30 UTC are the same evening in New York (EDT, UTC-4) but two days in UTC.
      const msgs = [
        done("2026-10-13T23:30:00.000Z"),
        hi("2026-10-14T00:30:00.000Z"),
        done("2026-10-14T23:30:00.000Z"),
        hi("2026-10-15T00:30:00.000Z"),
        done("2026-10-15T23:30:00.000Z"),
        hi("2026-10-16T00:30:00.000Z"),
      ];
      const now = Date.parse("2026-10-16T15:00:00.000Z");
      expect(sparkFor(view(msgs), now, "America/New_York")).toEqual({ days: 3, dimmed: false });
      expect(sparkFor(view(msgs), now, UTC)).toBeNull();
    });
    it("reads the same instant as a different day in Auckland", () => {
      expect(dayIn(Date.parse("2026-10-16T12:30:00.000Z"), "Pacific/Auckland")).toBe("2026-10-17");
      expect(dayIn(Date.parse("2026-10-16T12:30:00.000Z"), UTC)).toBe("2026-10-16");
    });
    it("keeps days apart across a clock change", () => {
      // US clocks went back on 2026-11-01 (25-hour day). Each day is still one day.
      const days = ["2026-10-31", "2026-11-01", "2026-11-02"];
      const msgs = days.flatMap((d) => [done(`${d}T16:00:00.000Z`), hi(`${d}T20:00:00.000Z`)]);
      const now = Date.parse("2026-11-03T05:00:00.000Z");
      expect(sparkFor(view(msgs), now, "America/New_York")).toEqual({ days: 3, dimmed: false });
      // Spring forward (2026-03-08, 23-hour day) between runs of three.
      const spring = ["2026-03-07", "2026-03-08", "2026-03-09"].flatMap((d) => [
        done(`${d}T16:00:00.000Z`),
        hi(`${d}T20:00:00.000Z`),
      ]);
      expect(sparkFor(view(spring), Date.parse("2026-03-10T05:00:00.000Z"), "America/New_York")).toEqual({
        days: 3,
        dimmed: false,
      });
    });
    it("a day missed across the clock change still counts as one missed day", () => {
      const days = ["2026-10-30", "2026-10-31", "2026-11-01"];
      const msgs = days.flatMap((d) => [done(`${d}T16:00:00.000Z`), hi(`${d}T20:00:00.000Z`)]);
      // Nov 2 missed; it is now Nov 3 morning in New York.
      expect(sparkFor(view(msgs), Date.parse("2026-11-03T14:00:00.000Z"), "America/New_York")).toEqual({
        days: 3,
        dimmed: true,
      });
    });
    it("survives a bad zone name and a future-dated line", () => {
      expect(() => run(view(both(2, 1, 0)), NOW, "Not/AZone")).not.toThrow();
      expect(run(view([...both(2, 1), ...both(-3)]))).toBeNull();
    });
  });
});
