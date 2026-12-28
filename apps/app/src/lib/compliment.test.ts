import { emptySpace } from "@buildpair/domain";
import type { Message } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { availableTags, canAsk, promptKey, reachedGoal, supporter } from "./compliment";

const day = 86_400_000;
const now = Date.parse("2026-12-28T12:00:00Z");
const since = new Date(now - day).toISOString();
const line = (authorId: string, seq: number, kind: Message["kind"] = "text"): Message => ({
  authorId,
  seq,
  kind,
  id: String(seq),
  body: "",
  itemId: null,
  createdAt: new Date(now).toISOString(),
});

function space() {
  const view = emptySpace();
  for (const userId of ["me", "sam", "jo", "blocked"])
    view.members[userId] = { userId, name: userId, role: userId === "me" ? "owner" : "supporter" };
  return view;
}

describe("supporter", () => {
  const pick = (view: ReturnType<typeof space>) => supporter(view, "me", new Set(["blocked"]), since);

  it("ignores me, former members, blocks, old lines, automatic ticks and reactions to others", () => {
    const view = space();
    view.former.gone = "Gone";
    view.messages = [
      { ...line("sam", 1), createdAt: new Date(now - day - 1).toISOString() },
      line("me", 2),
      line("gone", 3),
      line("blocked", 4),
      line("jo", 5, "completion"),
    ];
    view.reactions = { "2": { "🙌": ["me", "gone", "blocked"] }, "5": { "❤️": ["sam"] } };
    expect(pick(view)).toBeUndefined();
  });

  it("counts high fives, other reactions and chat, breaking ties by latest activity", () => {
    const view = space();
    view.messages = [{ ...line("me", 1), createdAt: since }, line("jo", 3), line("jo", 4, "sticker")];
    view.reactions = { "1": { "🙌": ["sam"], "❤️": ["sam"] } };
    view.reactedSeq = { "1": { sam: 5 } };
    expect(pick(view)).toBe("sam");
    view.reactedSeq = { "1": { sam: 2 } };
    expect(pick(view)).toBe("jo");
    view.messages.push(line("jo", 6));
    view.reactedSeq = { "1": { sam: 7 } };
    expect(pick(view)).toBe("jo");
  });
});

describe("when to ask", () => {
  it("leaves out compliments I gave, even when that leaves nothing", () => {
    const labels = { honest: "", keeps_me_going: "", friendly: "", great_advice: "", checks_in: "" };
    const all = availableTags(labels, []);
    expect(availableTags(labels, ["friendly"])).toEqual([
      "honest",
      "keeps_me_going",
      "great_advice",
      "checks_in",
    ]);
    expect(availableTags(labels, all)).toEqual([]);
  });

  it("only accepts my shared, still reached goal within a day", () => {
    const view = space();
    const m = { ...line("me", 1, "completion"), itemId: "goal" };
    view.items.goal = {
      id: "goal",
      kind: "goal",
      visibility: "space",
      ownerId: "me",
      status: "done",
      createdAt: since,
      parentId: null,
      title: "x",
      notes: "",
      doneOn: [],
      skippedOn: [],
      dueOn: null,
      dueTime: null,
      timesPerWeek: null,
      repeat: null,
    };
    const ask = (at = now) => reachedGoal(view, m, "me", at);
    expect(ask(now + day)).toBe(view.items.goal);
    expect(ask(now + day + 1)).toBeUndefined();
    expect(reachedGoal(view, m, "jo", now)).toBeUndefined();
    view.archived = true;
    expect(ask()).toBeUndefined();
    view.archived = false;
    view.items.goal.visibility = "owner";
    expect(ask()).toBeUndefined();
    view.items.goal.visibility = "space";
    view.items.goal.status = "open";
    expect(ask()).toBeUndefined();
  });

  it("keeps the same open question and waits 30 days across spaces from first display", () => {
    const last = { line: "a", person: "sam", shown: now, closed: false };
    expect(canAsk(null, "a", now)).toBe(true);
    expect(canAsk(last, "a", now + 1)).toBe(true);
    expect(canAsk({ ...last, closed: true }, "a", now + 1)).toBe(false);
    expect(canAsk(last, "b", now + 30 * day - 1)).toBe(false);
    expect(canAsk({ ...last, closed: true }, "b", now + 30 * day)).toBe(true);
    expect(promptKey("me")).not.toBe(promptKey("jo"));
  });
});
