import type { Message } from "@buildpair/protocol";
import { describe, expect, it } from "vitest";
import { cheersByItem } from "./cheers";

const done = (id: string, itemId: string | null, kind: Message["kind"] = "completion"): Message => ({
  id,
  seq: 1,
  authorId: "jordan",
  kind,
  body: "x",
  itemId,
  createdAt: "2026-12-21T18:15:00.000Z",
});

describe("cheersByItem", () => {
  it("lists who high fived each finished item, once each", () => {
    const messages = [done("m1", "i1"), done("m2", "i2")];
    const reactions = { m1: { "🙌": ["sam", "priya", "sam"], "❤️": ["maya"] }, m2: {} };
    expect(cheersByItem(messages, reactions, new Set()).get("i1")).toEqual(["sam", "priya"]);
    expect(cheersByItem(messages, reactions, new Set()).has("i2")).toBe(false);
  });

  it("leaves out people you blocked, and lines that aren't finished items", () => {
    const messages = [done("m1", "i1"), done("m3", "i3", "text"), done("m4", null)];
    const reactions = { m1: { "🙌": ["sam", "priya"] }, m3: { "🙌": ["sam"] }, m4: { "🙌": ["sam"] } };
    const by = cheersByItem(messages, reactions, new Set(["sam"]));
    expect(by.get("i1")).toEqual(["priya"]);
    expect(by.has("i3")).toBe(false);
    expect(by.size).toBe(1);
  });

  it("joins the cheers of a repeating item's several completions", () => {
    const messages = [done("m1", "i1"), done("m2", "i1")];
    const reactions = { m1: { "🙌": ["sam"] }, m2: { "🙌": ["sam", "priya"] } };
    expect(cheersByItem(messages, reactions, new Set()).get("i1")).toEqual(["sam", "priya"]);
  });
});
