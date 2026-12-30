// End-to-end: someone who already has an emailed code can always reach the step to enter it, after a reload and when no
// new code can be sent any more (10 a day for one address, imitated here). Needs the API (EMAIL_PROVIDER=test), the web app and the
// site running. Usage: node e2e/have-code.mjs [siteUrl] [appUrl] [apiUrl]
import { chromium } from "playwright";

const SITE = process.argv[2] ?? "http://localhost:8788";
const APP = process.argv[3] ?? "http://localhost:8081";
const API = process.argv[4] ?? "http://localhost:8787";
const shots = process.env.SHOTS_DIR;
const PASSWORD = "correct horse battery";
const TOO_MANY = /Too many (reset )?codes were asked for/;

/**
 * From now on this page is told that no more codes can be sent, as the server says it (`resetRefusal` and
 * `confirmRefusal` in apps/edge/src/app.ts, tested there). Asking for real 10 times per person would run into the
 * limit on requests from one network instead. Everything else reaches the real server.
 */
async function noMoreCodes(page, path, code) {
  const message = `Too many ${code === "TOO_MANY_RESET_CODES" ? "reset " : ""}codes were asked for with this email. Wait 24 hours, then try again.`;
  await page.route(`${API}/api/auth/${path}`, (route) =>
    route.request().method() === "OPTIONS"
      ? route.fallback()
      : route.fulfill({
          status: 429,
          headers: {
            "access-control-allow-origin": new URL(page.url()).origin,
            "access-control-allow-credentials": "true",
          },
          json: { error: message, code, message },
        }),
  );
}

const browser = await chromium.launch(process.env.CHANNEL ? { channel: process.env.CHANNEL } : {});
try {
  for (const [label, viewport] of [
    ["desktop", { width: 1280, height: 860 }],
    ["mobile", { width: 390, height: 844 }],
  ]) {
    const open = async (url) => {
      const page = await (await browser.newContext({ viewport })).newPage();
      page.setDefaultTimeout(15_000);
      page.on("pageerror", (e) => console.error(`[${label}] page error:`, e.message));
      await page.goto(url);
      return page;
    };
    const shot = (page, name) =>
      shots ? page.screenshot({ path: `${shots}/${name}-${label}.png` }) : undefined;
    const inApp = (page) => page.getByText("Spaces", { exact: true }).first().waitFor();
    // The landing page: the account is made, the page reloads, and no new code can be sent.
    const landing = `landing-${label}-${Date.now()}@example.com`;
    const site = await open(SITE);
    const signUp = async () => {
      if (label === "mobile") await site.getByRole("link", { name: "Start free" }).first().click();
      await site.getByLabel("Email").fill(landing);
      await site.getByRole("button", { name: "Start free" }).click();
      await site.getByLabel("Your name").fill("Dana");
      await site.getByLabel("Password").fill(PASSWORD);
      await site.getByRole("button", { name: "Create account" }).click();
    };
    await signUp();
    await site.getByText("We sent a 6-digit code to").waitFor();
    await noMoreCodes(site, "sign-up/email", "TOO_MANY_CONFIRM_CODES");
    await site.reload();
    await signUp();
    await site.getByRole("alert").filter({ hasText: TOO_MANY }).waitFor();
    await site.getByText("If we emailed a 6-digit code to").waitFor();
    if (await site.getByText("We sent a 6-digit code to").isVisible())
      throw new Error(`[${label}] the landing page says a code was sent when none was`);
    await shot(site, "landing-have-code");
    await site.getByLabel("Code").fill("424242"); // auto-submits at 6 digits
    await site.waitForURL(`${APP}/**`);
    await inApp(site);
    console.log(`[${label}] landing page: the earlier code still worked after a reload`);

    // The app: an account that isn't confirmed yet, by signing in and by signing up again.
    // Signing up again only on desktop: the server allows 20 of these requests a minute from one network.
    for (const way of label === "desktop" ? ["sign-in", "sign-up"] : ["sign-in"]) {
      const email = `${way}-${label}-${Date.now()}@example.com`;
      const page = await open(APP);
      const makeAccount = async () => {
        await page.getByText("New here? Make an account").click();
        await page.getByPlaceholder("Maya Chen").fill("Dana");
        await page.getByPlaceholder("you@example.com").fill(email);
        await page.getByPlaceholder("At least 8 characters").fill(PASSWORD);
        await page.getByRole("button", { name: "Make my account" }).click();
      };
      await makeAccount();
      await page.getByText("We sent a 6-digit code to").waitFor();
      await noMoreCodes(
        page,
        way === "sign-up" ? "sign-up/email" : "email-otp/send-verification-otp",
        "TOO_MANY_CONFIRM_CODES",
      );
      await page.reload();
      if (way === "sign-up") await makeAccount();
      else {
        await page.getByPlaceholder("you@example.com").fill(email);
        await page.getByLabel("Password").fill(PASSWORD);
        await page.getByRole("button", { name: "Sign in", exact: true }).click();
      }
      await page.getByText("If we emailed a 6-digit code to").waitFor();
      await page.getByText(TOO_MANY).waitFor();
      await shot(page, `app-${way}-have-code`);
      await page.getByPlaceholder("123456").fill("424242");
      await page.getByRole("button", { name: "Confirm and sign in" }).click();
      await inApp(page);
      console.log(`[${label}] app, ${way}: the earlier code still worked after a reload`);
    }

    // The app: a reset code asked for earlier, with an account that is confirmed (made on the landing page above).
    const page = await open(APP);
    await page.getByText("Forgot your password?").click();
    await page.getByPlaceholder("you@example.com").fill(landing);
    await page.getByRole("button", { name: "Email me a code" }).click();
    await page.getByText("If there's an account for it").waitFor();
    await noMoreCodes(page, "email-otp/request-password-reset", "TOO_MANY_RESET_CODES");
    await page.reload();
    await page.getByText("Forgot your password?").click();
    await page.getByText("Already have a code?").click();
    await page.getByText("Enter your email first").waitFor();
    await page.getByPlaceholder("you@example.com").fill(landing);
    await page.getByRole("button", { name: "Email me a code" }).click();
    await page.getByText(TOO_MANY).waitFor();
    await shot(page, "app-forgot");
    await page.getByText("Already have a code?").click();
    await page.getByText("If we emailed a 6-digit code to").waitFor();
    await shot(page, "app-reset-have-code");
    await page.getByPlaceholder("123456").fill("424242");
    await page.getByPlaceholder("At least 8 characters").fill("another horse battery");
    await page.getByRole("button", { name: "Set password and sign in" }).click();
    await inApp(page);
    console.log(`[${label}] app: the earlier reset code still worked after a reload`);
  }
  console.log("E2E passed: a code you already have can always be entered.");
} finally {
  await browser.close();
}
