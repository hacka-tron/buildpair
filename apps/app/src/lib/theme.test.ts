import { describe, expect, it } from "vitest";
import { PALETTES, pickScheme } from "./theme";

describe("pickScheme", () => {
  it("follows the device when nothing is forced", () => {
    expect(pickScheme("dark")).toBe("dark");
    expect(pickScheme("light")).toBe("light");
    expect(pickScheme(null)).toBe("light");
    expect(pickScheme(undefined, "?x=1")).toBe("light");
  });
  it("lets ?theme win over the device, on either side", () => {
    expect(pickScheme("light", "?theme=dark")).toBe("dark");
    expect(pickScheme("dark", "?theme=light")).toBe("light");
    expect(pickScheme("dark", "?a=1&theme=light&b=2")).toBe("light");
  });
  it("ignores values that are not a theme, near misses included", () => {
    expect(pickScheme("dark", "?theme=Dark")).toBe("dark");
    expect(pickScheme("dark", "?theme=")).toBe("dark");
    expect(pickScheme("light", "?theme=darker")).toBe("light");
    expect(pickScheme("light", "?theme=dark%20")).toBe("light");
  });
});

describe("PALETTES", () => {
  it("names the same tokens in both themes and holds colors only", () => {
    expect(Object.keys(PALETTES.dark).sort()).toEqual(Object.keys(PALETTES.light).sort());
    for (const p of Object.values(PALETTES))
      for (const v of Object.values(p)) expect(v).toMatch(/^#[0-9A-F]{6}$/);
  });
  it("is the same object each time, so components reading it are not told of a change that did not happen", () => {
    expect(PALETTES.dark).toBe(PALETTES.dark);
    expect(PALETTES.dark).not.toBe(PALETTES.light);
  });
});
