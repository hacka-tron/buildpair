import { afterEach, describe, expect, it, vi } from "vitest";

const app = { currentState: "active" as string, listeners: [] as (() => void)[] };
vi.mock("react-native", () => ({
  AppState: {
    get currentState() {
      return app.currentState;
    },
    addEventListener: (_: string, fn: () => void) => {
      app.listeners.push(fn);
      return { remove: () => app.listeners.splice(app.listeners.indexOf(fn), 1) };
    },
  },
}));
vi.mock("expo-router", () => ({ useIsFocused: () => true }));
const { inViewNow, watchInView } = await import("./in-view");

/** A page whose visibility a test can change. */
function page(state: string) {
  const listeners = new Set<() => void>();
  const doc = {
    visibilityState: state,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  };
  vi.stubGlobal("document", doc);
  return {
    doc,
    listeners,
    set(next: string) {
      doc.visibilityState = next;
      for (const l of listeners) l();
    },
  };
}

afterEach(() => vi.unstubAllGlobals());

describe("in view", () => {
  it("on the web, only while the page is visible, and says when that changes", () => {
    const p = page("hidden");
    expect(inViewNow()).toBe(false);
    const heard = vi.fn();
    const stop = watchInView(heard);
    p.set("visible");
    expect(inViewNow()).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);
    stop();
    expect(p.listeners.size).toBe(0);
  });

  it("on a phone, while the app is in front", () => {
    vi.stubGlobal("document", undefined);
    app.currentState = "background";
    expect(inViewNow()).toBe(false);
    const heard = vi.fn();
    const stop = watchInView(heard);
    app.currentState = "active";
    for (const l of app.listeners) l();
    expect(heard).toHaveBeenCalled();
    expect(inViewNow()).toBe(true);
    stop();
    expect(app.listeners).toHaveLength(0);
    app.currentState = "inactive";
    expect(inViewNow()).toBe(false);
  });
});

describe("what reads", () => {
  it("a space and Activity mark read only while in view and the screen in front", async () => {
    const { readFileSync } = await import("node:fs");
    for (const file of ["../app/spaces/[id].tsx", "../app/activity.tsx"]) {
      const source = readFileSync(new URL(file, import.meta.url), "utf8");
      expect(source).toContain("useLooking()");
      expect(source).not.toMatch(/\buseInView\(/);
    }
  });
});
