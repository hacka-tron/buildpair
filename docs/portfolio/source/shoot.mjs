// Takes the app pictures from the running web app (port 8081) with Chrome through Playwright.
// Usage: node shoot.mjs <seed.json> <outDir>   (seed.json is what seed.mjs printed)

import { mkdirSync, readFileSync } from "node:fs";
import { chromium } from "playwright";

const seed = JSON.parse(readFileSync(process.argv[2], "utf8"));
const out = process.argv[3];
mkdirSync(out, { recursive: true });
const APP = "http://localhost:8081";
const DESK = { width: 1440, height: 900 };
const SMALL = { width: 1180, height: 710 };
const PHONE = { width: 390, height: 844 };

const browser = await chromium.launch({ channel: "chrome" });

async function settle(p, ms = 2200) {
  await p.waitForTimeout(ms);
  await p.evaluate(() => document.fonts.ready);
  await p.waitForTimeout(300);
}

async function signedIn() {
  const c = await browser.newContext({ viewport: DESK });
  const p = await c.newPage();
  await p.goto(APP);
  await p.getByPlaceholder("you@example.com").fill(seed.maya);
  await p.getByLabel("Password").fill(seed.password);
  await p.getByText("Sign in", { exact: true }).click();
  await p.waitForURL((u) => !u.pathname.includes("sign-in"));
  await p.waitForTimeout(1500);
  const state = await c.storageState();
  await c.close();
  return state;
}

const state = await signedIn();
async function page(viewport, scheme = "light", authed = true) {
  const mobile = viewport.width < 500;
  const c = await browser.newContext({
    viewport,
    deviceScaleFactor: 2,
    colorScheme: scheme,
    isMobile: mobile,
    hasTouch: mobile,
    storageState: authed ? state : undefined,
  });
  return c.newPage();
}
async function shot(name, viewport, path, { scheme = "light", authed = true, act } = {}) {
  const p = await page(viewport, scheme, authed);
  p.on("pageerror", (e) => console.error(name, "page error:", e.message));
  await p.goto(APP + path);
  await settle(p);
  if (act) await act(p);
  await p.screenshot({ path: `${out}/${name}.png` });
  await p.context().close();
  console.log("shot", name);
}

const ship = `/spaces/${seed.shipId}`;
const sidebarSpace = ship;

const jobs = [
  shot("app-desktop-today", DESK, "/"),
  shot("app-desktop-space", DESK, ship),
  shot("app-desktop-spaces", DESK, "/spaces"),
  shot("app-desktop-invite", DESK, ship, {
    act: async (p) => {
      await p.getByText("Invite", { exact: true }).first().click();
      await p.getByText("Make an invite link").click();
      const el = p.getByText(/buildpair\.app\/join\//).first();
      await el.waitFor();
      await el.evaluate((n) => {
        n.textContent = "https://buildpair.app/join/k3f9x2qmv7ahd4tz";
      });
      await p.waitForTimeout(300);
    },
  }),
  shot("desktop-upcoming", SMALL, "/upcoming"),
  shot("desktop-supporting", SMALL, "/supporting"),
  shot("desktop-discover", SMALL, "/discover"),
  shot("app-phone-today", PHONE, "/"),
  shot("app-phone-space", PHONE, ship),
  shot("app-phone-spaces", PHONE, "/spaces"),
  shot("app-phone-add", PHONE, "/", {
    act: async (p) => {
      await p
        .getByRole("button", { name: /add|new/i })
        .last()
        .click();
      await p.getByPlaceholder(/Dentist friday/i).fill("Book the harbour mooring Friday 3pm");
      await p.waitForTimeout(500);
    },
  }),
  shot("app-phone-signin", PHONE, "/", { authed: false }),
  shot("phone-supporting", PHONE, "/supporting"),
  shot("phone-discover", PHONE, "/discover"),
  shot("app-phone-activity", PHONE, "/activity"),
  shot("phone-profile", PHONE, "/profile", {
    act: async (p) => {
      await p
        .getByPlaceholder("Ledgerly, invoicing for freelancers")
        .fill("Tidepool, a sailing log for beginners");
      await p.waitForTimeout(300);
    },
  }),
  shot("app-phone-space-dark", PHONE, ship, { scheme: "dark" }),
  shot("app-phone-today-dark", PHONE, "/", { scheme: "dark" }),
  shot("app-desktop-space-dark", DESK, ship, { scheme: "dark" }),
];
await Promise.all(jobs);
await browser.close();
