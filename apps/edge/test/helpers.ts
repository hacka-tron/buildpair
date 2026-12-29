import { env, SELF } from "cloudflare:test";
import { newId } from "@buildpair/domain";
import { type CommandInput, PROTOCOL_VERSION, type ServerMessage } from "@buildpair/protocol";
import { TEST_OTP } from "../src/auth";

const ORIGIN = "http://localhost:8081";
const BASE = "http://localhost:8787";

export interface Client {
  cookie: string;
  get(path: string): Promise<Response>;
  post(path: string, body?: unknown): Promise<Response>;
}

export const PASSWORD = "correct horse battery";

/** Make an account with a password, confirm the email (the test provider always issues TEST_OTP), and return a
 * client with the session cookie. */
export async function signIn(email: string): Promise<Client> {
  const headers = { "content-type": "application/json", origin: ORIGIN };
  const made = await SELF.fetch(`${BASE}/api/auth/sign-up/email`, {
    method: "POST",
    headers,
    body: JSON.stringify({ name: email.split("@")[0], email, password: PASSWORD }),
  });
  if (!made.ok) throw new Error(`sign up: ${made.status} ${await made.text()}`);
  // The code belongs to the device that made the account, so the device sends back the cookie it was given.
  const device = made.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const res = await SELF.fetch(`${BASE}/api/auth/email-otp/verify-email`, {
    method: "POST",
    headers: { ...headers, cookie: device },
    body: JSON.stringify({ email, otp: TEST_OTP, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`verify: ${res.status} ${await res.text()}`);
  const cookie = res.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const withAuth = { cookie, origin: ORIGIN };
  return {
    cookie,
    // Catch-up reads carry the protocol version, as the app sends it. Tests of the refusal send their own.
    get: (path) =>
      SELF.fetch(
        `${BASE}${path}${/\/events\?/.test(path) && !/[?&]v=/.test(path) ? `&v=${PROTOCOL_VERSION}` : ""}`,
        {
          headers: withAuth,
        },
      ),
    post: (path, body) =>
      SELF.fetch(`${BASE}${path}`, {
        method: "POST",
        headers: { ...withAuth, "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      }),
  };
}

export const command = (c: Omit<CommandInput, "id" | "at">) => ({
  id: newId(),
  at: new Date().toISOString(),
  ...c,
});

/** Open a space socket and collect what the server sends. */
export async function openSocket(client: Client, spaceId: string) {
  const { ticket } = (await (await client.post(`/spaces/${spaceId}/ticket`)).json()) as { ticket: string };
  const res = await SELF.fetch(`${BASE}/spaces/${spaceId}/ws?ticket=${ticket}`, {
    headers: { upgrade: "websocket" },
  });
  const ws = res.webSocket;
  if (!ws) throw new Error(`no websocket: ${res.status}`);
  ws.accept();
  const received: ServerMessage[] = [];
  const waiters: Array<() => void> = [];
  ws.addEventListener("message", (e) => {
    received.push(JSON.parse(e.data as string));
    for (const w of waiters.splice(0)) w();
  });
  const waitFor = async (pred: (m: ServerMessage) => boolean, timeoutMs = 2000): Promise<ServerMessage> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const hit = received.find(pred);
      if (hit) return hit;
      if (Date.now() > deadline) throw new Error(`timed out; got ${JSON.stringify(received)}`);
      await new Promise<void>((r) => {
        waiters.push(r);
        setTimeout(r, 50);
      });
    }
  };
  return { ws, received, waitFor, send: (m: unknown) => ws.send(JSON.stringify(m)) };
}

type Told = { spaceId: string; done: Promise<unknown> };
let told: Told[] | undefined;
/** Writes down each time a person's hub is told of a new request to join, from the first call on. */
function listen(): Told[] {
  if (told) return told;
  const heard: Told[] = [];
  told = heard;
  const hubs = env.USER_HUB;
  const get = hubs.get.bind(hubs);
  hubs.get = (id, options) => {
    const hub = get(id, options);
    const tell = (...args: Parameters<typeof hub.requestsChanged>) => {
      const answer = get(id, options).requestsChanged(...args);
      if (args[1] && !args[1].what)
        heard.push({ spaceId: args[0], done: Promise.resolve(answer).catch(() => undefined) });
      return answer;
    };
    return Object.defineProperty(hub, "requestsChanged", { value: tell });
  };
  return heard;
}

/**
 * Asks to join a space, by link or by offering support, and waits until the owner's hub has been told and is done
 * with it. That happens after the answer, so a test that looks at the hub next, also to see that nothing is there,
 * has to wait for it.
 */
export async function askAndTell(spaceId: string, ask: () => Promise<Response>): Promise<Response> {
  const heard = listen();
  const mine = () => heard.filter((t) => t.spaceId === spaceId);
  const before = mine().length;
  const res = await ask();
  if (res.status !== 200) throw new Error(`ask: ${res.status}`);
  const until = performance.now() + 5000;
  while (mine().length <= before) {
    if (performance.now() > until) throw new Error("the owner was not told");
    await new Promise((r) => setTimeout(r, 5));
  }
  await Promise.all(mine().map((t) => t.done));
  return res;
}

/** Invite `guest` to `owner`'s space: they open the link, and the owner approves the request. */
export async function join(owner: Client, guest: Client, spaceId: string): Promise<void> {
  const { token } = (await (await owner.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
  await askAndTell(spaceId, () => guest.post(`/invites/${token}/accept`));
  const { id } = (await (await guest.get("/me")).json()) as { id: string };
  const ok = await owner.post(`/spaces/${spaceId}/requests/${id}/approve`);
  if (ok.status !== 200) throw new Error(`approve: ${ok.status}`);
}
