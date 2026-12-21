import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));

import {
  NATIVE_FAMILIES,
  NOTE_NATIVE_FAMILY,
  NOTE_WEB_FAMILY,
  nativeFamily,
  noteStyle,
  WEB_FAMILY,
  weightNumber,
  withTypeface,
} from "./fonts";

describe("nativeFamily", () => {
  it("maps each weight the app uses to its own file", () => {
    expect(nativeFamily("400")).toBe(NATIVE_FAMILIES[400]);
    expect(nativeFamily("500")).toBe(NATIVE_FAMILIES[500]);
    expect(nativeFamily("600")).toBe(NATIVE_FAMILIES[600]);
    expect(nativeFamily("700")).toBe(NATIVE_FAMILIES[700]);
    expect(nativeFamily("800")).toBe(NATIVE_FAMILIES[800]);
  });
  it("reads words, numbers and nothing", () => {
    expect(weightNumber(undefined)).toBe(400);
    expect(weightNumber("normal")).toBe(400);
    expect(weightNumber("bold")).toBe(700);
    expect(weightNumber(600 as never)).toBe(600);
    expect(nativeFamily(undefined)).toBe(NATIVE_FAMILIES[400]);
    expect(nativeFamily("bold")).toBe(NATIVE_FAMILIES[700]);
  });
  it("takes the nearest shipped weight for the ones we do not ship", () => {
    expect(nativeFamily("100")).toBe(NATIVE_FAMILIES[400]);
    expect(nativeFamily("300")).toBe(NATIVE_FAMILIES[400]);
    expect(nativeFamily("900")).toBe(NATIVE_FAMILIES[800]);
    expect(nativeFamily("550" as never)).toBe(NATIVE_FAMILIES[600]);
    expect(nativeFamily("650" as never)).toBe(NATIVE_FAMILIES[700]);
  });
  it("falls back to regular for a weight that is not a number", () => {
    expect(nativeFamily("heavy" as never)).toBe(NATIVE_FAMILIES[400]);
  });
});

describe("withTypeface", () => {
  it("keeps the weight on the web, where one variable file has them all", () => {
    expect(withTypeface({ fontSize: 15, fontWeight: "700" }, "web")).toEqual({
      fontSize: 15,
      fontWeight: "700",
      fontFamily: WEB_FAMILY,
    });
  });
  it("swaps the weight for a family on a phone, and keeps the rest", () => {
    for (const os of ["ios", "android"]) {
      const out = withTypeface({ fontSize: 15, fontWeight: "600", color: "#000" }, os);
      expect(out).toEqual({ fontSize: 15, color: "#000", fontFamily: NATIVE_FAMILIES[600] });
      expect("fontWeight" in out).toBe(false);
    }
  });
  it("leaves a style that names its own family alone", () => {
    const s = { fontFamily: "Menlo", fontWeight: "700" as const };
    expect(withTypeface(s, "web")).toBe(s);
    expect(withTypeface(s, "ios")).toBe(s);
  });
  it("gives regular to text with no weight", () => {
    expect(withTypeface({}, "ios").fontFamily).toBe(NATIVE_FAMILIES[400]);
  });
});

describe("noteStyle", () => {
  it("is the serif italic by name on the web, and its own static file on a phone", () => {
    expect(noteStyle("web")).toMatchObject({ fontFamily: NOTE_WEB_FAMILY, fontStyle: "italic" });
    expect(NOTE_WEB_FAMILY).toContain("Source Serif 4");
    expect(noteStyle("ios")).toEqual({ fontFamily: NOTE_NATIVE_FAMILY });
    expect(noteStyle("android").fontStyle).toBeUndefined();
  });
  it("is left alone by withTypeface, which skips a style that names its family", () => {
    expect(withTypeface(noteStyle("web"), "web").fontFamily).toBe(NOTE_WEB_FAMILY);
    expect(withTypeface(noteStyle("ios"), "ios").fontFamily).toBe(NOTE_NATIVE_FAMILY);
  });
});
