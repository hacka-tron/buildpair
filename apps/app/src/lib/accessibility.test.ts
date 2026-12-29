import { expect, it, vi } from "vitest";

vi.mock("react-native", () => ({ Platform: { OS: "web" } }));
const { spacePresses } = await import("./accessibility");

it("the space bar presses a switch once however long it is held, and never scrolls the page", () => {
  const press = vi.fn();
  const preventDefault = vi.fn();
  const { onKeyDown } = spacePresses(press) as { onKeyDown: (e: object) => void };
  onKeyDown({ key: " ", preventDefault });
  onKeyDown({ key: " ", repeat: true, preventDefault });
  expect(press).toHaveBeenCalledTimes(1);
  expect(preventDefault).toHaveBeenCalledTimes(2);
  // Enter is React Native Web's own.
  onKeyDown({ key: "Enter", preventDefault });
  expect(press).toHaveBeenCalledTimes(1);
});

it("the space bar does nothing on a switch that can't be pressed now", () => {
  const press = vi.fn();
  const { onKeyDown } = spacePresses(press, true) as { onKeyDown?: (e: object) => void };
  onKeyDown?.({ key: " ", preventDefault: vi.fn() });
  expect(press).not.toHaveBeenCalled();
});
