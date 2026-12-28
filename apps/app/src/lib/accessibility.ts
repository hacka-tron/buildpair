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

/** Points a screen reader at the text with this ID, on the web. A phone reads the texts of a control itself. */
export const describedBy = (id: string) =>
  (Platform.OS === "web" ? { "aria-describedby": id } : {}) as Record<string, string>;

/** The space bar presses a switch, as it must. React Native Web only does that for a button. Enter works already. */
export const spacePresses = (press: () => void): object =>
  Platform.OS === "web"
    ? {
        onKeyDown: (e: { key: string; repeat?: boolean; preventDefault: () => void }) => {
          if (e.key !== " ") return;
          e.preventDefault();
          if (!e.repeat) press();
        },
      }
    : {};
