// In apps/app run pnpm build:web and pnpm exec wrangler dev, then node e2e/blank-page.mjs from the root.
import assert from "node:assert/strict";
import { chromium } from "playwright";

const web = process.argv[2] ?? "http://localhost:8787";
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
try {
  const page = await browser.newPage();
  const missing = await page.request.get(`${web}/_expo/missing.js`);
  assert.equal(missing.status(), 404);
  assert.equal((await page.request.get(`${web}/spaces/x`)).status(), 200);
  // A screen left out of _redirects still opens.
  assert.match(await (await page.request.get(`${web}/not-listed`)).text(), /id="root"/);

  // Reproduce a release where the browser gets the home page for the entry script.
  const home = await page.request.get(web);
  let loads = 0;
  page.on("load", () => loads++);
  await page.route("**/_expo/**/*.js", (route) => route.fulfill({ response: home }));
  await page.goto(`${web}/spaces/x`);
  const retry = page.getByRole("button", { name: "Try again" });
  await retry.waitFor({ timeout: 15000 });
  assert.equal(loads, 4);
  assert.ok(await page.getByText("Buildpair couldn’t load.").isVisible());

  await page.unroute("**/_expo/**/*.js");
  await retry.click();
  await page.waitForFunction(() => document.getElementById("root").textContent.trim());

  // A tab left open over a release: the app runs, and the script of the next screen is gone.
  const askForScreen = () =>
    page.evaluate(() => {
      const script = document.createElement("script");
      script.src = "/_expo/static/js/web/gone.js";
      document.body.append(script);
    });
  loads = 0;
  for (const wait of [1000, 2000, 4000]) {
    const reloaded = page.waitForEvent("load", { timeout: wait + 5000 });
    await askForScreen();
    await reloaded;
    await page.waitForFunction(() => document.getElementById("root").textContent.trim());
  }
  assert.equal(loads, 3);
  await askForScreen();
  await retry.waitFor();
  await page.waitForTimeout(6000);
  assert.equal(loads, 3);

  // An error the running app throws is not a loading problem.
  await retry.click();
  await page.waitForFunction(() => document.getElementById("root").textContent.trim());
  loads = 0;
  await page.evaluate(() =>
    window.dispatchEvent(
      new ErrorEvent("error", { filename: `${location.origin}/_expo/static/js/web/a.js` }),
    ),
  );
  await page.waitForTimeout(2000);
  assert.equal(loads, 0);
  assert.ok(await retry.isHidden());
  console.log("PASS missing scripts load again a few times, then ask");
} finally {
  await browser.close();
}
