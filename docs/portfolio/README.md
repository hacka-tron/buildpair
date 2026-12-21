# Buildpair

![Buildpair thumbnail](thumbnail.png)

Buildpair is a to-do and goals app for builders that you share with a few people you trust. They see your goals move, notice when one goes quiet, and tell you how it looks from the outside. One Expo codebase runs on iOS, Android and the web, and the backend runs entirely on Cloudflare.

The web app and the API run on staging at [app-staging.buildpair.app](https://app-staging.buildpair.app). Production has not been released, so there is no public launch yet. The iPhone and Android apps are not in the stores. Code at [github.com/hacka-tron/buildpair](https://github.com/hacka-tron/buildpair).

## Short descriptions

One line. A social to-do and goals app where a few trusted supporters keep your goals moving.

Two sentences. Buildpair is a to-do and goals app for builders that you share with a few people you trust. Your supporters see your goals move, notice when one goes quiet, and talk about it in each space's live chat.

Paragraph. Plenty of apps track to-dos, but working alone on a side project or a startup still feels lonely. Buildpair keeps your goals and to-dos in spaces, and the people you invite to a space watch it move. Finishing something posts a line to the space's chat, supporters react and reply, and when you go quiet for a week they see a prompt to check in on you. It runs on iOS, Android and the web from one codebase, with a backend built on Cloudflare Workers and a Durable Object per space so every change syncs live and works offline.

## The problem

Builders such as founders, indie hackers and people shipping side projects usually work alone. Public feeds and maker communities turn into broadcasting with little back and forth, and to-do apps have no sense of anyone watching. Buildpair is built around the idea that accountability comes from a small audience of specific people who are close enough to care and far enough from the work to be honest.

## What it does

- **Spaces.** Everything lives in a space, which is a list plus one chat. Each space wears one of twenty icons or an emoji. Sharing is set per space, and any single item can stay private inside a shared space.
- **To-dos, habits and goals.** A single date makes a to-do. A count a week ("gym 4x a week") makes a habit with weekly progress. A goal has a due date and steps underneath, and the space shows the goal and its progress at the top. The add box reads dates and repeats from plain words, such as "dentist friday 3pm".
- **Today and Upcoming.** Today gathers your own things from every space, with late ones in an Overdue block, and a column of recent words from your people. Upcoming lists the next seven days as one agenda.
- **Updates come from the work itself.** Ticking an item posts a line to the chat, and supporters react with emoji that stack into one chip with a count. Other people's finished items get a high five button.
- **Supporters.** The people you invite see progress, react and reply. The Supporting screen lists the spaces others share with you. When a space's owner has said nothing for a week, supporters see a check-in prompt that the owner never sees, and can nudge them with a wave in the chat.
- **Invites by link and Discover.** Anyone with a space's link can ask to join, and the owner lets them in. A space can also be shown on Discover, where people offer support with a short note that arrives as a join request. Activity shows requests and reactions aimed at you.
- **Profiles.** Profiles show what a person is building, plus badges and compliments from their supporters. You can block and report people, and delete your account.
- **Offline first.** Changes apply instantly on the device, queue while offline and sync on reconnect with no duplicates.
- **Sign-in.** People sign in with email and password. An emailed 6-digit code confirms a new address or resets a password.
- **Light and dark.** Every screen has a light and a dark look.

Not built yet are Jira and other tool sync, a shared focus timer, reminders, push notifications and the store releases. The weekly review was removed on purpose.

## How it's built

| Layer | Choice |
|---|---|
| App | Expo SDK 58 and React Native 0.88, one codebase for iOS, Android and web, with Expo Router |
| API | Cloudflare Workers with Hono |
| Real-time core | One Durable Object per space that owns its event log, chat and live sockets, plus one per person for their inbox |
| Data | SQLite inside each Durable Object, D1 for global data, Drizzle for the schema |
| Auth | Better Auth with email and password, an emailed code to confirm the address, sessions shared across subdomains |
| Shared rules | A TypeScript domain package that runs the same rules on the device and on the server |
| Contracts | Zod schemas for every command, event and socket message, with a versioned protocol |
| Email | Resend for confirmation and reset codes |
| Delivery | GitHub Actions with a full preview environment per pull request, automatic staging deploys and approval-gated production releases |

## Engineering highlights

**Each space is its own small database.** The product's unit is the space, so the architecture uses the same unit. A Durable Object per space is the only writer for that space. It numbers every event, stores the log in its own SQLite database and runs the WebSocket connections for everyone in it. That gives strong consistency inside a space without a central database becoming the bottleneck.

**One set of rules on the phone and on the server.** Every change to a space is a command handled by a pure `decide(state, command, actor)` function, and events are applied with `applyEvent`. The app runs the same functions for instant optimistic updates, and the server runs them to make the authoritative decision. The two never disagree about the rules.

**A sync engine built for bad networks.** The app keeps a local copy of each space, a persisted queue of pending commands and a cursor into the event log. Commands carry IDs, so retries are safe. When a socket reconnects the app catches up on any gap in the sequence.

**Privacy enforced on the server.** Items marked "only visible to me" never reach other members. The server filters every event by who is allowed to see it, and each new event type gets a privacy test.

**A pipeline that treats every pull request like production.** Each pull request gets its own API Worker, its own Durable Objects, its own D1 database and a preview web app, then a cleanup job removes them when the pull request closes. Merges deploy to staging automatically. Production deploys only when a release is published and approved, and secrets flow from GitHub environments to the Workers with nothing set by hand.

**Email that cannot be abused.** Confirmation and reset codes belong to the device that asked for them, with a limited number of tries and a short life. Password tries are counted exactly per account, and the staging and preview environments can limit sign-up to a list of emails (the list is built and currently switched off).

## Quality

- 1,068 automated tests pass in the latest `pnpm check` run. They cover the domain rules (245), the protocol (117), the sync engine (17), the landing page worker (12), the API (394) and the app (283). API tests run inside the real Workers runtime.
- Two browser test scripts run on every pull request. One has two people sign in, create and join a space, chat live, react and see a completion line appear, and also scrolls and swipes on a phone. The other covers sign-up from the landing page on desktop and mobile.
- Lint, type checks and a secret scan run on every pull request, and CodeQL scans the code on pushes, pull requests and every week.

## Design

The look is blue, white and grey, with black in dark mode, and emoji are the only other color. The brand blue is `#1C34B8`. The typeface is Schibsted Grotesk, with an italic Source Serif 4 for the words of the people in your corner. The rule is that solid is you and outline is everyone else, so your messages and your face are solid blue and theirs are outlined. Every screen supports light and dark modes and follows each platform's conventions.

## Status

The app is deployed to staging and production has not been released. People can sign in, see Today across all their spaces, add to-dos, habits and goals, create spaces, invite others by link, chat live with stacked reactions and watch completions post to the chat. Supporting, Discover, Upcoming, Activity and profiles are built, and so are blocking, reporting and deleting an account. The app has a sidebar layout on desktop and a tab bar with the add button in the middle on phones. Offline sync, the landing page and the full CI and deploy pipeline are in place.

![The working app](app-live.png)

## Images

All images are 2x resolution PNGs. Every app picture is a screenshot of the real web app running on a local build, with made-up people (Maya, Jordan, Priya, Sam and Ana). The `app-phone-*` pictures are the web app at phone width, not the native build. The landing page pictures are screenshots of the site on a local build. No picture shows a real person, address or invite link, and the invite link in `app-desktop-invite.png` was replaced with a made-up one.

The seven boards are composed from those screenshots on plain device frames. Their HTML and the scripts that take and compose every picture are in `source/`, see `source/README.md`.

| File | What it shows | Size |
|---|---|---|
| `thumbnail.png` | Project thumbnail with the Today screen on desktop and phone | 1600 × 1000 |
| `social-cover.png` | Social and link preview cover with Today and Supporting on phones | 1200 × 630 |
| `app-live.png` | A space on desktop with Today and a space on phones | 1600 × 1000 |
| `landing-page.png` | Landing page on desktop (light) and phone (dark) | 1600 × 1000 |
| `phone-trio.png` | Today, a space with its chat, and Supporting on phones | 1600 × 1000 |
| `desktop-space.png` | A space on desktop with its list, chat and people | 1600 × 1000 |
| `phone-lineup.png` | Spaces, Discover, a profile and a space in dark mode on phones | 1600 × 1000 |

Files in `screens/`

| File | What it shows | Size |
|---|---|---|
| `app-desktop-today.png` | Today with the people column | 1440 × 900 |
| `app-desktop-space.png` | A space with its goal, list, chat and people | 1440 × 900 |
| `app-desktop-space-dark.png` | The same space in dark mode | 1440 × 900 |
| `app-desktop-spaces.png` | The Spaces list | 1440 × 900 |
| `app-desktop-invite.png` | The invite sheet, with a made-up link | 1440 × 900 |
| `desktop-upcoming.png` | Upcoming, the next seven days as an agenda | 1180 × 710 |
| `desktop-supporting.png` | Supporting, the people you support | 1180 × 710 |
| `desktop-discover.png` | Discover, spaces people share | 1180 × 710 |
| `app-phone-today.png` and `app-phone-today-dark.png` | Today in light and dark | 390 × 844 |
| `app-phone-space.png` and `app-phone-space-dark.png` | A space and its chat in light and dark | 390 × 844 |
| `app-phone-spaces.png` | The Spaces list | 390 × 844 |
| `app-phone-add.png` | The add sheet reading a date from plain words | 390 × 844 |
| `app-phone-signin.png` | The sign-in screen | 390 × 844 |
| `app-phone-activity.png` | Activity, a request and a reaction | 390 × 844 |
| `phone-supporting.png` | Supporting | 390 × 844 |
| `phone-discover.png` | Discover | 390 × 844 |
| `phone-profile.png` | A profile | 390 × 844 |
| `landing-desktop-light.png` | The landing page on desktop, light | 1440 × 900 |
| `landing-desktop-full.png` | The whole landing page on desktop | 1440 × 3254 |
| `landing-mobile-dark.png` | The landing page on a phone, dark | 390 × 844 |

The sizes in the tables are CSS pixels. Each file is twice as many pixels on each side.
