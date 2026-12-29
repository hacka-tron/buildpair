import { useIsFocused } from "expo-router";
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";

/**
 * Whether the person can see Buildpair right now: on the web the page is visible (not a background tab, not a
 * minimized window), on a phone the app is active. A space open where nobody looks is not being read.
 */
type Doc = {
  visibilityState?: string;
  addEventListener(name: string, fn: () => void): void;
  removeEventListener(name: string, fn: () => void): void;
};

const page = (): Doc | null => {
  const d = (globalThis as { document?: Doc }).document;
  return d && typeof d.visibilityState === "string" && typeof d.addEventListener === "function" ? d : null;
};

export function inViewNow(): boolean {
  const d = page();
  if (d) return d.visibilityState === "visible";
  // A phone's state can be unknown for a moment at start, and then the app is in front.
  return AppState.currentState !== "background" && AppState.currentState !== "inactive";
}

/** Calls `fn` whenever that may have changed. Returns what stops it. */
export function watchInView(fn: () => void): () => void {
  const d = page();
  if (d) {
    d.addEventListener("visibilitychange", fn);
    return () => d.removeEventListener("visibilitychange", fn);
  }
  const sub = AppState.addEventListener("change", fn);
  return () => sub.remove();
}

export function useInView(): boolean {
  return useSyncExternalStore(watchInView, inViewNow, () => true);
}

/**
 * Whether the person is looking at this screen: Buildpair is in view and the screen is the one in front, not one
 * under another screen in the stack. What is read or seen is marked only then.
 */
export function useLooking(): boolean {
  const focused = useIsFocused();
  return useInView() && focused;
}
