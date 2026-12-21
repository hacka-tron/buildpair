import type { Item } from "@buildpair/protocol";
import { describe, expect, it, vi } from "vitest";
import {
  claimOpenRow,
  closeOpenRow,
  fingerMoved,
  isScroll,
  pointerSeen,
  releaseOpenRow,
  swipeActions,
  swipeAllowed,
  touchEnded,
  touchedOutside,
  touching,
  touchMoved,
  touchStarted,
  watchSwipeAllowed,
} from "./swipe";

const today = "2026-12-19";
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
const base = { userId: "me", today, readOnly: false };

describe("swipeActions", () => {
  it("offers everything on your own open item", () => {
    expect(swipeActions({ ...base, item: item() })).toEqual({ finish: true, reschedule: true });
  });
  it("never swipes other people's items or read-only rows", () => {
    expect(swipeActions({ ...base, item: item({ ownerId: "you" }) })).toBeNull();
    expect(swipeActions({ ...base, item: item(), readOnly: true })).toBeNull();
    expect(swipeActions({ ...base, item: item(), userId: "" })).toBeNull();
    // Near miss: an owner id that only starts the same way.
    expect(swipeActions({ ...base, item: item({ ownerId: "me2" }) })).toBeNull();
    expect(swipeActions({ ...base, item: item({ ownerId: "ME" }) })).toBeNull();
  });
  it("does not finish what is already done, but can still delete it", () => {
    for (const status of ["done", "wont"] as const)
      expect(swipeActions({ ...base, item: item({ status }) })).toEqual({ finish: false, reschedule: false });
  });
  it("treats habits and repeating to-dos per day, like the circle", () => {
    const habit = item({ kind: "habit", timesPerWeek: 3 });
    expect(swipeActions({ ...base, item: habit })?.finish).toBe(true);
    expect(swipeActions({ ...base, item: { ...habit, doneOn: [today] } })).toEqual({
      finish: false,
      reschedule: true,
    });
    // Done on another day only: today is still open.
    expect(swipeActions({ ...base, item: { ...habit, doneOn: ["2026-12-18"] } })?.finish).toBe(true);
    const repeating = item({ repeat: { kind: "days", every: 2 }, dueOn: today });
    expect(swipeActions({ ...base, item: { ...repeating, doneOn: [today] } })?.finish).toBe(false);
  });
});

describe("touches", () => {
  const rect = { x: 16, y: 100, width: 358, height: 48 };
  it("tells touches on the row from touches elsewhere", () => {
    expect(touchedOutside(rect, 100, 120)).toBe(false);
    expect(touchedOutside(rect, 16, 100)).toBe(false);
    expect(touchedOutside(rect, 100, 99)).toBe(true);
    expect(touchedOutside(rect, 100, 149)).toBe(true);
    expect(touchedOutside(rect, 15, 120)).toBe(true);
    expect(touchedOutside(rect, 375, 120)).toBe(true);
  });
  it("calls mostly vertical moves a scroll, not diagonal ones that lean sideways", () => {
    expect(isScroll(2, 30)).toBe(true);
    expect(isScroll(0, -30)).toBe(true);
    expect(isScroll(30, 12)).toBe(false);
    expect(isScroll(12, 12)).toBe(false);
    expect(isScroll(0, 5)).toBe(false);
  });
});

describe("scroll or swipe", () => {
  const watch = () => {
    const seen: boolean[] = [];
    const stop = watchSwipeAllowed(() => seen.push(swipeAllowed()));
    return { seen, stop };
  };
  it("locks swiping for a mostly vertical drag, even when it drifts sideways later", () => {
    const { seen, stop } = watch();
    touchStarted(200, 400);
    touchMoved(201, 395);
    expect(seen).toEqual([]);
    // 2px sideways over 11px up: a scroll. Then 16px sideways over 80px up: still locked, told once.
    touchMoved(202, 389);
    touchMoved(216, 320);
    expect(seen).toEqual([false]);
    touchEnded();
    expect(seen).toEqual([false, true]);
    stop();
  });
  it("leaves a sideways drag alone, even if it later leans up", () => {
    const { seen, stop } = watch();
    touchStarted(200, 400);
    touchMoved(180, 398);
    touchMoved(100, 300);
    touchEnded();
    expect(seen).toEqual([]);
    stop();
  });
  it("starts fresh with each touch", () => {
    const { seen, stop } = watch();
    touchStarted(0, 0);
    touchMoved(1, 40);
    touchStarted(0, 0); // a new finger without the old one ending
    expect(seen).toEqual([false, true]);
    touchMoved(40, 2);
    touchEnded();
    expect(seen).toEqual([false, true]);
    stop();
  });
  it("never swipes for a mouse, and goes back to touch when touch is used", () => {
    const { seen, stop } = watch();
    pointerSeen("mouse");
    pointerSeen("mouse");
    expect(swipeAllowed()).toBe(false);
    pointerSeen("touch");
    expect(swipeAllowed()).toBe(true);
    expect(seen).toEqual([false, true]);
    pointerSeen("pen");
    expect(seen).toEqual([false, true]);
    stop();
  });
});

describe("one open row", () => {
  const row = (
    rect: { x: number; y: number; width: number; height: number } | null = {
      x: 0,
      y: 0,
      width: 100,
      height: 50,
    },
  ) => ({
    close: vi.fn(),
    rect: () => rect,
  });
  it("closes the first row when another opens, and not itself", () => {
    const a = row();
    const b = row();
    claimOpenRow(a);
    claimOpenRow(a);
    expect(a.close).not.toHaveBeenCalled();
    claimOpenRow(b);
    expect(a.close).toHaveBeenCalledTimes(1);
    closeOpenRow();
    expect(b.close).toHaveBeenCalledTimes(1);
    closeOpenRow();
    expect(b.close).toHaveBeenCalledTimes(1);
  });
  it("stays open for touches on it, closes for touches elsewhere and for scrolling", () => {
    const a = row();
    claimOpenRow(a);
    touchStarted(10, 10);
    touchMoved(30, 14);
    expect(a.close).not.toHaveBeenCalled();
    touchStarted(10, 80);
    expect(a.close).toHaveBeenCalledTimes(1);
    const b = row();
    claimOpenRow(b);
    touchStarted(50, 20);
    touchMoved(51, 60);
    expect(b.close).toHaveBeenCalledTimes(1);
  });
  it("closes when its position is unknown, and forgets a row that closed itself", () => {
    const a = row(null);
    claimOpenRow(a);
    touchStarted(10, 10);
    expect(a.close).toHaveBeenCalledTimes(1);
    const b = row();
    claimOpenRow(b);
    releaseOpenRow(b);
    closeOpenRow();
    expect(b.close).not.toHaveBeenCalled();
  });
});

it("knows a finger that moved from one that holds still", () => {
  touchStarted(100, 100);
  expect(fingerMoved()).toBe(false);
  touchMoved(106, 104); // a finger is never perfectly still
  expect(fingerMoved()).toBe(false);
  touchMoved(120, 100);
  expect(fingerMoved()).toBe(true);
  touchMoved(100, 100); // back where it began is still a drag
  expect(fingerMoved()).toBe(true);
  touchEnded();
  touchStarted(100, 100);
  expect(fingerMoved()).toBe(false);
  touchEnded();
});

it("tells a finger or pen from a mouse, for the right-click menu", () => {
  for (const [type, finger] of [
    ["touch", true],
    ["pen", true],
    ["mouse", false],
  ] as const) {
    pointerSeen(type);
    expect(touching()).toBe(finger);
  }
});
