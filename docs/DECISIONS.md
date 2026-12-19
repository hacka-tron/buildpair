# Decisions and notes

Owner decisions, known limitations and working notes. Open and finished work is on the board, https://github.com/users/hacka-tron/projects/5. There is no BACKLOG file since 2026-12-18. Its open items became cards, and its older notes are in git history (last version in commit 768b91c).

Add each real decision here with its date. Mark one the agent made as "Claude's call", so the owner can review it and roll it back.

## Decisions

- Work moved from BACKLOG.md to a GitHub Projects board, set up like job-pilot's (owner, 2026-12-18).
- Upcoming is one agenda list (Overdue, then each of the next seven days with rows you can tick, then habits), not seven calendar columns. The owner found the columns confusing (2026-10-17).
- No weekly review. The Today banner, the review screen and its ⌘K entry are gone, so nothing asks for weekly reflections now. Reflections already posted still show in their chats (2026-10-16).
- Reaction emoji are drawn from Microsoft's Fluent Emoji (MIT, the 3D set Teams uses), bundled as six 96 px images in `apps/app/assets/emoji`, so they look the same on every device. Report sits behind a ⋯ More menu, and the bar shows only over the message itself (Claude's call, 2026-10-16).
- Reactions work like Teams: a floating bar of six quick reactions (👍 ❤️ 🔥 😂 🙌 👏) on hover or press and hold, pills hanging off the message's bottom edge that bounce in, and who reacted on hover. The always-visible "+ 🙂" button is gone (Claude's call, 2026-10-16).
- The chat gets more playful in steps, following `docs/design/chat-study.md` (WeChat pat pat and emoji rain, QQ sparks, LINE stickers, Telegram big emoji). First step: your lines on the right in blue, runs from one person grouped under one avatar, new lines pop in (Claude's call, 2026-10-16).
- To-dos follow the habits of the best to-do apps, as written up in `docs/design/todo-study.md`. A tick can always be taken back. A ticked item keeps its place for a moment. Every tick and delete shows Undo for five seconds, and deletes are sent only after that. Reopening takes back the chat line it posted. No priorities or flags for now (Claude's call, 2026-10-16).
- Today holds only your own things. Late ones gather in Overdue with "Move to today". Spaces with nothing for today are left out. Undated things sit in a folded Anytime group. Adding from Today with no date means today (Claude's call, 2026-10-16).
- Repeating on set days ("every monday", "weekdays", "weekends", "every month", "every 3 days") makes a repeating to-do that moves to its next date when ticked or skipped. Counts a week ("4x a week", "daily", "every week") still make habits. Before this, set days made habits with no day (Claude's call, 2026-10-16).
- Quick add stays open after each add, and items have notes saved when you leave the field (Claude's call, 2026-10-16).
- Integrations (Jira, Linear, GitHub, health apps) wait. Focus on core features and polish (2026-10-16).
- Privacy and terms drafts are fine as written, minimum age 16 (2026-10-16).
- Mail on the domain: `hello@` (public contact) and `reports@` (moderation) forward to the owner's personal inbox through Cloudflare Email Routing, so no personal address sits in the public repo (2026-10-16, suggested by Claude, owner to set up).
- The agent drives the project and decides; the owner reviews "Claude's call" entries later (2026-10-16). See "Who decides" in CLAUDE.md.
- Domain `buildpair.app`: landing at `buildpair.app`, web app at `app.buildpair.app`, API at `api.buildpair.app` (staging: `staging.`, `app-staging.`, `api-staging.`).
- Public repository, no license for now.
- Sign-in: email and password, with an emailed code only to confirm a new account or reset a password (2026-10-15, to save Resend email). Then Google; add Sign in with Apple alongside Google on iOS.
- Analytics: privacy-first, no consent banner (PostHog EU cookieless, internal IDs only, session replay opt-in, a usage-data switch, no tracking pixels).
- Architecture: one Expo app; Cloudflare Workers with a Durable Object per space and per person, D1, R2. Details in [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).
- Production database name stays `buildpair-production` (confirmed 2026-10-15).
- Staging stays open for now; the email allowlist is built but off (2026-10-15).
- Making an item private hides its past chat lines from the others too, and sharing it again brings them back (2026-10-16, Claude's call, reversible).
- People who leave or are removed keep their messages and items in the space. Their private items stay hidden. Blocks are one-way and silent (2026-10-16, Claude's call, reversible).
- A declined person may ask again; stopping old links is the owner's way to end it (2026-10-16, Claude's call, reversible).
- The Spaces tab lists only your own spaces; spaces others share are on Supporting. A space counts as quiet after 7 days with nothing from its owner (2026-10-16, Claude's call, reversible).
- Reflections are prompted Friday to Monday and post to the chat as a card; "Not now" isn't remembered across reloads (2026-10-16, Claude's call, reversible).
- Rate limits: 20 auth tries a minute per address, 120 changes a minute per person (2026-10-16, Claude's call, reversible in wrangler.jsonc).
- Profiles are visible only to people who share a space with you and haven't blocked you (or been blocked). Blocking clears compliments between you. Only shared goals count toward "goals finished". Two badges for now, Finisher (5 goals) and Reliable supporter (4 weeks). Compliments are one of each kind per pair and can be taken back (2026-10-16, Claude's call, reversible).
- Discover is opt-in per space, shows only shared open goals and habits (up to five), and turns offers into ordinary join requests with a note. Join requests from any source expire after a week (2026-10-16, Claude's call, reversible).
- Any member can make an invite link, but only the owner lets people in (2026-10-16, Claude's call, reversible).
- Moving an item leaves its chat lines in the old chat if it was shared, and takes nothing with it into the new chat (2026-10-16, Claude's call, reversible).
- Steps follow their goal's visibility and go one level deep, under your own goal (2026-10-16, Claude's call, reversible).
- Inside a space, the chat comes first; updates come from the items themselves (no Update button in the chat).
- **Only other people's finished items have a High five button** (Claude's call, 2026-12-18). Your own show as a card without one. Confetti and falling emoji play once for lines that arrive while the chat is open, one at a time, and never with Reduce Motion on.
- **Nudges** (Claude's call, 2026-12-18, card #121). A double tap on someone else's avatar posts "Jordan nudged Maya 👋" for the whole space. Because a double tap cannot be done with a keyboard or screen reader, the person's sheet (People, then their name) has a Nudge button, and avatars are not focus stops. The ending belongs to the person nudged, one per space, up to 40 characters on one line, set and cleared under People. It is read when the line is drawn, so clearing it changes old lines too, and the nudge line itself carries no text. The same person can be nudged once every 10 minutes by the same sender, and nobody sends more than 5 an hour. Undo works for 5 seconds plus 3 seconds of grace for a slow network. The room puts its own time on `nudge.send` and `nudge.undo` before `decide` runs, because a device can claim any time, and a review sent 40 of 40 forged nudges past the limits that way. The device's copy is replaced by the room's line when it comes back. A device whose clock runs a few seconds or more ahead can find its own undo refused on the device before it is sent. A taken-back nudge still counts toward the hour's 5, so nudge and undo in a loop stops too. The room keeps only the time of each taken-back nudge for that hour, per person, and erasing the account deletes it. The undone line stays in the log until the account is erased. An ending is one visible line, counted in characters, with no control, line separator or direction characters. Blocking is on the device (the server does not know blocks), so a blocked person's nudges are hidden from whoever blocked them, and the person who blocked cannot nudge them. Leaving a space drops the ending and nudges that name the leaver, and erasing an account also deletes those nudges from the log. Protocol version 11.

## Known limitations (accepted, no card)

- **Staging is open to anyone** by the owner's choice (2026-10-15). `ALLOWED_EMAILS` on the staging and preview environments turns the allowlist on after a redeploy.
- **The test account `bagel` is shared and public.** Anyone who reads the repo can sign in as it on staging. Its password goes back to `bagel` at the next sign-in, by design. Remove `TEST_LOGIN` from `wrangler.jsonc` to turn it off. Production refuses it.
- **Accounts made with email codes before 2026-10-15 have no password.** They set one with "Forgot your password?".
- **Steps under old goals keep their old visibility.** Before 2026-10-16 a direct command could put a goal under a goal, or a step under someone else's goal. The app never did. Such items don't follow their top goal when it's made private.
- **A move to a space that can't be reached waits.** The item shows in neither space until it lands or comes back, after about a day.
- **Removals made before 2026-12-18 are not remembered by the room** (Claude's call, 2026-12-18). Only staging has any. Someone removed earlier and whose list update failed can still be put back by an old invite link. Removals from now on stick.
- **No repository license** (all rights reserved).
- **Notes can be lost if their save is refused after the item was closed on screen** (Claude's call, 2026-12-18). Notes are saved when you leave the field or close the item. If the item was finished, deleted or moved on another device in that moment, the save is refused and only the error bar says so. Long notes can no longer cause it, because the field stops at the limit.
- **Password tries are limited per account, 5 a minute, with a cookie for devices that have signed in** (Claude's call, 2026-12-19, card #151). Sign-in, and the current-password check in change-password and delete-account, count tries per account on top of the per-address limit, using Cloudflare's rate limit binding `PASSWORD_LIMIT`. Cloudflare calls that limiter approximate. It counts per location and bursts can pass it, so it slows guessing a lot and promises no ceiling. Tries at the sign-in screen count on the account's shared bucket (a keyed hash of the email, never the email). A device that has signed in before holds a signed cookie (OWASP's device cookie pattern, `better-auth.device_…`, 90 days, kept when signing out in a browser, forgotten by the phone app when signing out) and counts on its own bucket, so strangers using up the shared one don't stop the owner's own devices. The cookie is given only after a sign-in, a completed reset by email or a confirmed address, and the phone app stores it because its name starts with `better-auth.`. It does not help a new device with no cookie. While someone keeps guessing at the account from the same location, the owner on a new device can be held off. A reset by email usually gets them in and gives the device its cookie. Someone who once had the password can hold a few cookies from then, and so a few more tries a minute. Accepted, because ending them on a password change would also drop the owner's other devices back to the shared bucket. The shared test account is exempt. `/verify-password` is switched off (`disabledPaths`), because Better Auth serves it to anyone signed in without a limit. If a real ceiling is needed, the next step is a counter in a Durable Object with a daily cap.

## Working notes

- Local servers: `pnpm --filter @buildpair/edge dev` and `pnpm --filter @buildpair/app web`. Switching git branches while the web dev server runs reloads old code, so reload the page after switching.
- Local end-to-end test, the way CI runs it:
  1. Start the API with `wrangler dev --port 8787 --var EMAIL_PROVIDER:test --var ENVIRONMENT:test`.
  2. Build the web app with `EXPO_PUBLIC_API_URL=http://localhost:8787 pnpm build:web`, then serve it with `wrangler dev --port 8081` in `apps/app`.
  3. Run a temporary copy of `e2e/two-people-chat.mjs` with `chromium.launch({ channel: "chrome" })`, then delete the copy.
  4. Run this before merging anything that changes hover, sheets or reactions, because CI's headless browser is stricter.
- `pnpm check` can reuse cached results. When a type change looks suspicious, run `pnpm turbo run typecheck --force`.
- Merge only when every CI check passes. #18 and #48 were merged with a failing check by mistake.
