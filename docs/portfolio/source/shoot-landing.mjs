// Takes the landing page pictures from the running site (port 8788). Usage: node shoot-landing.mjs <outDir>

import { mkdirSync } from "node:fs";
import { chromium } from "playwright";

const out = process.argv[2];
mkdirSync(out, { recursive: true });
const browser = await chromium.launch({ channel: "chrome" });
async function shot(name, viewport, scheme, fullPage) {
  const mobile = viewport.width < 500;
  const c = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    colorScheme: scheme,
    isMobile: mobile,
    hasTouch: mobile,
  });
  const p = await c.newPage();
  await p.goto("http://localhost:8788");
  await p.evaluate(() => document.fonts.ready);
  await p.waitForTimeout(3000); // the margin notes finish arriving
  await p.screenshot({ path: `${out}/${name}.png`, fullPage });
  await c.close();
}
await Promise.all([
  shot("landing-desktop-light", { width: 1440, height: 900 }, "light", false),
  shot("landing-desktop-full", { width: 1440, height: 900 }, "light", true),
  shot("landing-mobile-dark", { width: 390, height: 844 }, "dark", false),
]);
await browser.close();
