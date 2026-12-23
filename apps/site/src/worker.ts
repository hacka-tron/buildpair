/**
 * The landing site at buildpair.app. Static pages come from ./public; this Worker adds the few
 * things that differ per environment: the browser config (where the API and the app live) and
 * redirects for invite links, which are shared as buildpair.app/join/<token>. It also sends http and
 * www to https://buildpair.app, so it has to run before every file (run_worker_first).
 */
export interface Env {
  ASSETS: Fetcher;
  API_URL: string;
  APP_URL: string;
  GOOGLE_ENABLED: string;
  /** `account` (default) or `list`: only the early access list is open, and the app isn't. */
  SIGNUP_MODE?: string;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // The API only takes calls from the https address, so the form can't work anywhere else.
    // Only our own domain: local runs (localhost, or a computer's address on the network) stay on http.
    const deployed = url.hostname === "buildpair.app" || url.hostname.endsWith(".buildpair.app");
    const www = url.hostname === "www.buildpair.app";
    if (deployed && (url.protocol === "http:" || www)) {
      url.protocol = "https:";
      if (www) url.hostname = "buildpair.app";
      return Response.redirect(url.href, 301);
    }

    if (url.pathname === "/config.js") {
      const config = {
        apiUrl: env.API_URL,
        appUrl: env.APP_URL,
        googleEnabled: env.GOOGLE_ENABLED === "true",
        signupMode: env.SIGNUP_MODE === "list" ? "list" : "account",
      };
      // In list mode the page also gets a marker before it is drawn, so account wording never flashes.
      const marker = config.signupMode === "list" ? `document.documentElement.dataset.signup = "list";` : "";
      return new Response(`window.BUILDPAIR = ${JSON.stringify(config)};${marker}`, {
        headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=300" },
      });
    }

    // Invite links open the app (phones with the app installed catch them before this runs).
    // While only the list is open, there is no app to open, so they all lead to the landing page.
    if (url.pathname.startsWith("/join/") || url.pathname === "/app" || url.pathname === "/sign-in") {
      const target =
        env.SIGNUP_MODE === "list"
          ? url.origin + "/"
          : url.pathname.startsWith("/join/")
            ? `${env.APP_URL}${url.pathname}`
            : env.APP_URL;
      return Response.redirect(target, 302);
    }

    const res = await env.ASSETS.fetch(request);
    const headers = new Headers(res.headers);
    headers.set("x-content-type-options", "nosniff");
    headers.set("referrer-policy", "strict-origin-when-cross-origin");
    headers.set("x-frame-options", "DENY");
    // Only the real site belongs in search results, not staging or local copies.
    if (url.hostname !== "buildpair.app") headers.set("x-robots-tag", "noindex");
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  },
} satisfies ExportedHandler<Env>;
