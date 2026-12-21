import { describe, expect, it, vi } from "vitest";

vi.mock("expo-router", () => ({ router: {}, useLocalSearchParams: () => ({}) }));

const { inviteOpened, inviteToFollow } = await import("./invite");

const LINK = "0123456789abcdef".repeat(2);

describe("inviteToFollow", () => {
  it("follows a token in the shape the server makes", () => {
    expect(inviteToFollow(LINK)).toBe(`/join/${LINK}`);
  });

  it("doesn't follow a link the join screen has opened already", () => {
    const other = "f".repeat(32);
    inviteOpened(other);
    expect(inviteToFollow(other)).toBeNull();
    expect(inviteToFollow(LINK)).toBe(`/join/${LINK}`);
  });

  it("follows nothing else", () => {
    for (const bad of [
      undefined,
      "",
      "abc",
      `${LINK}0`,
      LINK.toUpperCase(),
      `../${LINK}`,
      "https://evil.example/x",
      "//evil.example",
      [LINK, LINK],
    ])
      expect(inviteToFollow(bad)).toBeNull();
  });
});
