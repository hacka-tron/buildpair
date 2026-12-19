import { describe, expect, it } from "vitest";
import { parseQuickAdd } from "../src";

// Thursday, October 15 2026.
const TODAY = "2026-10-15";
const read = (text: string) => {
  const { understood: _, ...rest } = parseQuickAdd(text, TODAY);
  return rest;
};
const todo = (title: string, dueOn: string | null = null, dueTime: string | null = null) => ({
  title,
  kind: "todo",
  dueOn,
  dueTime,
  timesPerWeek: null,
  repeat: null,
});

describe("quick add: days and times", () => {
  it.each([
    ["dentist friday 3pm", todo("dentist", "2026-10-16", "15:00")],
    ["dentist on friday at 3:30 pm", todo("dentist", "2026-10-16", "15:30")],
    ["pay rent today", todo("pay rent", "2026-10-15")],
    ["call mom tonight", todo("call mom", "2026-10-15")],
    ["email Sam tomorrow", todo("email Sam", "2026-10-16")],
    ["email Sam tmrw 9am", todo("email Sam", "2026-10-16", "09:00")],
    ["groceries day after tomorrow", todo("groceries", "2026-10-17")],
    ["review thursday", todo("review", "2026-10-15")],
    ["next friday standup", todo("standup", "2026-10-23")],
    ["standup next monday", todo("standup", "2026-10-19")],
    ["haircut this weekend", todo("haircut", "2026-10-17")],
    ["renew passport in 2 weeks", todo("renew passport", "2026-10-29")],
    ["follow up in a day", todo("follow up", "2026-10-16")],
    ["taxes in 3 months", todo("taxes", "2027-01-15")],
    ["plan trip next week", todo("plan trip", "2026-10-19")],
    ["party oct 31", todo("party", "2026-10-31")],
    ["party October 31st 8pm", todo("party", "2026-10-31", "20:00")],
    ["dinner 20 nov", todo("dinner", "2026-11-20")],
    ["birthday 3rd of march", todo("birthday", "2027-03-03")],
    ["dentist on 10/20", todo("dentist", "2026-10-20")],
    ["Sun 2pm brunch", todo("brunch", "2026-10-18", "14:00")],
    ["pick up kids mon 3pm", todo("pick up kids", "2026-10-19", "15:00")],
    ["standup at 09:30", todo("standup", "2026-10-15", "09:30")],
    ["visa nov 3 2027", todo("visa", "2027-11-03")],
    ["visa 3 nov, 2027", todo("visa", "2027-11-03")],
    ["visa 2026-12-01", todo("visa", "2026-12-01")],
    ["standup at noon", todo("standup", "2026-10-15", "12:00")],
    ["lunch 12pm", todo("lunch", "2026-10-15", "12:00")],
    ["flight 12am", todo("flight", "2026-10-15", "00:00")],
    ["meet on tue", todo("meet", "2026-10-20")],
    ["call at 15:00 tomorrow", todo("call", "2026-10-16", "15:00")],
  ])("%s", (text, expected) => expect(read(text)).toEqual(expected));
});

describe("quick add: a count a week makes a habit", () => {
  it.each([
    ["gym 4x a week", 4],
    ["gym 4 times a week", 4],
    ["gym 3x/week", 3],
    ["read three times per week", 3],
    ["stretch every day", 7],
    ["meditate daily", 7],
    ["call grandma once a week", 1],
    ["swim twice a week", 2],
    ["review finances weekly", 1],
    ["vitamins 7 days a week", 7],
  ])("%s", (text, times) => {
    const r = parseQuickAdd(text, TODAY);
    expect(r).toMatchObject({ kind: "habit", timesPerWeek: times, dueOn: null, dueTime: null, repeat: null });
    expect(r.title).not.toMatch(/week|every|daily|day/i);
  });
});

describe("quick add: set days make a repeating to-do", () => {
  // TODAY is a Thursday.
  it.each([
    ["bins every monday", "bins", { kind: "week", days: [1] }, "2026-10-19", null],
    ["climb every tue and thu", "climb", { kind: "week", days: [2, 4] }, "2026-10-15", null],
    ["piano every mon, wed and fri 6pm", "piano", { kind: "week", days: [1, 3, 5] }, "2026-10-16", "18:00"],
    ["standup every weekday", "standup", { kind: "week", days: [1, 2, 3, 4, 5] }, "2026-10-15", null],
    ["long run weekends", "long run", { kind: "week", days: [0, 6] }, "2026-10-17", null],
    ["pay rent every month", "pay rent", { kind: "month" }, "2026-10-15", null],
    ["water plants every 3 days", "water plants", { kind: "days", every: 3 }, "2026-10-15", null],
    ["feed fish every other day", "feed fish", { kind: "days", every: 2 }, "2026-10-15", null],
  ])("%s", (text, title, repeat, dueOn, dueTime) => {
    expect(read(text)).toEqual({ title, kind: "todo", dueOn, dueTime, timesPerWeek: null, repeat });
  });

  it("keeps 'monthly' in the title unless it's the last word", () => {
    expect(read("monthly budget review").repeat).toBeNull();
  });
});

describe("quick add: deadlines make goals", () => {
  it.each([
    ["launch v1 by nov 21", "launch v1", "2026-11-21"],
    ["finish thesis by friday", "finish thesis", "2026-10-16"],
    ["ship pricing page before oct 30", "ship pricing page", "2026-10-30"],
    ["first 10 users due by dec 1", "first 10 users", "2026-12-01"],
    ["pay invoice by 10/30", "pay invoice", "2026-10-30"],
  ])("%s", (text, title, dueOn) =>
    expect(read(text)).toEqual({
      title,
      kind: "goal",
      dueOn,
      dueTime: null,
      timesPerWeek: null,
      repeat: null,
    }),
  );
});

describe("quick add: leaves unclear words alone", () => {
  it.each([
    "buy sun cream",
    "SAT prep",
    "march in the parade",
    "may the best idea win",
    "read chapter 2:1",
    "fix v1.5 login",
    "call 911",
    "order 3 pizzas",
    "watch Friday Night Lights",
    "file Feb 30 report",
    "read 3/4 of the book",
    "add 1/2 cup sugar",
    "check pr 4/5",
    "write weekly report",
    "daily standup notes",
    "update daily log",
    "plan weekend trip",
    "meeting at 7:30",
    "monday.com setup",
  ])("%s", (text) => {
    const r = parseQuickAdd(text, TODAY);
    if (text === "watch Friday Night Lights") {
      // A real weekday name is read; the person can undo it in the add bar.
      expect(r.dueOn).toBe("2026-10-16");
      return;
    }
    expect(r).toEqual({
      title: text,
      kind: "todo",
      dueOn: null,
      dueTime: null,
      timesPerWeek: null,
      repeat: null,
      understood: [],
    });
  });

  it("keeps a time in a goal's words, since a deadline is a day", () => {
    expect(read("launch v1 by nov 21 at 5pm")).toEqual({
      title: "launch v1 at 5pm",
      kind: "goal",
      dueOn: "2026-11-21",
      dueTime: null,
      timesPerWeek: null,
      repeat: null,
    });
  });

  it("keeps the words when the schedule is all there is", () => {
    expect(read("tomorrow")).toEqual(todo("tomorrow"));
  });

  it("drops a trailing cue word or stray punctuation from the title", () => {
    expect(read("pay bill due on 11/20").title).toBe("pay bill");
    expect(read("call friday.").title).toBe("call");
  });

  it("leaves very long text as typed, quickly", () => {
    const long = `a${" ".repeat(20000)}b`;
    const started = Date.now();
    expect(parseQuickAdd(long, TODAY).understood).toEqual([]);
    expect(parseQuickAdd(`x${" ".repeat(480)}today`, TODAY).dueOn).toBe(TODAY);
    expect(Date.now() - started).toBeLessThan(200);
  });

  it("rolls past dates into next year", () => {
    expect(read("anniversary jan 5").dueOn).toBe("2027-01-05");
  });

  it("says what it understood", () => {
    expect(parseQuickAdd("dentist friday 3pm", TODAY).understood).toEqual(["friday", "3pm"]);
  });
});

describe("quick add: odd wordings (#126)", () => {
  // Only SAT, and only when the rest isn't in capitals too, so "sat 3pm dentist" and "FRI 3pm" still work.
  it("reads 'SAT 3pm prep' as the exam, with only the time taken", () => {
    expect(read("SAT 3pm prep")).toEqual(todo("SAT prep", TODAY, "15:00"));
  });

  it.each([
    ["sat 3pm dentist", todo("dentist", "2026-10-17", "15:00")],
    ["Sat 3pm dentist", todo("dentist", "2026-10-17", "15:00")],
    ["call mom friday", todo("call mom", "2026-10-16")],
    ["dentist 2 jan 3pm", todo("dentist", "2027-01-02", "15:00")],
    ["pay rent on jan 2", todo("pay rent", "2027-01-02")],
    ["SATURDAY 3pm dentist", todo("dentist", "2026-10-17", "15:00")],
    ["FRI 3pm dentist", todo("dentist", "2026-10-16", "15:00")],
    ["CALL MOM SAT 3PM", todo("CALL MOM", "2026-10-17", "15:00")],
    ["dentist on SAT", todo("dentist", "2026-10-17")],
  ])("near miss still reads: %s", (text, expected) => expect(read(text)).toEqual(expected));

  // Kept on purpose: "Friday Night Lights" and "order 2 jan prints" can't be told apart from "call mom
  // friday" or "20 nov dinner" by a small rule, and the add box shows what was read, so one tap undoes it.
  it("keeps reading a weekday inside 'watch Friday Night Lights' (undo is one tap)", () => {
    expect(read("watch Friday Night Lights")).toMatchObject({
      title: "watch Night Lights",
      dueOn: "2026-10-16",
    });
  });

  it("keeps reading '2 jan' inside 'order 2 jan prints' (undo is one tap)", () => {
    expect(read("order 2 jan prints")).toMatchObject({ title: "order prints", dueOn: "2027-01-02" });
  });

  // Kept on purpose: "at 7:30" could be morning or evening, so it is never read alone. Another time
  // that was read does not change that; the stray one stays in the words rather than being guessed.
  it("leaves 'at 7:30' in the words when another time was read", () => {
    expect(read("dentist at 3pm at 7:30")).toEqual(todo("dentist at 7:30", TODAY, "15:00"));
    expect(read("call at 7:30 tomorrow")).toEqual(todo("call at 7:30", "2026-10-16"));
  });
});
