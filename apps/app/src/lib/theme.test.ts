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

/** WCAG 2.2 relative luminance and contrast ratio of two #RRGGBB colors. */
function contrast(a: string, b: string): number {
  const lum = (hex: string) => {
    const [r, g, bl] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * bl!;
  };
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

type Token = keyof (typeof PALETTES)["light"];
/** Every surface a text color can sit on. */
const SURFACES: Token[] = ["bg", "card", "surface", "sidebar", "tint", "block"];
const WHITE = "#FFFFFF";

describe("palette contrast (WCAG 2.2 AA)", () => {
  for (const scheme of ["light", "dark"] as const) {
    const p = PALETTES[scheme];
    describe(scheme, () => {
      it("keeps body text at 4.5 to 1 on every surface", () => {
        for (const text of ["ink", "sub", "faint", "blueText", "deep", "noteInk"] as Token[])
          for (const on of SURFACES)
            expect(contrast(p[text], p[on]), `${text} on ${on}`).toBeGreaterThanOrEqual(4.5);
      });
      it("keeps the words on the hover row, the open sidebar row and a tile readable", () => {
        for (const text of ["ink", "sub", "blueText", "deep"] as Token[]) {
          expect(contrast(p[text], p.hover), `${text} on hover`).toBeGreaterThanOrEqual(4.5);
          expect(contrast(p[text], p.navOn), `${text} on navOn`).toBeGreaterThanOrEqual(4.5);
        }
        expect(contrast(p.deep, p.tile), "deep on tile").toBeGreaterThanOrEqual(4.5);
        expect(contrast(p.ink, p.tile), "ink on tile").toBeGreaterThanOrEqual(4.5);
      });
      it("reads white words on a solid blue fill, and the words on red", () => {
        expect(contrast(WHITE, p.solid)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(p.onDanger, p.danger)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(p.danger, p.bg)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(p.danger, p.card)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(p.danger, p.dangerBg)).toBeGreaterThanOrEqual(4.5);
      });
      it("reads the bar (selection and undo) and the blue on it", () => {
        expect(contrast(WHITE, p.bar)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(p.onBar, p.bar)).toBeGreaterThanOrEqual(4.5);
      });
      it("gives the border of an unticked box 3 to 1 on the page, cards, the tint and the overdue block", () => {
        for (const on of ["bg", "card", "surface", "tint", "block"] as Token[])
          expect(contrast(p.control, p[on]), `control on ${on}`).toBeGreaterThanOrEqual(3);
      });
      it("gives the outline of a face and the solid fill 3 to 1 against the page", () => {
        expect(contrast(p.outline, p.bg)).toBeGreaterThanOrEqual(3);
        expect(contrast(p.solid, p.bg)).toBeGreaterThanOrEqual(3);
      });
      it("keeps an outlined face's letter and its ring readable on its own card", () => {
        expect(contrast(p.blueText, p.card)).toBeGreaterThanOrEqual(4.5);
        expect(contrast(p.outline, p.card)).toBeGreaterThanOrEqual(3);
      });
    });
  }
});

describe("the new look", () => {
  it("has no color for each person or each space", async () => {
    const theme = await import("./theme");
    expect("personColor" in theme).toBe(false);
    expect("spaceColor" in theme).toBe(false);
    expect("SPACE_SHADES" in theme).toBe(false);
  });
});
