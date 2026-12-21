// Makes the made-up people and spaces the portfolio pictures show. Needs the API on 8787 started with
// EMAIL_PROVIDER=test (the code is 424242). Usage: node seed.mjs [apiUrl] [webOrigin]. Prints Maya's sign-in as JSON.
// Maya Chen owns Ship v1 of Tidepool, Life and Fitness, and supports Ana (First half marathon) and Priya (Design portfolio).
import { randomBytes } from "node:crypto";

const API = process.argv[2] ?? "http://localhost:8787";
const ORIGIN = process.argv[3] ?? "http://localhost:8081";
const TAG = process.env.SEED_TAG ?? String(Date.now());
const PASSWORD = "correct horse battery";

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function ulid() {
  let t = Date.now();
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = B32[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const r = randomBytes(16);
  let rand = "";
  for (let i = 0; i < 16; i++) rand += B32[r[i] % 32];
  return time + rand;
}
const now = () => new Date().toISOString();
const day = (offset) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

class Person {
  constructor(name) {
    this.name = name;
    this.email = `${name.toLowerCase()}-${TAG}@example.com`;
    this.cookies = new Map();
  }
  async call(path, { method = "GET", body } = {}) {
    const res = await fetch(API + path, {
      method,
      headers: {
        "content-type": "application/json",
        origin: ORIGIN,
        cookie: [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; "),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(";");
      const i = pair.indexOf("=");
      this.cookies.set(pair.slice(0, i), pair.slice(i + 1));
    }
    const text = await res.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch {}
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text.slice(0, 200)}`);
    return json;
  }
  async signUp() {
    const fullName = this.name === "Maya" ? "Maya Chen" : this.name;
    await this.call("/api/auth/sign-up/email", {
      method: "POST",
      body: { name: fullName, email: this.email, password: PASSWORD },
    });
    await this.call("/api/auth/email-otp/verify-email", {
      method: "POST",
      body: { email: this.email, otp: "424242", password: PASSWORD },
    });
    this.id = (await this.call("/me")).id;
  }
  async space(name, purpose) {
    return (await this.call("/spaces", { method: "POST", body: { name, purpose } })).id;
  }
  async run(spaceId, type, payload) {
    const out = await this.call(`/spaces/${spaceId}/commands`, {
      method: "POST",
      body: { commands: [{ id: ulid(), type, at: now(), payload }] },
    });
    const r = out.results[0];
    if (!r?.ok) console.warn(`  ${this.name} ${type} refused:`, r?.reason ?? JSON.stringify(r));
    return r;
  }
  async add(spaceId, title, extra = {}) {
    const itemId = ulid();
    await this.run(spaceId, "item.create", { itemId, kind: "todo", title, ...extra });
    return itemId;
  }
  async say(spaceId, body) {
    const messageId = ulid();
    await this.run(spaceId, "message.send", { messageId, body });
    return messageId;
  }
  react(spaceId, messageId, emoji) {
    return this.run(spaceId, "reaction.toggle", { messageId, emoji });
  }
}

/** The owner lets `guest` in through an invite link. */
async function join(owner, spaceId, guest) {
  const { token } = await owner.call(`/spaces/${spaceId}/invites`, { method: "POST" });
  const r = await guest.call(`/invites/${token}/accept`, { method: "POST" });
  if (r.status !== "member")
    await owner.call(`/spaces/${spaceId}/requests/${guest.id}/approve`, { method: "POST", body: {} });
}

const maya = new Person("Maya");
const jordan = new Person("Jordan");
const priya = new Person("Priya");
const sam = new Person("Sam");
const ana = new Person("Ana");
for (const p of [maya, jordan, priya, sam, ana]) await p.signUp();
console.error("accounts made");

// Ship v1 of Tidepool: Maya, Jordan, Priya, Sam.
const ship = await maya.space(
  "Ship v1 of Tidepool",
  "The first release in front of 20 beta sailors by mid-January.",
);
for (const g of [jordan, priya, sam]) await join(maya, ship, g);
const goal = ulid();
await maya.run(ship, "item.create", {
  itemId: goal,
  kind: "goal",
  title: "Launch the Tidepool beta to 20 sailors",
  dueOn: day(27),
});
const steps = [];
for (const t of [
  "Write the onboarding emails",
  "Fix the Android crash on launch",
  "Record the demo video",
  "Send the invites",
])
  steps.push(await maya.add(ship, t, { parentId: goal }));
await maya.run(ship, "item.complete", { itemId: steps[0], on: day(0) });
await maya.add(ship, "Reply to the three beta feedback emails", { dueOn: day(-2) });
await maya.add(ship, "Review Jordan's pull request", { dueOn: day(0), dueTime: "14:00" });
await maya.add(ship, "Weekly metrics review", { dueOn: day(0), repeat: { kind: "week", days: [5] } });
const changelog = await maya.add(ship, "Publish the v0.9 changelog", { dueOn: day(0) });
await maya.run(ship, "item.complete", { itemId: changelog, on: day(0) });
await maya.add(ship, "Rewrite the pricing page copy", { dueOn: day(3) });
await maya.add(ship, "Set up error tracking");
await sam.say(ship, "Then I am in. Sending you my harbour list tomorrow.");
await jordan.say(ship, "Reviewed the PR.");
const two = await jordan.say(ship, "Two small comments, nothing scary.");
const thanks = await maya.say(ship, "Thank you! It took four tries to get the curve right.");
await jordan.react(ship, thanks, "❤️");
await sam.react(ship, thanks, "❤️");
await priya.say(ship, "Anything I can design for the beta invite email?");
await priya.say(ship, "I have an hour free tonight.");
await maya.say(ship, "A header image would be amazing. I will send the brand colors.");
await maya.run(ship, "item.complete", { itemId: steps[1], on: day(0) });
await maya.say(ship, "Android crash is fixed. It was a missing permission on first launch.");
await sam.react(ship, two, "👍");
await maya.run(ship, "item.update", {
  itemId: steps[0],
  body: "Onboarding emails are written. Next up is the Android fix, then the demo video.",
});

// Life: Maya and Jordan.
const life = await maya.space("Life", "Family, health and the house.");
await join(maya, life, jordan);
await maya.add(life, "Book the dentist", { dueOn: day(-3) });
await maya.add(life, "Pick up groceries", { dueOn: day(0), dueTime: "18:30" });
const read = ulid();
await maya.run(life, "item.create", {
  itemId: read,
  kind: "habit",
  title: "Read for 20 minutes",
  timesPerWeek: 5,
});
for (const o of [-3, -2, -1]) await maya.run(life, "item.complete", { itemId: read, on: day(o) });
await jordan.say(life, "Ten testers by Wednesday feels doable.");

// Fitness: only Maya.
const fit = await maya.space("Fitness", "Move every week.");
const run = ulid();
await maya.run(fit, "item.create", {
  itemId: run,
  kind: "habit",
  title: "Run three times a week",
  timesPerWeek: 3,
});
for (const o of [-3, -1]) await maya.run(fit, "item.complete", { itemId: run, on: day(o) });

// First half marathon is Ana's, and Design portfolio is Priya's. Maya supports both.
const half = await ana.space("First half marathon", "Training for the spring race.");
await join(ana, half, maya);
await join(ana, half, jordan);
const longRun = await ana.add(half, "Long run, 10 miles", { dueOn: day(2) });
const tempo = await ana.add(half, "Tempo run, 5 miles", { dueOn: day(0) });
await ana.run(half, "item.complete", { itemId: tempo, on: day(0) });
await ana.say(half, "Tempo done. Legs felt heavy but the pace held.");
const hm = await ana.say(half, "Eleven weeks to go. Long run on Saturday.");
await maya.react(half, hm, "🔥");
await jordan.react(half, hm, "👏");
await maya.say(half, "You are going to love race day. Pack the gels the night before.");
await ana.say(half, "Gels are on the shopping list now. Thank you!");
const port = await priya.space("Design portfolio", "Three case studies by March.");
await join(priya, port, maya);
const study = await priya.add(port, "Finish the Harbourlight case study", { dueOn: day(1) });
const wire = await priya.add(port, "Redraw the onboarding wireframes", { dueOn: day(0) });
await priya.run(port, "item.complete", { itemId: wire, on: day(0) });
await priya.say(port, "Wireframes are redrawn. Case study two is next.");
const pr = await priya.say(port, "Does the intro paragraph read too long?");
await maya.say(port, "A little. Cut the second sentence and it sings.");
await priya.say(port, "Done. Sending you the new draft tonight.");

// Spaces other people show on Discover.
const rust = await sam.space("Learn Rust", "Build a small command line tool a week.");
await sam.add(rust, "Finish chapter 4", { dueOn: day(1) });
await sam.call(`/spaces/${rust}/listing`, { method: "POST", body: { on: true } });
const novel = await jordan.space("Morning pages", "Write 500 words before breakfast.");
await jordan.add(novel, "Write the first scene", { dueOn: day(1) });
await jordan.call(`/spaces/${novel}/listing`, { method: "POST", body: { on: true } });
const shop = await priya.space("Pottery shop launch", "Opening an online store by February.");
await priya.add(shop, "Photograph the first ten pieces", { dueOn: day(4) });
await priya.call(`/spaces/${shop}/listing`, { method: "POST", body: { on: true } });
const bike = await ana.space("Ride to the coast", "Training for a 60 mile ride in May.");
await ana.add(bike, "Service the bike", { dueOn: day(5) });
await ana.call(`/spaces/${bike}/listing`, { method: "POST", body: { on: true } });

// Maya shows Fitness on Discover, and Sam offers support (a request waiting in Activity).
await maya.call(`/spaces/${fit}/listing`, { method: "POST", body: { on: true } });
await sam.call(`/discover/${fit}/offer`, {
  method: "POST",
  body: { note: "I run most mornings. Happy to keep you honest." },
});

// Symbols instead of the automatic ones, so each space wears something that fits it.
const icon = (name) => ({ kind: "icon", name });
const emoji = (value) => ({ kind: "emoji", value });
for (const [who, id, symbol] of [
  [maya, ship, icon("boat")],
  [maya, life, icon("house")],
  [maya, fit, icon("dumbbell")],
  [ana, half, emoji("🏃")],
  [priya, port, icon("pen")],
  [sam, rust, icon("code")],
  [jordan, novel, icon("book")],
  [priya, shop, emoji("🏺")],
  [ana, bike, emoji("🚲")],
])
  await who.run(id, "space.edit", { symbol });

// Maya says what she is building, and her supporters give her compliments.
await maya.call("/api/auth/update-user", {
  method: "POST",
  body: { building: "Tidepool, a sailing log for beginners" },
});
for (const [who, tag] of [
  [jordan, "honest"],
  [priya, "keeps_me_going"],
  [sam, "keeps_me_going"],
  [jordan, "friendly"],
  [sam, "great_advice"],
])
  await who.call(`/people/${maya.id}/compliments`, { method: "POST", body: { tag, on: true } });

const out = { maya: maya.email, password: PASSWORD, tag: TAG, shipId: ship, lifeId: life };
console.log(JSON.stringify(out));
