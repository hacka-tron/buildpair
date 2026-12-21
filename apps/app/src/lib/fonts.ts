import { Platform, type TextStyle } from "react-native";

/**
 * Schibsted Grotesk. On the web one variable file covers every weight (see public/index.html), so the page keeps
 * `fontWeight` and the browser picks the weight. React Native on a phone picks a font file by its family name
 * alone, so there each weight is its own family and `fontWeight` is turned into the name of that family.
 */
export const WEB_FAMILY = '"Schibsted Grotesk", system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

/** The static files for phones, by the weight they are. Names are the ones the font package registers. */
export const NATIVE_FAMILIES = {
  400: "SchibstedGrotesk_400Regular",
  500: "SchibstedGrotesk_500Medium",
  600: "SchibstedGrotesk_600SemiBold",
  700: "SchibstedGrotesk_700Bold",
  800: "SchibstedGrotesk_800ExtraBold",
} as const;
type Weight = keyof typeof NATIVE_FAMILIES;
const WEIGHTS = Object.keys(NATIVE_FAMILIES).map(Number) as Weight[];

/** The number a `fontWeight` stands for ("normal" 400, "bold" 700, unset 400). */
export function weightNumber(w: TextStyle["fontWeight"]): number {
  if (w === undefined || w === "normal") return 400;
  if (w === "bold") return 700;
  const n = Number(w);
  return Number.isFinite(n) ? n : 400;
}

/** The family for a weight on a phone: the closest file we ship, 900 and 100 included. */
export function nativeFamily(w: TextStyle["fontWeight"]): string {
  const n = weightNumber(w);
  let best: Weight = 400;
  for (const c of WEIGHTS) if (Math.abs(c - n) < Math.abs(best - n)) best = c;
  // A tie (say 850) goes to the heavier one, like a browser does.
  for (const c of WEIGHTS) if (Math.abs(c - n) === Math.abs(best - n) && c > best) best = c;
  return NATIVE_FAMILIES[best];
}

/**
 * A flat style with the typeface applied. A style that names its own `fontFamily` (code, say) is left alone.
 * Italic has no file of its own (the app has none), so a phone gets a slanted regular like any other font.
 */
export function withTypeface(style: TextStyle, platform: string = Platform.OS): TextStyle {
  if (style.fontFamily) return style;
  if (platform === "web") return { ...style, fontFamily: WEB_FAMILY };
  const { fontWeight, ...rest } = style;
  return { ...rest, fontFamily: nativeFamily(fontWeight) };
}

/**
 * Source Serif 4 italic, for the notes from your people (what someone said, in their own words). One style, so
 * one family on the web and one static file on a phone. The phone's file is already slanted, so a style using
 * this family does not ask for italic again. Text with it still falls back to a serif if the file is missing.
 */
export const NOTE_WEB_FAMILY = '"Source Serif 4", Georgia, "Times New Roman", serif';
export const NOTE_NATIVE_FAMILY = "SourceSerif4_400Regular_Italic";

export function noteStyle(platform: string = Platform.OS): TextStyle {
  return platform === "web"
    ? { fontFamily: NOTE_WEB_FAMILY, fontStyle: "italic", fontWeight: "400" }
    : { fontFamily: NOTE_NATIVE_FAMILY };
}
