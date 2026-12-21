import { router, Stack } from "expo-router";
import { StatusBar } from "expo-status-bar";
import { useEffect, useRef } from "react";
import { ActivityIndicator, type GestureResponderEvent, Platform, useColorScheme, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { useAppFonts } from "../lib/app-fonts";
import { authClient } from "../lib/auth";
import { usePerson } from "../lib/person";
import { listenToNotifications } from "../lib/push";
import { pointerSeen, touchEnded, touchMoved, touchStarted } from "../lib/swipe";
import { PALETTES, PaletteProvider, pickScheme } from "../lib/theme";
import { useInbox } from "../lib/use-space";

/** On the web, `?theme=dark` or `?theme=light` overrides the device setting (handy for checking both). */
const search = Platform.OS === "web" && typeof location !== "undefined" ? location.search : "";

const nativeTouches = {
  onTouchStartCapture: (e: GestureResponderEvent) => touchStarted(e.nativeEvent.pageX, e.nativeEvent.pageY),
  onTouchMoveCapture: (e: GestureResponderEvent) => touchMoved(e.nativeEvent.pageX, e.nativeEvent.pageY),
  onTouchEndCapture: () => touchEnded(),
  onTouchCancel: () => touchEnded(),
};

export default function RootLayout() {
  const fontsReady = useAppFonts();
  const device = useColorScheme();
  // Worked out before anything renders, so the first paint has the right palette.
  const scheme = pickScheme(device, search);
  const colors = PALETTES[scheme];
  // The web has no capture props for touches, so it listens on the page itself. It uses pointer events: while
  // the browser scrolls (touch-action pan-y) they keep coming where plain touch events can stop. A mouse
  // never swipes a row, and moving one is how we know it is the mouse in use.
  useEffect(() => {
    if (Platform.OS !== "web" || typeof document === "undefined") return;
    const touching = (e: PointerEvent) => e.pointerType !== "mouse" && e.isPrimary;
    const down = (e: PointerEvent) => {
      pointerSeen(e.pointerType);
      if (touching(e)) touchStarted(e.pageX, e.pageY);
    };
    const move = (e: PointerEvent) => {
      if (e.pointerType === "mouse") pointerSeen("mouse");
      else if (touching(e)) touchMoved(e.pageX, e.pageY);
    };
    const end = (e: PointerEvent) => touching(e) && touchEnded();
    const opts = { capture: true, passive: true };
    document.addEventListener("pointerdown", down, opts);
    document.addEventListener("pointermove", move, opts);
    document.addEventListener("pointerup", end, opts);
    document.addEventListener("pointercancel", end, opts);
    return () => {
      document.removeEventListener("pointerdown", down, true);
      document.removeEventListener("pointermove", move, true);
      document.removeEventListener("pointerup", end, true);
      document.removeEventListener("pointercancel", end, true);
    };
  }, []);
  // Pressing a notification while a tab is open brings that tab to the item or the requests.
  useEffect(() => listenToNotifications((path) => router.push(path as never)), []);
  const { data: session, isPending } = authClient.useSession();
  // Requests name the person this screen is drawn for, and the screens start again when it changes to someone else.
  const ready = usePerson(session?.user.id ?? "", !isPending);
  useInbox(session?.user.id ?? "");
  // Only the first check shows the spinner. Later checks (after signing up, say) keep the screen and its state.
  const loaded = useRef(false);
  if (!isPending) loaded.current = true;
  // On a phone the splash screen is still showing until the typeface is in, so draw nothing yet.
  if (!fontsReady) return null;
  if ((isPending && !loaded.current) || !ready) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", backgroundColor: colors.bg }}>
        <ActivityIndicator color={colors.blueText} />
      </View>
    );
  }
  const signedIn = Boolean(session);
  return (
    // The swipe on a to-do row needs the gesture root. The capture handlers only watch touches (they never
    // claim one) so a row left open closes when you touch elsewhere or scroll. On the web they would see
    // events without a position, so the page's pointer events (above) do this job there.
    <PaletteProvider value={colors}>
      <GestureHandlerRootView style={{ flex: 1 }} {...(Platform.OS === "web" ? {} : nativeTouches)}>
        <SafeAreaProvider>
          <StatusBar style={scheme === "dark" ? "light" : "dark"} />
          <Stack screenOptions={{ headerShown: false, contentStyle: { backgroundColor: colors.bg } }}>
            <Stack.Protected guard={signedIn}>
              <Stack.Screen name="index" options={{ animation: "none" }} />
              <Stack.Screen name="spaces/index" options={{ animation: "none" }} />
              <Stack.Screen name="spaces/[id]" />
              <Stack.Screen name="join/[token]" />
              <Stack.Screen name="profile" />
              <Stack.Screen name="supporting" options={{ animation: "none" }} />
              <Stack.Screen name="activity" />
              <Stack.Screen name="upcoming" options={{ animation: "none" }} />
              <Stack.Screen name="discover" options={{ animation: "none" }} />
            </Stack.Protected>
            <Stack.Protected guard={!signedIn}>
              <Stack.Screen name="sign-in" />
            </Stack.Protected>
          </Stack>
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </PaletteProvider>
  );
}
