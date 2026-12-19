import { Platform } from "react-native";

// React Native on phones supports aria-selected but has no aria-pressed or aria-current.
export function pressedState(on?: boolean) {
  return {
    "aria-pressed": Platform.OS === "web" ? on : undefined,
    "aria-selected": Platform.OS !== "web" ? on : undefined,
  };
}

export function currentPageState(on: boolean) {
  return {
    "aria-current": Platform.OS === "web" && on ? "page" : undefined,
    "aria-selected": Platform.OS !== "web" ? on : undefined,
  } as const;
}
