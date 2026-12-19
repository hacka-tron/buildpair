import { describe, expect, it } from "vitest";
import { colorPatch } from "./space-settings";

describe("saving a space color", () => {
  it("keeps a color picked elsewhere while renaming an automatic space", () => {
    expect(colorPatch(undefined, null)).toEqual({});
    expect(colorPatch(undefined, "teal")).toEqual({});
  });

  it("keeps automatic chosen elsewhere while renaming a colored space", () => {
    expect(colorPatch(undefined, "teal")).toEqual({});
    expect(colorPatch(undefined, null)).toEqual({});
  });

  it("sends null when the owner chooses Automatic", () => {
    expect(colorPatch(null, "teal")).toEqual({ color: null });
    expect(colorPatch(null, null)).toEqual({});
  });

  it("sends a chosen color only if it differs from the saved color", () => {
    expect(colorPatch("teal", "teal")).toEqual({});
    expect(colorPatch("teal", null)).toEqual({ color: "teal" });
  });
});
