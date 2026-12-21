# Design review of the landing page and the web app

Written 2026-12-18 after the owner asked for "a modern perspective", with a site that is "very functional and useful but exciting". The screens were looked at with made-up data at desktop and phone width, in light and dark.

**The answer in short.** Redesign the landing page. Refresh the web app, and keep its structure. The proposal is a [canvas](https://claude.ai/artifact/2EsrP14BFW1uTC1mqKG31W) (private to the owner) with the landing page, Today and chat at both widths, redrawn on 2026-12-20 after the owner's feedback, now in blue and white. Nothing on the live site changes until the owner approves it.

## What we compared with

- The home pages of [Things](https://culturedcode.com/things/), [Todoist](https://www.todoist.com/), [Linear](https://linear.app/), [Focusmate](https://www.focusmate.com/) and [Partiful](https://partiful.com/). Most open with a short headline, one or two buttons and a large picture of the product or of people. None starts with a long form.
- [Nielsen Norman Group on home pages](https://www.nngroup.com/articles/homepage-design-principles/). Keep to layouts people already know, and don't use motion only to get attention.
- [Linear on its 2026 refresh](https://linear.app/now/behind-the-latest-design-refresh). "Don't compete for attention you haven't earned", and "Structure should be felt not seen".
- [Google's research on expressive design](https://design.google/library/expressive-material-design-google-research). Bolder size, color and shape helped people spot the main control up to four times faster. Breaking familiar patterns, such as removing labels or the shape of a list, made apps harder to use. These are Google's own studies of its own design system.
- [Todoist's task view](https://www.todoist.com/inspiration/todoist-new-task-view), which uses the right side of a wide screen for detail.
- [Nielsen Norman Group on animation](https://www.nngroup.com/articles/animation-duration/). Most motion should take 100 to 500 milliseconds, and feedback on a tap about 100.

## Landing page

| | |
|---|---|
| Works | The headline says what it is. The notes in the margin are ours alone, and they show the point of the product, which is people noticing. |
| Gets in the way | The sign-up form asks for a name, an email and a password before the page has shown anything. It fills the first screen. On a phone it pushes the product picture off the first screen. |
| Dated or flat | Everything is pale and about the same weight. Below the first screen there are many small blocks of text and little of the product. Nothing responds to the visitor, and the page ends quietly. |

**Recommendation: redesign.** Keep the name, the logo, the royal blue, both typefaces, the headline and the margin notes.

The proposal opens on a full field of our blue with a much larger headline. One email box replaces the three-field form. The product picture is large and it works, so a visitor can tick a to-do and see a friend answer. That one moment explains Buildpair better than a paragraph. Spaces become four large tiles in their own colors, and there is less text overall.

Two things to know.

- The name and password still have to be asked for. They would follow in the same place after the email, so there is nothing more to fill in, but it becomes two short steps in place of one long one.
- Evidence on where to ask for sign-up is mixed. [Nielsen Norman Group](https://www.nngroup.com/articles/login-walls/) advises showing value first. [A 2021 field experiment](https://pubsonline.informs.org/doi/10.1287/isre.2021.0999) found that asking early raised registrations. One email box beside a working picture is a middle way, and we should compare sign-ups before and after.

**The phone page, redrawn 2026-12-20.** The owner found it "a bit busy". It is now less than half as long, with one button and one idea in each part. It says what Buildpair is, shows a friend answering, and shows that you choose who sees what.

## Web app

| Screen | Works | Gets in the way | Dated or flat |
|---|---|---|---|
| Sign-in | Short and clear | Nothing found | Plain, and fine that way |
| Today | Grouped by space, overdue first, quick to scan | The + button on a phone covers a row's date | The right half is empty on a wide screen. The people are only tiny circles |
| Upcoming | Same habits as Today | Nothing found | Same empty half |
| Spaces | Easy to find a space | Sign out sits here on a phone, where it is easy to hit | Rows look alike though each space has its own color |
| A space | Chat and list side by side | Names and to-dos are cut off ("Ship v1 of Ti…"). The time repeats under every message | The goal, which is why the space exists, is one more row in a list |
| Supporting | Says who is quiet | Narrower than the other screens for no reason | People look like list rows |
| Discover | Simple | Text and buttons touch the edge of the card | Same empty half |
| Activity | Complete | Its back link differs from the one on Profile | Same empty half |
| Profile | Has what is needed | The summary comes before the name, and some facts appear twice | Same card edge problem as Discover |
| Adding | Says back what it understood, with one tap to undo | Nothing found | Plain, and fine that way |
| An item's details | Everything in one place | Seven actions look about equally important | Nothing found |
| A new account | Says what a space is and offers to make one | Spaces has only a line of text | The first screen a person sees is nearly blank |

Dark mode works on all of them.

**Recommendation: refresh.** The structure is what people know from other to-do apps, and the Google research above is a warning against breaking that. So the same screens, menu and taps stay. What changes is this.

- **The people show up.** On a wide screen, Today gets a side column with what your people said and who has gone quiet. On a phone it is one line at the top.
- **A space has its own symbol or emoji,** and its goal sits on top with its progress. This replaced the idea of a color per space, see below.
- **Nothing important is cut off.** Names and to-dos wrap. A run of messages shows its sender and time once.
- **Bigger type, fewer lines.** The app takes the typeface the landing page already has, in place of the system one. Overdue items sit in their own block.
- **The + button moves into the middle of the phone's tab bar,** so it covers nothing.

**Chat, redrawn 2026-12-20.** The owner called chat "one of the core features" and asked for it to be really polished. The canvas shows an ordinary day, a busy evening and a new empty space.

- A run of messages from one person sits together under one name and time.
- After time away, a line marks where the new messages start.
- A finished to-do is a card with a high five on it, and a nudge is a quiet line, so neither reads like a message.
- Reactions sit on the message they belong to.
- A new space says what to do first, which is to invite someone or add a to-do.

These build on [the chat study](chat-study.md).

## Blue and white, 2026-12-20

The owner liked the refresh and the layouts, and found that "too many colors make this seem like a circus". So the design now has one color.

- Blue and white, with grey for quiet text. Blue and black in dark mode. Emoji are the only other colors.
- Overdue items stand in their own block with bold dates, not red. Someone going quiet is a blue block, not amber.
- People are told apart by their initial and name. You are solid blue, everyone else is outlined, see below.
- Each space gets a symbol or an emoji, picked by its owner and the same for everyone in it.

What this follows.

- [Nielsen Norman Group on color](https://www.nngroup.com/articles/color-enhance-design/) suggests a palette of about three colors, so the important things stand out.
- [Things](https://www.macstories.net/reviews/things-38-brings-dark-modes-to-the-ios-task-manager/) uses blue as its accent in its dark and its black look.
- [Notion pages](https://www.notion.com/help/guides/page-icons-and-covers), [Apple Reminders lists](https://support.apple.com/guide/reminders/remn8f00ee72/mac) and [WhatsApp groups](https://maketecheasier.com/change-whatsapp-profile-picture/) let people pick an icon, a symbol or an emoji.

## Something of its own, 2026-12-20

The owner liked the blue and white version and found it "a bit similar to facebook". What made it look that way was a mid blue banner across the top, round pale faces, and grey rounded chat bubbles beside blue ones. All three are gone.

The new idea comes from our own mark, a solid shape and an outlined shape side by side, "you and the person in your corner". **Solid is you, outline is the people in your corner.**

- **People.** You are a solid square with soft corners. Everyone else is an outlined one. A group overlaps like the mark does.
- **Chat.** Your messages are solid, theirs are outlined. No grey bubbles.
- **Ticks.** A finished to-do is a solid square. When someone cheers it, their outlined square joins it, and the two together are the mark.
- **Progress** is a solid bar inside an outline.
- **Landing page.** White at the top. A big solid block holds your goal, and your people's outlined notes overlap it. Ticking the to-do brings Sam's square in beside your tick.
- **Blue.** A deeper ink blue (`#1C34B8`, and `#3346DA` on black).
- Notes from your people keep the slanted book type, on the landing page and in the people column.

What this follows.

- [Dropbox](https://brand.dropbox.com/logo) builds its look from the shape of its logo, and says these planes are "at the heart of our visual identity". It also has a blue and a typeface of its own.
- [Meta on Facebook's look](https://www.meta.com/design-at-meta/blog/redefining-facebooks-brand-identity/) names the core blue, the "f" and its own typeface as what makes it Facebook, so our blue has to be a different one and can't do the job alone.
- [Bluesky's butterfly](https://en.wikipedia.org/wiki/Bluesky) came from something its own users already did.

The evidence is thin on whether shape beats color for being recognised. A study said to show it was only seen second hand, and none of these pages compares the two.

## What it must not cost

- No common task takes more taps than today.
- Text keeps the contrast that WCAG 2.2 AA asks for, in light and dark.
- Motion is short and answers something the person did. With Reduce Motion on, the end state simply appears.
- Pages stay quick to open. There are no new pictures or libraries. The landing page gets a small script for the to-dos a visitor can tick. The app loads one new typeface file, from our own address, and shows text in the system typeface until it is there.

## If it is approved

Each becomes its own card and pull request, in this order.

1. Landing page.
2. The app's typeface, sizes and shared rows, plus the small faults in the table above and a warmer first screen for new accounts.
3. A space, with its symbol or emoji, goal and grouped messages.
4. Today, with the people column and the phone's tab bar.
5. Supporting, Activity, Discover and Profile in the same style.

If the answer is no, the small faults in the table are still worth fixing.
