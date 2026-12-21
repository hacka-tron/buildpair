import { autoSymbol, SPACE_ICONS } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { ICON_LABELS, ICON_PATHS, iconUri, shownSymbol, symbolFor } from "./symbols";

describe("space symbols", () => {
  it("draws and labels each of the twenty icons", () => {
    expect(Object.keys(ICON_PATHS).sort()).toEqual([...SPACE_ICONS].sort());
    expect(Object.keys(ICON_LABELS).sort()).toEqual([...SPACE_ICONS].sort());
    expect(new Set(Object.values(ICON_PATHS)).size).toBe(20);
    expect(new Set(Object.values(ICON_LABELS)).size).toBe(20);
    for (const name of SPACE_ICONS) {
      expect(ICON_PATHS[name]).toMatch(/^[MmLlHhVvCcSsQqTtAaZz0-9 .,-]+$/);
      expect(ICON_LABELS[name].length).toBeGreaterThan(2);
    }
  });

  it("builds a self-contained image with the color in it and no outside address", () => {
    const uri = iconUri("house", "#14268A");
    expect(uri.startsWith("data:image/svg+xml,")).toBe(true);
    const svg = decodeURIComponent(uri.slice("data:image/svg+xml,".length));
    expect(svg).toContain('stroke="#14268A"');
    expect(svg).toContain(`d="${ICON_PATHS.house}"`);
    expect(svg).not.toMatch(/https?:\/\/(?!www\.w3\.org\/2000\/svg)/);
    expect(svg).not.toContain("href");
  });

  it("uses the automatic symbol only when none was picked", () => {
    const picked = { kind: "emoji", value: "🌿" } as const;
    expect(symbolFor("abc", picked)).toEqual(picked);
    expect(symbolFor("abc", null)).toEqual(autoSymbol("abc"));
    expect(symbolFor("abc", undefined)).toEqual(autoSymbol("abc"));
  });

  it("trusts the live space once it has loaded, and the list before that", () => {
    const listed = { kind: "icon", name: "boat" } as const;
    const live = { kind: "emoji", value: "💪" } as const;
    expect(shownSymbol(listed, undefined)).toEqual(listed);
    expect(shownSymbol(listed, { seq: 0, symbol: null })).toEqual(listed);
    expect(shownSymbol(listed, { seq: 5, symbol: live })).toEqual(live);
    expect(shownSymbol(listed, { seq: 5, symbol: null })).toBeNull();
    expect(shownSymbol(undefined, undefined)).toBeNull();
  });
});
