# Buildpair project instructions

Buildpair (formerly GoalBuddy) is a social, accountable to-do and goals app for builders: one Expo app for iPhone, Android and the web, on Cloudflare Workers. It is live on staging. Production has never been released. The old `goalbuddy` repo is history only. The code was rebuilt here from scratch.

## Architecture map

Read this before exploring, and update it in the same commit when a top-level part is added, moved or renamed.

| Path | Owns |
|---|---|
| `packages/protocol` | Zod schemas for commands, events, socket messages. `symbol.ts` holds the twenty space icons, the check for exactly one emoji and the automatic symbol from a space's ID. Clients read server messages with `parseServerMessage`, which skips single events they don't know. Adding an event type, or a field on one, that changes space state (an older client would drop it): bump `PROTOCOL_VERSION` and raise `MIN_PROTOCOL_VERSION` to it, so older clients are told to update instead of silently missing it. |
| `packages/domain` | `decide(state, command, actor)` and `applyEvent(state, event)`: the rules, pure functions, used by both app and server. `move.ts` holds the two halves of moving an item between spaces, `members.ts` leaving and removal, `reminders.ts` the moment a reminder is due in a time zone, `quiet-hours.ts` whether it is quiet and until when. All rule changes go here, with tests. |
| `packages/sync` | `SpaceSync`: optimistic updates, persisted pending queue, sequence cursor, gap catch-up. |
| `apps/edge/src/space-room.ts` | One Durable Object per space: the only writer, numbers every event, stores the log in its SQLite, runs sockets. |
| `apps/edge/src/user-hub.ts` | One Durable Object per person: inbox socket, read and seen positions, pokes from spaces, reminders, browser notifications. One alarm serves reminders and pushes. Under `signin:`, `reset:` and `confirm:` names the same class counts password tries and requests for reset and confirmation codes, with its own use of the alarm. |
| `apps/edge/src/push.ts`, `webpush.ts` | Browser notifications: a person's subscriptions and waiting messages kept in their hub (`push.ts`), the encryption, signed token, address check and send with WebCrypto (`webpush.ts`). Off without `VAPID_PRIVATE_KEY`. |
| `apps/edge/src/notices.ts` | What a person wants to be told and when, inside their `UserHub`: the kinds, quiet hours, muted spaces, and what waits for the end of quiet hours. `may` is the one place that decides whether something is told now, held or never. Ask it before any new kind of push. |
| `apps/edge/src/news.ts` | Messages, high fives and reactions that may be told, inside a person's `UserHub`: one row per space and kind with positions and times, never text. The room adds who may care to its poke and gives the words right before encryption (`newsFor`). |
| `apps/edge/src/reminders.ts` | A person's reminders inside their `UserHub`: storing them, asking the item's room, firing. Never in the space, never with a title. |
| `apps/edge/src/app.ts` | Hono routes: auth, spaces, tickets, commands, invites. |
| `apps/edge/src/invitations.ts` | Inviting one person by name (someone you share a space with) or by exact Buildpair ID, and accepting, declining or taking it back. What the inviter is told never says whether an ID exists or who blocked or declined. |
| `apps/edge/src/account.ts` | Deleting an account, and the "being deleted" mark every reader shares (`accountGoing`, counts for 15 minutes): removes owned spaces and erases the person from spaces they joined (`member.erased`, and their events are deleted from each log). |
| `apps/edge/src/reset-codes.ts`, `confirm-codes.ts` | Codes that belong to the device that asked for them (cookie secret, 5 tries and 10 minutes per request): one mechanism in `reset-codes.ts`, two purposes. Resetting a password, and confirming an address when an account is made. Better Auth's own routes for both are switched off in `auth.ts`. |
| `apps/edge/src/safe-error.ts` | What may be said about an error in a log: `safeError` turns anything thrown into its kind, a known code or text, and file and line. `throwSafely` does it for all that leaves a Durable Object, and `auth.ts` for Better Auth. Log an error only through it. |
| `apps/edge/src/db/schema.ts` | D1 schema (Drizzle). Change it, then `pnpm --filter @buildpair/edge db:generate`. |
| `apps/site` | Landing page and sign-up (`public/`), plus a Worker for per-environment config and invite redirects. |
| `apps/app/src/app` | Expo Router screens: Today (`index`), Spaces (`spaces/index`), a space (`spaces/[id]`), Supporting, Activity, profile, sign-in, invite join. |
| `apps/app/src/components` | `shell.tsx` (sidebar on wide screens, tab bar with the + in the middle on phones), `people.tsx` (Today's "Your people" column and the phone's quiet line), `kit.tsx` (avatars, cheer squares, tiles, item rows, sheets, chips), `chat.tsx` (a space's chat: runs, the new-messages line, finished-item cards, the box), `compliment.tsx` (the private question under a reached goal), `goal.tsx` (the goal card and the phone strip), `blocked-people.tsx` (who you blocked, on your own profile, each with Unblock), `symbol-sheet.tsx` ("Make it yours", picking a space's symbol), `habit-details.tsx` (a habit's month, weekly progress and skips), `item-sheet.tsx` (an item's details, goal steps, done / skip / won't do / update), `notifications.tsx` (the offer under a reminder, the settings on the profile and the mute under a space's people), `add-people.tsx` (the sheet for adding people: by name, by Buildpair ID or by link, and the people asking to join), `invitation.tsx` (an invitation waiting for you, in Activity), `buildpair-id.tsx` (your own ID on your profile), `swipe-row.tsx` (swiping a to-do row on touch screens), `context-menu.tsx` (the right-click menu on the web), `upcoming-move.tsx` (dragging and moving rows by menu in Upcoming), `ui.tsx` (buttons, fields), `text.tsx` (the `Text` and `TextInput` every file imports in place of React Native's, so the typeface and its weights apply). |
| `apps/app/public/index.html`, `_redirects` | The page the web app starts in, and the addresses that answer with it (add a new screen's address there). It loads itself again when one of the app's scripts is missing after a release. |
| `apps/app/public/sw.js` | The service worker. Notifications only: no fetch handler, no caching. |
| `apps/app/src/lib` | API client, auth, socket transport, local storage, `spaces.ts` (your spaces list and live views of several spaces), `supporting.ts` (check-ins, the Supporting list and Activity), `reminders.ts` (your reminders on this device, unsent ones, and showing a due one), `invitations.ts` (the invitations waiting for you) and `add-people.ts` (who is suggested, reading a typed ID, what counts on the bell), `in-view.ts` (whether the page or app is in front, so only what is seen is read), `ticks.ts` (ticking with Undo, and the one message at the bottom of the screen, reminders included), `blocks.ts`, `people.ts` (recent words from your people, who has gone quiet, who else is here), `symbols.ts` (the twenty icon drawings and which symbol a space shows), `swipe.ts` (which rows swipe, the open row, scroll or swipe, mouse or touch), `push-client.ts`, `push.web.ts`, `push.ts` (browser notifications: the rules, the browser's side, the phone's empty stand-in), `notices.ts` (what you hear about, quiet hours and muted spaces, moved at once and back on failure), `zone.ts` (the device's time zone), `format.ts` (dates, exact times and names), `compliment.ts` (who to ask about and when), `goal.ts` (the goal on top and its progress), `cheers.ts` (who high fived each finished item), `chat.ts` (runs, rows, the card that several finished to-dos share, the new-messages line), `unread.ts` (read positions, and where a space was read to when opened), `seen.ts` (how far Activity has been looked at, and the dot on the bell), `theme.ts` (palettes and sizes, `useColors()` is the only way to get a color), `fonts.ts` and `app-fonts.ts` (Schibsted Grotesk on the web and on phones, and Source Serif 4 italic for notes). |
| `e2e` | Browser tests against running servers: landing sign-up, entering a code you already have, two people chatting, scrolling and swiping on a phone, a script missing after a release. |
| `.github/workflows` | `ci.yml` checks, `preview.yml` an environment per PR, `deploy.yml` staging on merge and production on a published release. |

Data flow: a tap makes a command → `decide` applies it on the device → `SpaceSync` sends it → the space's room runs the same `decide`, numbers the events and stores them → every member's device applies them.
Tests: `packages/*/test`, `apps/edge/test` (the real Workers runtime, `@cloudflare/vitest-plugin`), `apps/site/test`, `*.test.ts` beside the code in `apps/app/src`, and `e2e`.

Domains: `buildpair.app` landing and sign-up, `app.buildpair.app` the web app, `api.buildpair.app` the API (staging: `staging.`, `app-staging.`, `api-staging.`). Sessions are cookies shared across `buildpair.app` subdomains. Invite links are `buildpair.app/join/<token>`.

## Commands

| What | Command |
|---|---|
| All checks, before every commit | `pnpm check` (lint, typecheck, tests) |
| Format | `pnpm format` |
| Run locally | `pnpm --filter @buildpair/edge dev` (API, 8787) and `pnpm --filter @buildpair/app web` (web app, 8081) |
| Browser tests | `pnpm --filter @buildpair/e2e smoke` and `signup` (setup in `docs/DECISIONS.md`, Working notes) |
| D1 migration after a schema change | `pnpm --filter @buildpair/edge db:generate` |

## Hard rules

- Every change to a space is a command handled by `decide`; never write space data any other way.
- Durable Objects: no `setTimeout`/`setInterval` (use alarms) so rooms can hibernate; schema changes bump `SCHEMA_VERSION` in `space-room.ts` and migrate on wake.
- D1 migrations must be backward compatible (add now, remove in a later release).
- Events about "only visible to me" items go to their owner only (`canSee`). Test privacy for every new event type.
- Never log message text, item titles or emails in production code paths.
- Errors shown to people say what happened and what to do, in plain words.
- This repository and its issues are public. Never put secrets, personal addresses or details of an unfixed serious security hole in a card, PR or commit. Use a draft card on the private board for those.

## Who decides

Autonomy: autonomous. Since 2026-10-16 the agent drives the project to completion and the owner reviews later. Make product, design and technical decisions yourself and keep going. Log each real decision in `docs/DECISIONS.md` marked "Claude's call" with the date, so the owner can roll it back.

Ask the owner first for: releasing to production (the approval click), anything that costs money or needs a new account or terms, new permissions, deleting data, and things only the owner can do (phones, DNS, store accounts). Put those on a card in **Needs owner**, then carry on with other work.

Build up to three features at once when they share no files (owner, 2026-12-28, was one at a time). Check each in the browser at desktop and phone width, and review and merge each on its own. The owner tries things on staging and sends short feedback. Act on that first.

## Board and session memory

- Board https://github.com/users/hacka-tron/projects/5 holds all work, finished work included (`kanban-board` skill, `python3 ~/.claude/template/core/skills/kanban-board/board.py next`). There is no BACKLOG file. The In progress and Needs owner columns and each card's State section are the resume point.
- Claim a card before any code, keep its State current, and put `Closes #N` in the PR. New work found on the way becomes a new card.
- Rank orders Ready and Backlog cards (1 is first). Give a new card a Rank: the owner's feedback first, then Priority, then what unblocks other cards. A card never ranks above its open blocker.
- A Needs owner card starts with the exact question or action, and has no Rank.
- `docs/DECISIONS.md` holds owner decisions, accepted limitations and working notes.

## Review and merge

- Work on a branch and open a pull request into `main` with the template filled in. Merge with a squash once every check is green (`gh pr checks N`), without asking. A merge deploys staging, so check the Deploy run afterwards.
- `review-gate` is required for changes to sign-in, access to spaces, privacy, protocol or stored data, the sync layer, and anything that handles user input, files or outside services. Put the verdict in the PR body. Other changes skip it, and the PR says so.
- Deployed to staging is not released. Production goes out only through a published GitHub release and the owner's approval.

## Before you touch X, read Y

| Before you touch... | Read |
|---|---|
| Structure, rooms, sync | `docs/ARCHITECTURE.md` |
| What the product does, wording, brand | `docs/PRODUCT.md` |
| Chat or to-dos | `docs/design/chat-study.md`, `docs/design/todo-study.md` |
| A new screen or visual redesign | The mockups in `docs/design/`, then a Claude Design canvas first (owner overlay) |
| Anything in `apps/app` | `apps/app/AGENTS.md`. Use `npx expo install` for Expo packages. |
| Deploys, secrets, environments | `docs/SETUP.md` |
