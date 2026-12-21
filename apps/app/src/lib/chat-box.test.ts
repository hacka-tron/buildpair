import { describe, expect, it } from "vitest";
import { chatBox } from "./chat-box";

const base = { loaded: true, draft: "hi", spaceName: "Gym" };

describe("chatBox", () => {
  it("sends the trimmed draft once loaded", () => {
    expect(chatBox({ ...base, draft: "  hi there \n" }).body).toBe("hi there");
    expect(chatBox(base).placeholder).toBe("Message Gym…");
  });

  it("sends nothing before the space has loaded, and says why", () => {
    const box = chatBox({ ...base, loaded: false });
    expect(box.body).toBeNull();
    expect(box.placeholder).toMatch(/Loading/);
  });

  it("sends nothing for an empty or blank draft", () => {
    expect(chatBox({ ...base, draft: "" }).body).toBeNull();
    expect(chatBox({ ...base, draft: " \n\t " }).body).toBeNull();
  });

  it("falls back to a plain placeholder with no space name, and keeps a very long draft whole", () => {
    expect(chatBox({ ...base, spaceName: "" }).placeholder).toBe("Message the space…");
    const long = "x".repeat(10_000);
    expect(chatBox({ ...base, draft: long }).body).toBe(long);
  });
});
