import { createContext, useContext } from "react";

/**
 * Buildpair design tokens (new look, card #260): blue, white and grey, and black in dark mode. Emoji are the only
 * other colors. The solid blue (fills: you, buttons, ticks), the outline blue (borders and focus rings) and the
 * blue for text differ in dark mode, so each has its own token.
 */
const LIGHT = {
  bg: "#FFFFFF",
  /** A quiet fill for chips, tags and wells. */
  surface: "#F2F4FD",
  sidebar: "#F2F4FD",
  /** Cards, sheets, inputs and chips that sit on the background. */
  card: "#FFFFFF",
  /** Rows under the pointer. */
  hover: "#E9EDFB",
  /** The open page's row in the sidebar. */
  navOn: "#FFFFFF",
  ink: "#151A26",
  /** Quiet text. */
  sub: "#5D6474",
  /** Hints, placeholders and quiet icons. Still readable as text. */
  faint: "#5D6474",
  line: "#E6E8EF",
  cardBorder: "#D9DDE7",
  onSolid: "#FFFFFF",
  /** The border of an unticked box or an empty field (the canvas's #8A90A0, a shade deeper so it holds 3 to 1 on the pale tint). */
  control: "#878D9E",
  /** Fills: you, primary buttons, ticks. White text sits on it. */
  onSolid: "#FFFFFF",
  solid: "#1C34B8",
  /** Borders and focus rings: everyone else, chips that are on. */
  outline: "#1C34B8",
  /** Blue words on the page. */
  blueText: "#1C34B8",
  /** Links, the pressed state, and the symbol on a tile. */
  deep: "#14268A",
  /** The pale square behind a space's letter or symbol. */
  tile: "#DEE4FC",
  tint: "#F2F4FD",
  /** The block overdue items sit in. */
  block: "#F5F7FC",
  noteInk: "#16225E",
  danger: "#B3261E",
  dangerBg: "#FDECEA",
  /** Words on a red button. */
  onDanger: "#FFFFFF",
  /** The dark floating bar (selection, undo) in either theme. */
  bar: "#151A26",
  /** Blue words on that bar. */
  onBar: "#98A5FF",
};

const DARK: typeof LIGHT = {
  bg: "#000000",
  surface: "#10172E",
  sidebar: "#10172E",
  card: "#12151D",
  hover: "#182244",
  navOn: "#1E2A57",
  ink: "#F2F4F8",
  sub: "#A3A9B8",
  faint: "#A3A9B8",
  line: "#262B38",
  cardBorder: "#262B38",
  onSolid: "#FFFFFF",
  control: "#6B7286",
  onSolid: "#FFFFFF",
  solid: "#3346DA",
  outline: "#7585F7",
  blueText: "#98A5FF",
  deep: "#B4BEFF",
  tile: "#1E2A57",
  tint: "#10172E",
  block: "#12151D",
  noteInk: "#D5DEFF",
  danger: "#F28B82",
  dangerBg: "#3A1F1F",
  onDanger: "#1A0B0A",
  bar: "#2A3040",
  onBar: "#98A5FF",
};

export type Palette = typeof LIGHT;
export type Scheme = "light" | "dark";

export const PALETTES: Record<Scheme, Palette> = { light: LIGHT, dark: DARK };

/** `?theme=dark` or `?theme=light` in a query string wins over the device setting; anything else is ignored. */
export function pickScheme(device: string | null | undefined, search = ""): Scheme {
  const forced = new URLSearchParams(search).get("theme");
  if (forced === "dark" || forced === "light") return forced;
  return device === "dark" ? "dark" : "light";
}

/**
 * The palette in use. The root layout provides it, so a change of theme re-renders only the components that
 * read it and nothing is remounted (typed text, open sheets and scroll positions stay). There is no global
 * `colors` to import: the only way to get a color is this hook, which is what makes a new component right.
 */
const PaletteContext = createContext<Palette>(LIGHT);
export const PaletteProvider = PaletteContext.Provider;
export const useColors = () => useContext(PaletteContext);

export const space = { xs: 4, sm: 8, md: 12, lg: 16, xl: 24, xxl: 32 } as const;
/** `square` is the share of a face's or tile's side that its corners round (the mark's soft square). */
export const radius = { chip: 8, control: 12, card: 12, block: 18, sheet: 16, box: 7, square: 0.29 } as const;
export const type = { title: 28, section: 17, body: 15, secondary: 13, caption: 11 } as const;

/** Width at which the app switches to the desktop layout (sidebar, side panels). */
export const WIDE = 900;
