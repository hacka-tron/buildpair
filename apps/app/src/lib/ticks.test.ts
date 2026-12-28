import type { Item } from "@buildpair/protocol";
import type { Change } from "@buildpair/sync";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const {
  currentNotice,
  deleteLater,
  dismiss,
  dropReminders,
  holdReminders,
  isTicked,
  notify,
  remind,
  shownAsNotification,
  skipItem,
  toggle,
  flushDeletes,
  REMINDER_MS,
  SETTLE_MS,
  UNDO_MS,
} = await import("./ticks");

const item = (over: Partial<Item> = {}): Item => ({
  id: "01JZ8Q2V9W3X4Y5Z6A7B8C9D00",
  kind: "todo",
  title: "Call the bank",
  ownerId: "me",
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
  createdAt: "2026-10-16T09:00:00.000Z",
  ...over,
});

afterEach(() => vi.useRealTimers());

describe("ticks", () => {
  it("ticks an open item and takes the tick back from a finished one", () => {
    const sent: Change[] = [];
    const apply = (c: Change) => {
      sent.push(c);
      return null;
    };
    toggle(item(), "2026-10-16", apply);
    toggle(item({ status: "done", doneOn: ["2026-10-16"] }), "2026-10-16", apply);
    toggle(item({ status: "wont" }), "2026-10-16", apply);
    expect(sent.map((c) => c.type)).toEqual(["item.complete", "item.reopen", "item.reopen"]);
  });

  it("counts a habit as ticked only for the day it was ticked", () => {
    const habit = item({ kind: "habit", timesPerWeek: 3, doneOn: ["2026-10-15"] });
    expect(isTicked(habit, "2026-10-16")).toBe(false);
    expect(isTicked(habit, "2026-10-15")).toBe(true);
  });

  it("sends a delete only after the Undo notice, and not at all after Undo", () => {
    vi.useFakeTimers();
    const send = vi.fn(() => null);
    deleteLater(["a"], "Deleted", send);
    vi.advanceTimersByTime(UNDO_MS - 1);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledTimes(1);
    // Closing the page sends what's waiting at once.
    const later = vi.fn(() => null);
    deleteLater(["b"], "Deleted", later);
    flushDeletes();
    expect(later).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(UNDO_MS + SETTLE_MS);
    expect(later).toHaveBeenCalledTimes(1);
  });
});

describe("skipping", () => {
  const apply = () => {
    const sent: Change[] = [];
    return {
      sent,
      apply: (c: Change) => {
        sent.push(c);
        return null;
      },
    };
  };

  it("shows Undo for five seconds, and Undo sends the unskip for the same day", () => {
    vi.useFakeTimers();
    const { sent, apply: send } = apply();
    const bins = item({ dueOn: "2026-10-16", repeat: { kind: "days", every: 1 } });
    expect(skipItem(bins, "2026-10-16", "busy", send)).toBeNull();
    expect(sent).toEqual([
      { type: "item.skip", payload: { itemId: bins.id, on: "2026-10-16", reason: "busy" } },
    ]);
    const shown = currentNotice();
    expect(shown?.text).toBe("Skipped");
    vi.advanceTimersByTime(UNDO_MS - 1);
    expect(currentNotice()).toBe(shown);
    shown?.undo?.();
    expect(sent.at(-1)).toEqual({ type: "item.unskip", payload: { itemId: bins.id, on: "2026-10-16" } });
    vi.advanceTimersByTime(1);
    expect(currentNotice()).toBeNull();
  });

  it("shows the same Undo for a habit", () => {
    vi.useFakeTimers();
    const { sent, apply: send } = apply();
    const run = item({ kind: "habit", timesPerWeek: 3 });
    expect(skipItem(run, "2026-10-16", null, send)).toBeNull();
    expect(currentNotice()?.text).toBe("Skipped");
    currentNotice()?.undo?.();
    expect(sent.at(-1)).toEqual({ type: "item.unskip", payload: { itemId: run.id, on: "2026-10-16" } });
    dismiss();
  });

  it("shows no Undo when the skip didn't happen, and says why when Undo can't", () => {
    vi.useFakeTimers();
    expect(skipItem(item(), "2026-10-16", null, () => "Nope")).toBe("Nope");
    expect(currentNotice()?.undo).toBeUndefined();
    const sent: string[] = [];
    skipItem(item(), "2026-10-16", null, (c) =>
      c.type === "item.unskip" ? "Changed since" : (sent.push(c.type), null),
    );
    currentNotice()?.undo?.();
    expect(currentNotice()?.text).toBe("Changed since");
  });
});

describe("reminders in the notice", () => {
  const open = { spaceId: "life", itemId: "a" };
  beforeEach(() => {
    dropReminders();
    dismiss();
  });

  it("shows them one after another, each for its own time", () => {
    vi.useFakeTimers();
    remind(() => "First", open);
    remind(() => "Second", { ...open, itemId: "b" });
    expect(currentNotice()).toMatchObject({ text: "First", open });
    vi.advanceTimersByTime(REMINDER_MS);
    expect(currentNotice()).toMatchObject({ text: "Second", open: { itemId: "b" } });
    vi.advanceTimersByTime(REMINDER_MS);
    expect(currentNotice()).toBeNull();
  });

  it("lets an Undo notice go first and comes back after it", () => {
    vi.useFakeTimers();
    remind(() => "Call the bank", open);
    notify("Done", () => undefined);
    expect(currentNotice()?.text).toBe("Done");
    vi.advanceTimersByTime(UNDO_MS);
    expect(currentNotice()?.text).toBe("Call the bank");
    // And doesn't push away one that is showing.
    dismiss();
    notify("Done", () => undefined);
    remind(() => "Later", open);
    expect(currentNotice()?.text).toBe("Done");
  });

  it("waits while a sheet covers it", () => {
    remind(() => "Call the bank", open);
    const close = holdReminders();
    const closeSecond = holdReminders();
    expect(currentNotice()).toBeNull();
    close();
    expect(currentNotice()).toBeNull();
    closeSecond();
    expect(currentNotice()?.text).toBe("Call the bank");
  });

  it("asks what to say each time it is about to show, and skips one that has nothing to say any more", () => {
    let text: string | null = "Call the bank is due today";
    remind(() => text, open);
    const close = holdReminders();
    text = "Call the bank was due yesterday";
    close();
    expect(currentNotice()?.text).toBe("Call the bank was due yesterday");
    const again = holdReminders();
    remind(() => "Second", { ...open, itemId: "b" });
    text = null;
    again();
    expect(currentNotice()?.text).toBe("Second");
  });

  it("is not shown again by a tab that was waiting, once a notification has shown it", () => {
    const close = holdReminders();
    remind(() => "Call the bank", open);
    remind(() => "Second", { ...open, itemId: "b" });
    shownAsNotification(open);
    close();
    // Only the other one is left to show.
    expect(currentNotice()?.text).toBe("Second");
  });

  it("is not shown by a tab that hears of it after the notification, for a minute", () => {
    vi.useFakeTimers();
    shownAsNotification(open);
    remind(() => "Call the bank", open);
    expect(currentNotice()).toBeNull();
    vi.advanceTimersByTime(61_000);
    remind(() => "Call the bank", open);
    expect(currentNotice()?.text).toBe("Call the bank");
  });

  it("forgets what notifications showed when the person signs out", () => {
    shownAsNotification(open);
    dropReminders();
    remind(() => "Call the bank", open);
    expect(currentNotice()?.text).toBe("Call the bank");
  });
});
