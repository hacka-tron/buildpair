import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import worker from "../src/worker";
import wrangler from "../wrangler.jsonc?raw";

describe("landing site", () => {
  it("serves the landing page with security headers", async () => {
    const res = await SELF.fetch("http://localhost/");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Set goals.");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("tells the browser where the API and the app live", async () => {
    const res = await SELF.fetch("http://localhost/config.js");
    expect(res.headers.get("content-type")).toContain("javascript");
    expect(await res.text()).toBe(
      'window.BUILDPAIR = {"apiUrl":"http://localhost:8787","appUrl":"http://localhost:8081","googleEnabled":false,"signupMode":"account"};',
    );
  });

  it("sends invite links and sign-in to the app", async () => {
    const join = await SELF.fetch("http://localhost/join/abc123", { redirect: "manual" });
    expect(join.status).toBe(302);
    expect(join.headers.get("location")).toBe("http://localhost:8081/join/abc123");
    const signIn = await SELF.fetch("http://localhost/sign-in", { redirect: "manual" });
    expect(signIn.headers.get("location")).toBe("http://localhost:8081/");
  });

  it("serves the privacy page", async () => {
    const res = await SELF.fetch("http://localhost/privacy");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Privacy, in plain words");
  });

  it("serves the terms page", async () => {
    const res = await SELF.fetch("http://localhost/terms");
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Terms, in plain words");
    expect(res.headers.get("x-frame-options")).toBe("DENY");
  });

  it("keeps every copy but the real site out of search results", async () => {
    for (const page of ["/", "/privacy", "/terms"]) {
      const staging = await SELF.fetch(`https://staging.buildpair.app${page}`);
      expect(staging.headers.get("x-robots-tag")).toBe("noindex");
      const real = await SELF.fetch(`https://buildpair.app${page}`);
      expect(real.status).toBe(200);
      expect(real.headers.get("x-robots-tag")).toBeNull();
    }
  });

  describe("the landing page", () => {
    const page = async (path = "/") => (await SELF.fetch(`http://localhost${path}`)).text();

    it("has one h1, no repeated ids and no inline script or style", async () => {
      const html = await page();
      expect(html.match(/<h1[ >]/g)).toHaveLength(1);
      const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
      expect(new Set(ids).size).toBe(ids.length);
      expect(html).not.toMatch(/<script(?![^>]*\bsrc=)/);
      expect(html).not.toMatch(/\sstyle=/);
      expect(html).not.toMatch(/<style/);
    });

    it("makes no requests to other sites", async () => {
      for (const path of ["/", "/privacy", "/terms"]) {
        const html = await page(path);
        expect(html).not.toMatch(/(?:src|href)="https?:\/\/(?!buildpair\.app)/);
        expect(html).not.toMatch(/fonts\.(googleapis|gstatic)/);
      }
      const css = await page("/styles.css");
      expect(css).not.toMatch(/https?:\/\//);
    });

    it("serves both typefaces and their licenses itself", async () => {
      const css = await page("/styles.css");
      const files = [...css.matchAll(/url\("([^"]+)"\)/g)].map((m) => m[1] as string);
      expect(files).toHaveLength(4);
      for (const file of files) {
        const res = await SELF.fetch(`http://localhost${file}`);
        expect(res.status, file).toBe(200);
        expect(new TextDecoder().decode((await res.arrayBuffer()).slice(0, 4)), file).toBe("wOF2");
      }
      for (const name of ["schibsted-grotesk", "source-serif-4"])
        expect(await page(`/fonts/${name}-OFL.txt`)).toContain("SIL Open Font License");
      expect(await page()).toContain('href="/fonts/schibsted-grotesk-latin.woff2"');
    });

    it("keeps the sign-up fields, sign-in links and the tick button", async () => {
      const html = await page();
      for (const id of ["name", "email", "password", "code", "signup-form", "resend", "back"]) {
        expect(html).toContain(`id="${id}"`);
      }
      expect(html).toContain('href="/sign-in"');
      expect(html).toContain('aria-pressed="false"');
      expect(html).toContain("/try.js");
    });

    it("does nothing misleading without a script", async () => {
      const html = await page();
      const todos = html.match(/<button[^>]*class="todo"[^>]*>/g) ?? [];
      expect(todos).toHaveLength(5);
      for (const todo of todos) expect(todo).toMatch(/\sdisabled[\s>]/);
      // The form's first submit button is the one Enter uses. Disabled, it can't put the email in the URL.
      expect(html.match(/<button[^>]*type="submit"[^>]*>/)?.[0]).toMatch(/\sdisabled[\s>]/);
      expect(html).toContain("<noscript>");
      for (const script of ["/try.js", "/signup.js"])
        expect(await page(script)).toContain(".disabled = false");
    });

    it("announces the reply and keeps the hint out of the to-do's name", async () => {
      const html = await page();
      expect(html).toMatch(/<section class="notes"[^>]*aria-live="polite"/);
      expect(html).not.toMatch(/class="hint"(?! aria-hidden="true")/);
    });

    it("keeps the link preview tags", async () => {
      const html = await page();
      expect(html).toContain('property="og:title" content="Buildpair"');
      expect(html).toContain('name="description"');
      expect(html).toContain('property="og:url"');
    });

    it("sets every color, radius and outline width in custom properties", async () => {
      const css = await page("/styles.css");
      const afterTokens = css.slice(css.indexOf("*,\n*::before"));
      expect(afterTokens).not.toMatch(/border-radius:\s*\d/);
      expect(afterTokens).not.toMatch(/#[0-9a-f]{3,8}\b|rgba?\(/i);
      expect(afterTokens).not.toMatch(/border(?:-\w+)?:\s*[1-9]\d*(?:\.\d+)?px/);
      expect(afterTokens).not.toMatch(/font-family:\s*["']/);
      expect(css).toContain("prefers-color-scheme: dark");
      expect(css).toContain("prefers-reduced-motion");
    });
  });
});

describe("landing site while only the early access list is open", () => {
  const list = { ...env, SIGNUP_MODE: "list" };
  const get = (path: string) =>
    worker.fetch(new Request(`https://buildpair.app${path}`, { redirect: "manual" }), list);

  it("tells the browser the mode", async () => {
    const text = await (await get("/config.js")).text();
    expect(text).toContain('"signupMode":"list"');
    expect(text).toContain('dataset.signup = "list"');
  });

  it("sends the app's addresses to the landing page, not the app", async () => {
    for (const path of ["/app", "/sign-in", "/join/abc123"]) {
      const res = await get(path);
      expect(res.status, path).toBe(302);
      expect(res.headers.get("location"), path).toBe("https://buildpair.app/");
    }
  });

  it("still serves the landing and privacy pages", async () => {
    expect((await get("/")).status).toBe(200);
    expect(await (await get("/privacy")).text()).toContain("early access list");
  });
});

describe("one address: https://buildpair.app", () => {
  const get = (address: string) => SELF.fetch(address, { redirect: "manual" });
  const redirects = async (from: string, to: string) => {
    const res = await get(from);
    expect(res.status, from).toBe(301);
    expect(res.headers.get("location"), from).toBe(to);
  };

  it("sends http to https on deployed hosts, keeping the path and query", async () => {
    for (const host of ["buildpair.app", "staging.buildpair.app"]) {
      for (const rest of ["/", "/privacy", "/styles.css", "/nothing-here", "/?ref=a%20b&x=1&x=2"]) {
        await redirects(`http://${host}${rest}`, `https://${host}${rest}`);
      }
      // Invite links and the config go to https first, then behave as they always did.
      await redirects(`http://${host}/join/abc123?x=1`, `https://${host}/join/abc123?x=1`);
      await redirects(`http://${host}/config.js`, `https://${host}/config.js`);
    }
    await redirects("HTTP://BUILDPAIR.APP/Privacy", "https://buildpair.app/Privacy");
    // A path that looks like another site stays on ours.
    await redirects("http://buildpair.app//example.com/x", "https://buildpair.app//example.com/x");
    const long = `/?q=${"a".repeat(4000)}`;
    await redirects(`http://buildpair.app${long}`, `https://buildpair.app${long}`);
  });

  it("sends www to the bare domain in one step", async () => {
    for (const scheme of ["http", "https"]) {
      await redirects(`${scheme}://www.buildpair.app/`, "https://buildpair.app/");
      await redirects(
        `${scheme}://www.buildpair.app/join/abc123?x=1`,
        "https://buildpair.app/join/abc123?x=1",
      );
      await redirects(`${scheme}://WWW.Buildpair.App/styles.css`, "https://buildpair.app/styles.css");
    }
  });

  it("leaves local runs and other hosts alone", async () => {
    for (const host of [
      "localhost:8788",
      "127.0.0.1:8788",
      "192.168.1.20:8788",
      "evilbuildpair.app",
      "buildpair.app.example.com",
      "www.example.com",
    ]) {
      expect((await get(`http://${host}/privacy`)).status, host).toBe(200);
    }
  });

  it("serves invite links and the config over https as before", async () => {
    const join = await get("https://buildpair.app/join/abc123");
    expect(join.status).toBe(302);
    expect(join.headers.get("location")).toBe("http://localhost:8081/join/abc123");
    expect((await get("https://buildpair.app/config.js")).status).toBe(200);
  });

  // The tests call the Worker directly, so the settings that get requests to it are checked here.
  it("runs before every file, and takes www on production only", () => {
    const config = JSON.parse(wrangler.replace(/^\s*\/\/.*$/gm, ""));
    expect(config.assets.run_worker_first).toBe(true);
    const hosts = (name: string) =>
      config.env[name].routes.map((route: { pattern: string }) => route.pattern);
    expect(hosts("production")).toEqual(["buildpair.app", "www.buildpair.app"]);
    expect(hosts("staging")).toEqual(["staging.buildpair.app"]);
  });
});
