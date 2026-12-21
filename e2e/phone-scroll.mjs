// End-to-end check with a real touch screen: a list of to-dos keeps scrolling, and rows still swipe.
// Run against the same local servers as two-people-chat.mjs.
// Usage: node e2e/phone-scroll.mjs [webUrl]
import { chromium } from "playwright";

const WEB = process.argv[2] ?? "http://localhost:8081";
const ROWS = 20;

// Google Chrome itself, which GitHub's runners have: Playwright's small headless browser ignored the touch
// gestures there.
const browser = await chromium.launch({ channel: "chrome" });
try {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(WEB);
  await page.getByText("New here? Make an account").click();
  await page.getByPlaceholder("Maya Chen").fill("Maya");
  await page.getByPlaceholder("you@example.com").fill(`phone-${Date.now()}@example.com`);
  await page.getByPlaceholder("At least 8 characters").fill("correct horse battery");
  await page.getByText("Make my account").click();
  await page.getByPlaceholder("123456").fill("424242");
  await page.getByText("Confirm and sign in").click();
  await page.getByText("Spaces", { exact: true }).click();
  await page.getByLabel("New space").click();
  await page.getByPlaceholder("Life", { exact: true }).fill("Life");
  await page.getByPlaceholder("Family, health and the house").fill("Family");
  await page.getByText("Create space").click();
  const add = page.getByPlaceholder("+ Add to Life");
  for (let i = 1; i <= ROWS; i++) {
    await add.fill(`Row ${i}`);
    await add.press("Enter");
    await page.getByText(`Row ${i}`, { exact: true }).first().waitFor();
  }
  await page.waitForTimeout(1500); // the last ones reach the server
  await page.goto(WEB);
  await page.getByText("Anytime", { exact: true }).waitFor();
  if (!(await page.getByText("Row 5", { exact: true }).count()))
    await page.getByText("Anytime", { exact: true }).click();
  await page.getByText("Row 5", { exact: true }).first().waitFor();
  await page.waitForTimeout(500);

  const cdp = await context.newCDPSession(page);
  const drag = async (x, y, xDistance, yDistance) => {
    await cdp.send("Input.synthesizeScrollGesture", {
      x,
      y,
      xDistance,
      yDistance,
      speed: 900,
      gestureSourceType: "touch",
      preventFling: true,
    });
    await page.waitForTimeout(500);
  };
  /** The list that scrolls: how far it is, and how far it can go. */
  const list = () =>
    page.evaluate(() => {
      const el = [...document.querySelectorAll("*")].find(
        (e) => e.scrollHeight > e.clientHeight + 20 && /auto|scroll/.test(getComputedStyle(e).overflowY),
      );
      return el ? { top: el.scrollTop, end: el.scrollHeight - el.clientHeight } : { top: 0, end: 0 };
    });
  const buttons = () => page.getByRole("button", { name: /^(Reschedule|Delete) Row/ }).count();
  /** A row in the middle of the screen. */
  const middleRow = async () => {
    for (const row of await page.getByText(/^Row \d+$/).all()) {
      const box = await row.boundingBox();
      if (box && box.y > 250 && box.y < 500) return box;
    }
    throw new Error("no row in the middle of the screen");
  };
  const scrolls = async (what, dx, dy, y = 600) => {
    const before = await list();
    await drag(200, y, dx, dy);
    const moved = (await list()).top - before.top;
    if (Math.sign(moved) !== -Math.sign(dy) || Math.abs(moved) < 60)
      throw new Error(
        `${what}: the list moved ${moved} from ${before.top} of ${before.end}, ${browser.version()}`,
      );
    // An open row takes about a second to settle shut.
    for (let i = 0; i < 20 && (await buttons()); i++) await page.waitForTimeout(100);
    if (await buttons()) throw new Error(`${what}: a row is open`);
  };

  // More than once: a row must not keep the list from scrolling after the first time.
  await scrolls("first scroll up", 0, -120);
  await scrolls("second scroll up", 0, -120);
  await scrolls("slanted scroll up", 40, -120);
  await scrolls("scroll back down", 0, 120, 300);

  const row = await middleRow();
  await drag(320, row.y + 8, -200, 0);
  if ((await buttons()) !== 2) throw new Error("swiping left didn't open the row");
  await scrolls("scrolling with a row open", 0, -120, row.y + 200);
  await drag(120, (await middleRow()).y + 8, 200, 0);
  await page.getByText("Undo", { exact: true }).waitFor();
  await scrolls("scrolling after finishing one", 0, 100, 300);
  if (errors.length) throw new Error(`page errors: ${errors.join("; ")}`);
  console.log("E2E passed: a phone list keeps scrolling, and rows swipe both ways.");
} finally {
  await browser.close();
}
