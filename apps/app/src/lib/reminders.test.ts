import { emptySpace, isTimeZone, type SpaceState } from "@buildpair/domain";
import type { InboxClientMessage, Item } from "@buildpair/protocol";
import { beforeEach, describe, expect, it, vi } from "vitest";

const stored = new Map<string, string>();
vi.mock("./storage", () => ({
  kvStorage: {
    get: async (k: string) => stored.get(k) ?? null,
    set: async (k: string, v: string) => void stored.set(k, v),
  },
}));
// The hook, called outside a component, reads the present value.
vi.mock("react", () => ({
  useEffect: vi.fn(),
  useSyncExternalStore: (_: unknown, get: () => unknown) => get(),
}));

const knownZone = vi.fn((): string | undefined => "Europe/Berlin");
vi.mock("./zone", () => ({ knownZone: () => knownZone() }));

const lib = await import("./reminders");
const {
  connectReminders,
  mergeReminders,
  reminderLabel,
  reminderText,
  resetReminders,
  setReminder,
  showDue,
} = lib;
const reminder = lib.useReminder;
const { currentNotice, dismiss, holdReminders } = await import("./ticks");

const A = "01JZ8Q2V9W3X4Y5Z6A7B8C9D0A";
const B = "01JZ8Q2V9W3X4Y5Z6A7B8C9D0B";
const C = "01JZ8Q2V9W3X4Y5Z6A7B8C9D0C";
const settle = () => new Promise((r) => setTimeout(r, 0));

/** An inbox that takes messages while `open`. */
function inbox(open = true) {
  const sent: Extract<InboxClientMessage, { t: "remind" }>[] = [];
  const box = {
    open,
    sent,
    send: (msg: InboxClientMessage) => {
      if (box.open && msg.t === "remind") sent.push(msg);
      return box.open;
    },
  };
  return box;
}
const unsent = (who: string) => Object.keys(JSON.parse(stored.get(`reminders-unsent:${who}`) ?? "{}"));

beforeEach(() => {
  resetReminders();
  stored.clear();
  dismiss();
});

describe("reminders on this device", () => {
  it("a device that doesn't know its zone names none, so the last known one stays", async () => {
    const box = inbox();
    connectReminders("maya", box.send);
    await settle();
    expect(box.sent.at(-1)!.zone).toBe("Europe/Berlin");
    knownZone.mockReturnValue(undefined);
    try {
      connectReminders("maya", box.send);
      await settle();
      const hello = box.sent.at(-1)!;
      setReminder("maya", "life", A, "30m");
      for (const { zone } of [hello, box.sent.at(-1)!]) {
        expect(isTimeZone(zone)).toBe(false);
        // Every server takes the message all the same: the zone is a text of 1 to 64 characters.
        expect(zone.length).toBeGreaterThan(0);
      }
      expect(lib.deviceZone()).toBe("UTC");
    } finally {
      knownZone.mockReturnValue("Europe/Berlin");
    }
  });

  it("keeps a choice made offline, also over a restart, and sends it with the time zone and when it was made", async () => {
    setReminder("maya", "life", A, "30m");
    await settle();
    expect(reminder("maya", A)).toBe("30m");
    // The app starts again.
    resetReminders();
    const box = inbox();
    connectReminders("maya", box.send);
    await settle();
    expect(box.sent[0]).toEqual({ t: "remind", zone: expect.any(String), set: {}, all: true });
    expect(box.sent[1]?.set).toEqual({
      [A]: { spaceId: "life", remind: "30m", at: expect.stringMatching(/^\d{4}-.*Z$/) },
    });
    expect(reminder("maya", A)).toBe("30m");
    // Sent is not enough. It counts once the hub says so.
    expect(unsent("maya")).toEqual([A]);
    mergeReminders("maya", { t: "reminders", reminders: { [A]: "30m" } });
    await settle();
    expect(unsent("maya")).toEqual([]);
    expect(reminder("maya", A)).toBe("30m");
  });

  it("sends again on every connect while an older server says nothing", async () => {
    const box = inbox();
    connectReminders("maya", box.send);
    await settle();
    setReminder("maya", "life", A, "at");
    connectReminders("maya", box.send);
    await settle();
    expect(box.sent.at(-1)).toMatchObject({ set: { [A]: { remind: "at" } }, all: true });
  });

  it("takes the hub's word, except over a newer choice made here", async () => {
    connectReminders("maya", inbox().send);
    await settle();
    mergeReminders("maya", { t: "reminders", reminders: { [A]: "at", [B]: "1h" }, all: true });
    setReminder("maya", "life", A, "5m");
    setReminder("maya", "life", B, null);
    mergeReminders("maya", { t: "reminders", reminders: { [A]: "at", [B]: "1h" }, all: true });
    expect([reminder("maya", A), reminder("maya", B)]).toEqual(["5m", null]);
    mergeReminders("maya", { t: "reminders", reminders: { [A]: "5m", [B]: null } });
    expect(unsent("maya")).toEqual([]);
    // Changed and taken off on another device.
    mergeReminders("maya", { t: "reminders", reminders: { [A]: "1d" } });
    expect(reminder("maya", A)).toBe("1d");
    mergeReminders("maya", { t: "reminders", reminders: {}, all: true });
    expect(reminder("maya", A)).toBeNull();
  });

  describe("when the hub overruled an unsent choice", () => {
    const mineAt = (id: string) => JSON.parse(stored.get("reminders-unsent:maya") ?? "{}")[id]?.at as string;

    it("drops it, from memory and from storage, and shows what stands", async () => {
      connectReminders("maya", inbox().send);
      await settle();
      setReminder("maya", "life", A, "1d");
      await settle();
      const at = mineAt(A);
      mergeReminders("maya", { t: "reminders", reminders: { [A]: "30m" }, overruled: { [A]: at } });
      await settle();
      expect(reminder("maya", A)).toBe("30m");
      expect(unsent("maya")).toEqual([]);
      // Not sent again on the next connect.
      const box = inbox();
      connectReminders("maya", box.send);
      await settle();
      expect(box.sent.flatMap((m) => Object.keys(m.set))).toEqual([]);
    });

    it("keeps a choice made after the one that lost, while the answer was on its way", async () => {
      connectReminders("maya", inbox().send);
      await settle();
      setReminder("maya", "life", A, "1d");
      await settle();
      const at = mineAt(A);
      await new Promise((r) => setTimeout(r, 5));
      setReminder("maya", "life", A, "5m");
      await settle();
      mergeReminders("maya", { t: "reminders", reminders: { [A]: "30m" }, overruled: { [A]: at } });
      await settle();
      expect(reminder("maya", A)).toBe("5m");
      expect(unsent("maya")).toEqual([A]);
    });

    it("leaves another tab's choice in storage alone", async () => {
      connectReminders("maya", inbox(false).send);
      await settle();
      setReminder("maya", "life", A, "1d");
      await settle();
      const at = mineAt(A);
      const mine = JSON.parse(stored.get("reminders-unsent:maya") ?? "{}");
      const later = new Date(Date.parse(at) + 5000).toISOString();
      stored.set("reminders-unsent:maya", JSON.stringify({ [A]: { ...mine[A], remind: "at", at: later } }));
      mergeReminders("maya", { t: "reminders", reminders: { [A]: "30m" }, overruled: { [A]: at } });
      await settle();
      expect(unsent("maya")).toEqual([A]);
    });
  });

  it("keeps what another tab chose offline", async () => {
    connectReminders("maya", inbox(false).send);
    await settle();
    setReminder("maya", "life", A, "at");
    // The other tab: its own memory, the same storage.
    vi.resetModules();
    const other = await import("./reminders");
    other.connectReminders("maya", inbox(false).send);
    await settle();
    other.setReminder("maya", "life", B, "1h");
    other.setReminder("maya", "life", A, "5m");
    await settle();
    // This tab hears its own, older choice was saved, and makes another.
    mergeReminders("maya", { t: "reminders", reminders: { [A]: "at" } });
    setReminder("maya", "life", C, "1d");
    await settle();
    const left = JSON.parse(stored.get("reminders-unsent:maya") ?? "{}");
    expect(left).toMatchObject({ [A]: { remind: "5m" }, [B]: { remind: "1h" }, [C]: { remind: "1d" } });
  });

  it("says so when there is no room for another", async () => {
    setReminder("maya", "life", A, "at");
    await settle();
    mergeReminders("maya", { t: "reminders", reminders: {}, full: [A] });
    await settle();
    expect(currentNotice()?.text).toMatch(/more reminders than/);
    expect(reminder("maya", A)).toBeNull();
    expect(unsent("maya")).toEqual([]);
  });

  it("sends a long list in pieces the server takes", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 230 }, (_, i) => [
        `01JZ8Q2V9W3X4Y5Z6A7B8C${String(i).padStart(4, "0")}`,
        { spaceId: "x".repeat(64), remind: "30m", at: "2026-12-21T09:00:00.000Z" },
      ]),
    );
    stored.set("reminders-unsent:maya", JSON.stringify({ ...many, broken: { remind: "soon" } }));
    const box = inbox();
    connectReminders("maya", box.send);
    await settle();
    expect(box.sent.map((m) => Object.keys(m.set).length)).toEqual([0, 100, 100, 30]);
    // The hub ignores a message longer than this.
    for (const m of box.sent) expect(JSON.stringify(m).length).toBeLessThan(20_000);
  });

  it("sends the newer choice in place of an older one when storage holds one for the item (another tab made it)", async () => {
    const box = inbox(false);
    connectReminders("maya", box.send);
    await settle();
    setReminder("maya", "life", A, "30m");
    setReminder("maya", "life", B, "1h");
    await settle();
    // The other tab, offline as well, chose again for A a little later.
    const mine = JSON.parse(stored.get("reminders-unsent:maya") ?? "{}");
    const later = new Date(Date.parse(mine[A].at) + 5000).toISOString();
    stored.set(
      "reminders-unsent:maya",
      JSON.stringify({ ...mine, [A]: { ...mine[A], remind: "1d", at: later } }),
    );
    box.open = true;
    connectReminders("maya", box.send);
    await settle();
    const sent = Object.fromEntries(box.sent.flatMap((m) => Object.entries(m.set)));
    // The older choice for A never goes out, the newer one does, and B's is untouched.
    expect(Object.fromEntries(Object.entries(sent).map(([id, c]) => [id, c.remind]))).toEqual({
      [A]: "1d",
      [B]: "1h",
    });
    expect(reminder("maya", A)).toBe("1d");
  });

  it("sends a choice when storage holds the same one, as it does for the tab that made it", async () => {
    const box = inbox();
    connectReminders("maya", box.send);
    await settle();
    setReminder("maya", "life", A, "30m");
    await settle();
    box.sent.length = 0;
    connectReminders("maya", box.send);
    await settle();
    expect(box.sent.flatMap((m) => Object.keys(m.set))).toEqual([A]);
  });

  it("never gives one person's reminders to the next", async () => {
    setReminder("maya", "life", A, "at");
    await settle();
    resetReminders();
    const box = inbox();
    connectReminders("jordan", box.send);
    await settle();
    expect(reminder("jordan", A)).toBeNull();
    expect(box.sent.every((m) => Object.keys(m.set).length === 0)).toBe(true);
    // Maya's is still hers when she is back.
    resetReminders();
    connectReminders("maya", box.send);
    await settle();
    expect(box.sent.at(-1)?.set).toHaveProperty(A);
  });
});

describe("a due reminder on screen", () => {
  const item = (over: Partial<Item> = {}) =>
    ({
      id: A,
      title: "Call the bank",
      status: "open",
      dueOn: null,
      dueTime: null,
      skippedOn: [],
      parentId: null,
      ...over,
    }) as Item;
  const space = (...items: Item[]) => {
    const listeners = new Set<() => void>();
    let view: SpaceState = { ...emptySpace(), items: Object.fromEntries(items.map((i) => [i.id, i])) };
    return {
      getSnapshot: () => ({ view }),
      subscribe: (l: () => void) => {
        listeners.add(l);
        return () => listeners.delete(l);
      },
      add(i: Item) {
        view = { ...view, items: { ...view.items, [i.id]: i } };
        for (const l of listeners) l();
      },
      remove(id: string) {
        const { [id]: _, ...rest } = view.items;
        view = { ...view, items: rest };
        for (const l of listeners) l();
      },
    };
  };
  beforeEach(async () => {
    connectReminders("maya", inbox().send);
    await settle();
  });

  it("names the item from the device's own copy and knows where it is", () => {
    showDue("maya", "life", A, space(item()));
    expect(currentNotice()).toMatchObject({
      text: "Reminder for Call the bank",
      open: { spaceId: "life", itemId: A },
    });
  });

  it("names the choice for the item's own line in the words of the chips", () => {
    expect(reminderLabel("30m", "15:00")).toBe("reminder 30 minutes before");
    expect(reminderLabel("at", "15:00")).toBe("reminder at the time");
    expect(reminderLabel("1d", null)).toBe("reminder 9:00 AM the day before");
    // Its time was taken off: it is 9:00 that day now.
    expect(reminderLabel("30m", null)).toBe("reminder 9:00 AM that day");
  });

  it("says when it is due in plain words, and cuts a very long title", () => {
    const at = (dueOn: string, dueTime: string | null, title = "Call the bank") =>
      reminderText({ title, dueOn, dueTime }, "2026-12-21");
    expect(at("2026-12-21", "15:00")).toBe("Call the bank is due today 3:00 PM");
    expect(at("2026-12-22", null)).toBe("Call the bank is due tomorrow");
    expect(at("2026-12-21", null, "x".repeat(500))).toBe(`${"x".repeat(79)}… is due today`);
  });

  it("shows nothing for an item finished here a moment ago, or after signing out", () => {
    showDue("maya", "life", A, space(item({ status: "done" })));
    expect(currentNotice()).toBeNull();
    resetReminders();
    showDue("maya", "life", A, space(item()));
    expect(currentNotice()).toBeNull();
  });

  describe("that waited while a sheet was open", () => {
    const daily = item({ dueOn: "2026-12-21", dueTime: "15:00" });
    const step = item({ parentId: B });
    const goal = item({ id: B, kind: "goal" });
    type Copy = ReturnType<typeof space>;
    it.each<[string, Item[], (s: Copy) => void]>([
      ["finished", [daily], (s) => s.add({ ...daily, status: "done" })],
      ["won't be done", [daily], (s) => s.add({ ...daily, status: "wont" })],
      ["skipped that day", [daily], (s) => s.add({ ...daily, skippedOn: ["2026-12-21"] })],
      ["rolled on to its next day", [daily], (s) => s.add({ ...daily, dueOn: "2026-12-22" })],
      ["given another time", [daily], (s) => s.add({ ...daily, dueTime: "18:00" })],
      ["deleted or moved away", [daily], (s) => s.remove(A)],
      ["a step of a goal that was finished", [step, goal], (s) => s.add({ ...goal, status: "done" })],
    ])("is dropped when the item was %s", (_, items, change) => {
      const copy = space(...items);
      // Both ways to wait: covered from the start, and put back after it showed.
      const close = holdReminders();
      showDue("maya", "life", A, copy);
      close();
      expect(currentNotice()?.text).toContain("Call the bank");
      const again = holdReminders();
      change(copy);
      again();
      expect(currentNotice()).toBeNull();
    });

    it("shows with the words that are right by then", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(2026, 11, 21, 15));
      const copy = space(daily);
      const close = holdReminders();
      showDue("maya", "life", A, copy);
      copy.add({ ...daily, title: "Call the bank again" });
      vi.setSystemTime(new Date(2026, 11, 22, 9));
      close();
      expect(currentNotice()?.text).toBe("Call the bank again was due yesterday 3:00 PM");
      vi.useRealTimers();
    });
  });

  describe("when the room says what the item had", () => {
    const old = item({ dueOn: "2026-12-20", dueTime: "15:00" });
    const now = item({ dueOn: "2026-12-21", dueTime: "15:00" });
    const told = { dueOn: "2026-12-21", dueTime: "15:00" };
    it("keeps a reminder whose copy was behind when it fired, and says the room's date", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(2026, 11, 21, 15));
      const copy = space(old);
      // A sheet is open, so it waits, and the copy catches up with the date change meanwhile.
      const close = holdReminders();
      showDue("maya", "life", A, copy, told);
      copy.add(now);
      close();
      expect(currentNotice()?.text).toBe("Call the bank is due today 3:00 PM");
      vi.useRealTimers();
    });

    it("says the room's date even if the copy has not caught up by the time it shows", () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(2026, 11, 21, 15));
      showDue("maya", "life", A, space(old), told);
      expect(currentNotice()?.text).toBe("Call the bank is due today 3:00 PM");
      vi.useRealTimers();
    });

    it("drops it when the date is changed again after the copy had caught up", () => {
      const copy = space(old);
      const close = holdReminders();
      showDue("maya", "life", A, copy, told);
      copy.add(now);
      close();
      expect(currentNotice()?.text).toContain("Call the bank");
      // A sheet opens, the reminder goes back to waiting, and the item changes again.
      const again = holdReminders();
      copy.add({ ...now, dueTime: "18:00" });
      again();
      expect(currentNotice()).toBeNull();
    });

    it("works as before with a server that does not say", () => {
      const copy = space(old);
      const close = holdReminders();
      showDue("maya", "life", A, copy);
      copy.add(now);
      close();
      expect(currentNotice()).toBeNull();
    });

    it("still shows for an item this device never had, and drops one it had that is gone", () => {
      vi.useFakeTimers();
      const copy = space();
      showDue("maya", "life", B, copy, told);
      vi.advanceTimersByTime(10_000);
      expect(currentNotice()?.text).toBe("You have a reminder");
      dismiss();
      const close = holdReminders();
      const had = space(old);
      showDue("maya", "life", A, had, told);
      had.remove(A);
      close();
      expect(currentNotice()).toBeNull();
      vi.useRealTimers();
    });
  });

  it("waits a little for an item this device doesn't have yet", () => {
    vi.useFakeTimers();
    const copy = space();
    showDue("maya", "life", A, copy);
    expect(currentNotice()).toBeNull();
    copy.add(item());
    expect(currentNotice()?.text).toBe("Reminder for Call the bank");
    dismiss();
    showDue("maya", "life", B, copy);
    vi.advanceTimersByTime(10_000);
    expect(currentNotice()?.text).toBe("You have a reminder");
    vi.useRealTimers();
  });

  it("goes from the screen when the person signs out", () => {
    showDue("maya", "life", A, space(item()));
    showDue("maya", "life", A, space(item({ title: "Second" })));
    resetReminders();
    expect(currentNotice()).toBeNull();
  });
});
