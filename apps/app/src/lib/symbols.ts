import type { SpaceState } from "@buildpair/domain";
import { autoSymbol, type SpaceIcon, type SpaceSymbol } from "@buildpair/protocol";

/**
 * The drawings of the twenty space icons, as SVG path data on a 24 by 24 grid (stroke 2, round caps and joins).
 * They come from the approved canvas, and are drawn here rather than loaded, so they work offline and on
 * every platform with no outside request.
 */
export const ICON_PATHS: Record<SpaceIcon, string> = {
  house: "M4 11l8-7 8 7M6 10v10h12V10M10 20v-5h4v5",
  heart: "M12 20C5 15 3 12 3 8.5A4.5 4.5 0 0112 7a4.5 4.5 0 019 1.5C21 12 19 15 12 20z",
  boat: "M12 3v12M12 4l6 9h-6M10 7l-4 6h4M4 17h16l-2.5 4h-11z",
  dumbbell: "M3 10v4M6 7v10M18 7v10M21 10v4M6 12h12",
  flag: "M6 21V4M6 5h11l-2.5 4L17 13H6",
  pen: "M4 20l1-5L16 4l4 4L9 19z",
  code: "M8 7l-5 5 5 5M16 7l5 5-5 5",
  bulb: "M9 18h6M10 21h4M8 14a6 6 0 118 0c-.7.7-1 1.3-1 2H9c0-.7-.3-1.3-1-2z",
  book: "M12 6c-2-1.5-5-2-8-2v14c3 0 6 .5 8 2 2-1.5 5-2 8-2V4c-3 0-6 .5-8 2zM12 6v14",
  briefcase: "M4 8h16v11H4zM9 8V5h6v3M4 13h16",
  plane: "M3 11l18-7-7 17-3-7z",
  music: "M9 18V6l11-2v12M9 18a2.5 2.5 0 11-5 0 2.5 2.5 0 015 0zM20 16a2.5 2.5 0 11-5 0 2.5 2.5 0 015 0z",
  camera: "M4 8h4l1.5-3h5L16 8h4v11H4zM12 16.5a3 3 0 100-6 3 3 0 000 6z",
  leaf: "M5 19c0-9 5-14 15-15 0 10-5 15-13 14M5 21c1-5 4-8 8-10",
  cup: "M5 8h12v7a5 5 0 01-5 5h-2a5 5 0 01-5-5zM17 10h2a2 2 0 010 5h-2M9 3v2M13 3v2",
  star: "M12 3l2.7 5.8 6.3.7-4.7 4.2 1.3 6.3-5.6-3.2L6.4 20l1.3-6.3L3 9.5l6.3-.7z",
  receipt: "M6 3h12v18l-3-2-3 2-3-2-3 2zM9 8h6M9 12h6",
  lock: "M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 017 0v3",
  people:
    "M9 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM2.5 20c.5-4 3-6 6.5-6s6 2 6.5 6M16 4.5a3.5 3.5 0 010 6.5M18 14.5c2 .8 3.2 2.6 3.5 5.5",
  check: "M4 12.5l5 5L20 6.5",
};

/** What a screen reader says for each icon on the "Make it yours" sheet. */
export const ICON_LABELS: Record<SpaceIcon, string> = {
  house: "House",
  heart: "Heart",
  boat: "Sailboat",
  dumbbell: "Dumbbell",
  flag: "Flag",
  pen: "Pen",
  code: "Code",
  bulb: "Light bulb",
  book: "Book",
  briefcase: "Briefcase",
  plane: "Paper plane",
  music: "Music note",
  camera: "Camera",
  leaf: "Leaf",
  cup: "Cup",
  star: "Star",
  receipt: "Receipt",
  lock: "Lock",
  people: "Two people",
  check: "Check mark",
};

/** The icon as an image the app can draw on web, iPhone and Android: an SVG held in the address itself. */
export function iconUri(name: SpaceIcon, color: string): string {
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="192" height="192" fill="none" ` +
    `stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="${ICON_PATHS[name]}"/></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

/** What a space wears: its own pick, or the automatic one worked out from its ID. */
export function symbolFor(id: string, picked: SpaceSymbol | null | undefined): SpaceSymbol {
  return picked ?? autoSymbol(id);
}

/**
 * The symbol to show for a space on any screen. Once the space's live state has loaded it is the truth (the
 * list can lag behind a change); until then it is what the list says.
 */
export function shownSymbol(
  listed: SpaceSymbol | null | undefined,
  live?: Pick<SpaceState, "seq" | "symbol"> | undefined,
): SpaceSymbol | null {
  return live && live.seq > 0 ? (live.symbol ?? null) : (listed ?? null);
}
