import { SELF } from "cloudflare:test";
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

/** Invite `guest` to `owner`'s space: they open the link, and the owner approves the request. */
export async function join(owner: Client, guest: Client, spaceId: string): Promise<void> {
  const { token } = (await (await owner.post(`/spaces/${spaceId}/invites`)).json()) as { token: string };
  const asked = await guest.post(`/invites/${token}/accept`);
  if (asked.status !== 200) throw new Error(`ask: ${asked.status}`);
  const { id } = (await (await guest.get("/me")).json()) as { id: string };
  const ok = await owner.post(`/spaces/${spaceId}/requests/${id}/approve`);
  if (ok.status !== 200) throw new Error(`approve: ${ok.status}`);
}
