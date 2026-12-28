// In apps/app run pnpm build:web and pnpm exec wrangler dev, then node e2e/blank-page.mjs from the root.
import assert from "node:assert/strict";
import { chromium } from "playwright";

const web = process.argv[2] ?? "http://localhost:8787";
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const page = await browser.newPage();
  const missing = await page.request.get(`${web}/_expo/missing.js`);
  assert.equal(missing.status(), 404);

  // Reproduce a release where the browser gets the home page for the entry script.
  const home = await page.request.get(web);
  let loads = 0;
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) loads++;
  });
  await page.route("**/_expo/**/*.js", (route) => route.fulfill({ response: home }));
  await page.goto(`${web}/spaces/x`);
  const retry = page.getByRole("button", { name: "Try again" });
  await retry.waitFor({ timeout: 15000 });
  assert.equal(loads, 4);
  assert.ok(await page.getByText("Buildpair couldn’t load.").isVisible());

  await page.unroute("**/_expo/**/*.js");
  await retry.click();
  await page.waitForFunction(() => document.getElementById("root").textContent.trim());
  assert.equal(await page.evaluate(() => sessionStorage.getItem("buildpair-load-tries")), null);
} finally {
  await browser.close();
}
