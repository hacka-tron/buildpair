// Renders the seven boards (one HTML page each) to PNGs. Usage: node render.mjs <outDir>

import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const here = dirname(fileURLToPath(import.meta.url));
const out = process.argv[2];
const boards = {
  thumbnail: [1600, 1000],
  "social-cover": [1200, 630],
  "app-live": [1600, 1000],
  "landing-page": [1600, 1000],
  "phone-trio": [1600, 1000],
  "desktop-space": [1600, 1000],
  "phone-lineup": [1600, 1000],
};
const browser = await chromium.launch({ channel: "chrome" });
await Promise.all(
  Object.entries(boards).map(async ([name, [width, height]]) => {
    const c = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2 });
    const p = await c.newPage();
    await p.goto("file://" + join(here, name + ".html"));
    await p.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all([...document.images].map((i) => i.decode()));
    });
    await p.screenshot({ path: join(out, name + ".png") });
    await c.close();
  }),
);
await browser.close();
