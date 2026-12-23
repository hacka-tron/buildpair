# One-time setup (owner)

Everything below is free at the start except Apple's developer program. CI checks run without any of it; deploy and preview workflows switch on when `DEPLOY_ENABLED` is set.

## 1. Cloudflare

1. In the Cloudflare dashboard for the account that holds `buildpair.app`, upgrade Workers to the **Paid plan ($5/month)** when you're ready for real users (Durable Objects and D1 work on the free plan for development). This has to be done before the first production release, because sign-in fails under load without it:
   - The free plan allows 10 ms of processor time per request ([limits](https://developers.cloudflare.com/workers/platform/limits/)), and checking one password takes about 50 ms on purpose. Cloudflare lets a Worker go over now and then. After that it answers 503 with `error code: 1102`. The paid plan allows 30 seconds.
   - Measured on staging on 2026-12-20: 18 sign-ins a minute, one after another, were all fine for five minutes. Of 18 sent at the same moment, 4 to 11 failed. After about 15 minutes of such tests, more than half of the sign-ins sent one at a time failed too. So the free plan has no safe number of sign-ins a minute, only an allowance that runs out.
   - It is not the memory limit, which has the same error code: single sign-ins failed as well, and one check needs about 32 MB of the 128 MB.
2. Note your **Account ID** (Workers & Pages overview) and your **workers.dev subdomain** (Workers & Pages → your subdomain).
3. Create an **API token** with: Workers Scripts: Edit, D1: Edit, Workers Routes: Edit, Zone: Read (for `buildpair.app`), Account Settings: Read.
4. Create the databases and copy their IDs into `apps/edge/wrangler.jsonc` (replace `REPLACE_WITH_…`):
   ```sh
   pnpm --filter @buildpair/edge exec wrangler d1 create buildpair-staging
   pnpm --filter @buildpair/edge exec wrangler d1 create buildpair-production
   ```

## Domains

The deploy workflow attaches these custom domains automatically: `buildpair.app` (landing), `app.buildpair.app` (web app), `api.buildpair.app` (API), and the staging equivalents `staging.`, `app-staging.`, `api-staging.`. Production also attaches `www.buildpair.app`, which the site sends on to `buildpair.app`.

## Opening production: `SIGNUP_MODE`

`SIGNUP_MODE` is set per environment in `apps/edge/wrangler.jsonc` and `apps/site/wrangler.jsonc`. `account` (the default, and what staging, previews and local runs use) makes real accounts. `list` only collects emails for the early access list (`POST /early-access`, table `early_access`): the landing form shows one email field and "Join the list", the API refuses sign-up, sign-in and email codes, and `/app`, `/sign-in` and `/join/...` on the site lead to the landing page. Production is `list`, and the deploy workflow does not deploy the web app to `app.buildpair.app` or publish the app update while it is.

To open the app later: change `SIGNUP_MODE` to `account` for `production` in both wrangler files, merge, then publish a release. The same deploy then also puts the web app on `app.buildpair.app`. Export the list first (`wrangler d1 execute DB --remote --env production --command "select email, created_at from early_access"`) to email people. Emailing the list is not built yet.

## 2. Email

Sign-in codes go out through [Resend](https://resend.com) at first (free for 3,000 emails a month). Add the `buildpair.app` domain there and create the DNS records it shows (SPF, DKIM; also add a DMARC record `v=DMARC1; p=quarantine`). Create an API key. Cloudflare Email Sending can replace it later by switching `EMAIL_PROVIDER` to `cloudflare`.

## 3. Expo

Create an Expo account and project (`npx eas-cli@latest init` in `apps/app`), then an access token (expo.dev → Account settings → Access tokens).

## 4. GitHub (repository settings)

**Environments**: create `preview`, `staging` and `production`. On `production`, add yourself as a required reviewer.

**Variables** (Settings → Secrets and variables → Actions → Variables):

| Name | Value |
|---|---|
| `DEPLOY_ENABLED` | `true` once the steps above are done |
| `CLOUDFLARE_ACCOUNT_ID` | from step 1 |
| `CLOUDFLARE_WORKERS_SUBDOMAIN` | from step 1, without `.workers.dev` |
| `ALLOWED_EMAILS` | on the `staging` and `preview` environments only: comma-separated emails that may sign in there. Never set it on `production`. Removing it later doesn't remove it from the Worker; delete the secret in Cloudflare too. |

**Secrets** (on each environment, or repository-wide):

| Name | What |
|---|---|
| `CLOUDFLARE_API_TOKEN` | from step 1 |
| `BETTER_AUTH_SECRET` | a long random string (`openssl rand -base64 48`), different per environment |
| `TICKET_SECRET` | another long random string, different per environment |
| `RESEND_API_KEY` | from step 2 |
| `EXPO_TOKEN` | from step 3 |
| `VAPID_PRIVATE_KEY` | optional, one key per environment (see below). Without it browser notifications are off: nothing offers them, nothing fails. |

Put the secrets on each environment (`preview`, `staging`, `production`). Every deploy copies them onto that environment's Worker, so nothing is set in Cloudflare by hand. `RESEND_API_KEY` is required for staging and production (one repository secret covers all environments) and optional for previews, which print sign-in codes to the logs without it.

**Browser notifications.** `VAPID_PRIVATE_KEY` is a P-256 private key as a JWK in JSON, `{"kty":"EC","crv":"P-256","x":"…","y":"…","d":"…"}`. Make one pair per environment, and never reuse one between staging and production:

```
node -e 'const {privateKey}=require("crypto").generateKeyPairSync("ec",{namedCurve:"prime256v1"});console.log(JSON.stringify(privateKey.export({format:"jwk"})))'
```

Copy the line it prints into the environment's secret and nowhere else. The public half is worked out from it and given to the app by the API (`GET /me/push`), so there is nothing else to set. The deploy passes the secret when it is there and doesn't need it. Taking the key away later doesn't remove it from the Worker: delete the Worker's secret in Cloudflare too. Changing the key makes every browser's subscription useless, and each person turns notifications on again. For a local run, put the same line as `VAPID_PRIVATE_KEY=<the JSON>` in `apps/edge/.dev.vars`, which Git ignores.

Also turn on secret scanning and push protection, and Dependabot alerts.

Protect `main` (Settings → Branches), for administrators too. Require the checks `Lint, typecheck, test`, `End-to-end (sign-up, two people, live chat)`, `Secret scan`, `analyze` and `preview`, with no required reviewers. A renamed check has to be renamed there too, or every pull request waits for the old name. On since 2026-12-18.

## 5. Google sign-in (when you add it)

Create OAuth credentials in Google Cloud Console (Web application) with the redirect URI `https://api.buildpair.app/api/auth/callback/google` (and the staging equivalent). Set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` as Worker secrets. Before Google sign-in ships on iOS, add Sign in with Apple (App Store guideline 4.8).

## 6. App links

Universal Links and App Links need two files served from `https://buildpair.app/.well-known/` (`apple-app-site-association` and `assetlinks.json`), added once the app has its Apple Team ID and Android signing key.
