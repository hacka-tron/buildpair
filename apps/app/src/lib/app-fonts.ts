import { SchibstedGrotesk_400Regular } from "@expo-google-fonts/schibsted-grotesk/400Regular";
import { SchibstedGrotesk_500Medium } from "@expo-google-fonts/schibsted-grotesk/500Medium";
import { SchibstedGrotesk_600SemiBold } from "@expo-google-fonts/schibsted-grotesk/600SemiBold";
import { SchibstedGrotesk_700Bold } from "@expo-google-fonts/schibsted-grotesk/700Bold";
import { SchibstedGrotesk_800ExtraBold } from "@expo-google-fonts/schibsted-grotesk/800ExtraBold";
import { SourceSerif4_400Regular_Italic } from "@expo-google-fonts/source-serif-4/400Regular_Italic";
import { useFonts } from "expo-font";
import * as SplashScreen from "expo-splash-screen";
import { useEffect } from "react";

/**
 * Phones: the typeface is five static files, one per weight (names in lib/fonts.ts), plus the serif italic for notes. The splash screen stays up
 * until they are ready, so no screen is drawn in the system typeface and then redrawn. If they fail to load the
 * app still opens, in the system typeface. The web version of this file (app-fonts.web.ts) does nothing,
 * because the browser loads the typeface itself (public/index.html).
 */
void SplashScreen.preventAutoHideAsync();

export function useAppFonts(): boolean {
  const [loaded, error] = useFonts({
    SchibstedGrotesk_400Regular,
    SchibstedGrotesk_500Medium,
    SchibstedGrotesk_600SemiBold,
    SchibstedGrotesk_700Bold,
    SchibstedGrotesk_800ExtraBold,
    SourceSerif4_400Regular_Italic,
  });
  const ready = loaded || Boolean(error);
  useEffect(() => {
    if (ready) void SplashScreen.hideAsync();
  }, [ready]);
  return ready;
}
