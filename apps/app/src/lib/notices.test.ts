import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NoticeSettings, NoticeState } from "./api";

const getNotices = vi.fn();
const setNotices = vi.fn();
const muteSpace = vi.fn();
class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}
vi.mock("./api", () => ({ ApiError, getNotices, setNotices, muteSpace }));
vi.mock("./zone", () => ({ knownZone: () => "Europe/Berlin" }));
// The hook, called outside a component: its effect runs at once, and it reads the present value.
vi.mock("react", () => ({
  useEffect: (run: () => void) => void run(),
  useSyncExternalStore: (_: unknown, get: () => unknown) => get(),
}));
vi.mock("react-native", () => ({ AppState: { addEventListener: () => ({ remove: () => undefined }) } }));

const { changeMute, changeNotices, noticesSnapshot, refreshNotices, resetNotices, useNotices } = await import(
  "./notices"
);

const FIRST: NoticeSettings = {
  reminders: true,
  messages: true,
  requests: true,
  highFives: false,
  quiet: false,
  from: "22:00",
  until: "07:00",
};
const state = (set: Partial<NoticeSettings> = {}, muted: string[] = []): NoticeState => ({
  settings: { ...FIRST, ...set },
  muted,
});
const offline = () => new ApiError(0, "offline", "Couldn't reach Buildpair. Check your connection.");
/** Answers that arrive when the test says so, in the order they were asked for. */
function later(fn: typeof getNotices) {
  const sent: { answer: (v: NoticeState) => void; fail: (e: Error) => void }[] = [];
  fn.mockImplementation(() => new Promise((answer, fail) => sent.push({ answer, fail })));
  return sent;
}
const settle = () => new Promise((r) => setTimeout(r, 0));
const muted = () => [...noticesSnapshot().muted];

beforeEach(() => {
  for (const fn of [getNotices, setNotices, muteSpace]) fn.mockReset();
  resetNotices();
});

describe("notification settings", () => {
  it("shows nothing before they are known, and a change before that does nothing", async () => {
    const asked = later(getNotices);
    const loading = refreshNotices("maya");
    expect(noticesSnapshot().settings).toBeNull();
    await changeNotices({ reminders: false });
    expect(setNotices).not.toHaveBeenCalled();
    await settle();
    asked[0]!.answer(state({ highFives: true }, ["life"]));
    await loading;
    expect(noticesSnapshot()).toEqual({
      settings: { ...FIRST, highFives: true },
      muted: new Set(["life"]),
      error: null,
    });
    expect(getNotices).toHaveBeenCalledWith("maya");
  });

  it("says why when they can't be read, and nothing for an older server without them", async () => {
    getNotices.mockRejectedValueOnce(offline());
    await refreshNotices("maya");
    expect(noticesSnapshot()).toMatchObject({
      settings: null,
      error: { at: "settings", text: "Couldn't reach Buildpair. Check your connection." },
    });
    getNotices.mockResolvedValueOnce(state());
    await refreshNotices("maya");
    expect(noticesSnapshot()).toMatchObject({ settings: FIRST, error: null });
    resetNotices();
    getNotices.mockRejectedValueOnce(new ApiError(404, "not_found", "Nothing here."));
    await refreshNotices("maya");
    expect(noticesSnapshot()).toMatchObject({ settings: null, error: null });
  });

  it("a switch moves at once and sends only itself, with the time zone", async () => {
    getNotices.mockResolvedValueOnce(state());
    await refreshNotices("maya");
    const sent = later(setNotices);
    const saving = changeNotices({ messages: false });
    expect(noticesSnapshot().settings!.messages).toBe(false);
    await settle();
    expect(setNotices).toHaveBeenCalledWith("maya", { messages: false }, "Europe/Berlin");
    // The answer is what the server has, another device's change included.
    sent[0]!.answer(state({ messages: false, highFives: true }));
    await saving;
    expect(noticesSnapshot().settings).toEqual({ ...FIRST, messages: false, highFives: true });
  });

  it("moves back with a message when saving fails, and only that switch", async () => {
    getNotices.mockResolvedValueOnce(state());
    await refreshNotices("maya");
    const sent = later(setNotices);
    void changeNotices({ messages: false });
    const second = changeNotices({ highFives: true });
    expect(noticesSnapshot().settings).toMatchObject({ messages: false, highFives: true });
    await settle();
    sent[0]!.fail(offline());
    await settle();
    expect(noticesSnapshot()).toMatchObject({
      settings: { messages: true, highFives: true },
      error: { at: "settings", text: "Couldn't reach Buildpair. Check your connection." },
    });
    sent[1]!.answer(state({ highFives: true }));
    await second;
    expect(noticesSnapshot().settings).toEqual({ ...FIRST, highFives: true });
    // The next press takes the message away.
    void changeNotices({ highFives: false });
    expect(noticesSnapshot().error).toBeNull();
  });

  it("a failure stays while the person looks at it, and goes with a later read or when a screen opens", async () => {
    getNotices.mockResolvedValue(state());
    await refreshNotices("maya");
    const fail = async () => {
      setNotices.mockRejectedValueOnce(offline());
      const failing = changeNotices({ messages: false });
      // A read that was asked for before the failure is no answer to it.
      const reading = refreshNotices("maya");
      await failing;
      await reading;
      expect(noticesSnapshot().error).toMatchObject({ at: "settings" });
    };
    await fail();
    getNotices.mockRejectedValueOnce(offline());
    await refreshNotices("maya");
    expect(noticesSnapshot().error).not.toBeNull();
    await refreshNotices("maya");
    expect(noticesSnapshot().error).toBeNull();

    await fail();
    // Another screen is in front: nothing is asked and nothing changes.
    getNotices.mockClear();
    useNotices("maya", true, false);
    expect(getNotices).not.toHaveBeenCalled();
    expect(noticesSnapshot().error).not.toBeNull();
    // They are back, and it is gone even if this read fails too.
    getNotices.mockRejectedValueOnce(offline());
    useNotices("maya", true, true);
    expect(noticesSnapshot().error).toBeNull();
    await settle();
    expect(getNotices).toHaveBeenCalledTimes(1);
    expect(noticesSnapshot()).toMatchObject({ settings: FIRST, error: null });
  });

  it("presses go one after another, so the last one stands", async () => {
    getNotices.mockResolvedValueOnce(state());
    await refreshNotices("maya");
    const sent = later(setNotices);
    void changeNotices({ messages: false });
    const last = changeNotices({ messages: true });
    await settle();
    expect(setNotices).toHaveBeenCalledTimes(1);
    sent[0]!.answer(state({ messages: false }));
    await settle();
    // The first answer doesn't move the switch the second press is about.
    expect(noticesSnapshot().settings!.messages).toBe(true);
    expect(setNotices).toHaveBeenCalledTimes(2);
    sent[1]!.answer(state());
    await last;
    expect(noticesSnapshot().settings!.messages).toBe(true);
  });

  it("reading again never brings back what a press just changed", async () => {
    getNotices.mockResolvedValueOnce(state());
    await refreshNotices("maya");
    const asked = later(getNotices);
    const again = refreshNotices("maya");
    await settle();
    setNotices.mockResolvedValueOnce(state({ messages: false }));
    const saving = changeNotices({ messages: false });
    asked[0]!.answer(state());
    await again;
    expect(noticesSnapshot().settings!.messages).toBe(false);
    await saving;
    expect(noticesSnapshot().settings!.messages).toBe(false);
  });

  it("mutes a space at once, and tells a failure at that space", async () => {
    getNotices.mockResolvedValueOnce(state({}, ["work"]));
    await refreshNotices("maya");
    const sent = later(muteSpace);
    const saving = changeMute("life", true);
    expect(muted()).toEqual(["work", "life"]);
    await settle();
    expect(muteSpace).toHaveBeenCalledWith("maya", "life", true, "Europe/Berlin");
    sent[0]!.fail(offline());
    await saving;
    expect(muted()).toEqual(["work"]);
    expect(noticesSnapshot().error).toMatchObject({ at: "life" });
    muteSpace.mockResolvedValueOnce(state());
    const off = changeMute("work", false);
    expect(muted()).toEqual([]);
    await off;
    expect(muteSpace).toHaveBeenLastCalledWith("maya", "work", false, "Europe/Berlin");
  });

  it("nothing of one person is shown, sent or kept for the next", async () => {
    getNotices.mockResolvedValueOnce(state({ highFives: true }, ["life"]));
    await refreshNotices("maya");
    const sent = later(setNotices);
    void changeNotices({ messages: false });
    void changeNotices({ requests: false });
    await settle();
    const asked = later(getNotices);
    const loading = refreshNotices("jordan");
    expect(noticesSnapshot()).toEqual({ settings: null, muted: new Set(), error: null });
    await settle();
    sent[0]!.answer(state({ messages: false }, ["life"]));
    await settle();
    expect(noticesSnapshot().settings).toBeNull();
    // Maya's second change was still waiting in line, and is not sent once she is gone.
    expect(setNotices).toHaveBeenCalledTimes(1);
    asked[0]!.answer(state());
    await loading;
    expect(noticesSnapshot()).toEqual({ settings: FIRST, muted: new Set(), error: null });
    resetNotices();
    expect(noticesSnapshot().settings).toBeNull();
  });
});
