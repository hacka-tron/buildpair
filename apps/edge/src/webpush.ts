/**
 * Web Push with WebCrypto and nothing else: the message encryption of RFC 8291 (aes128gcm, RFC 8188), the signed
 * token of RFC 8292 (VAPID), the check of where a subscription points, and the one request that sends.
 *
 * Nothing here logs. Titles, keys and addresses never leave a function except in the request itself.
 */

const encoder = new TextEncoder();

export const b64u = {
  encode(bytes: Uint8Array): string {
    let s = "";
    for (const b of bytes) s += String.fromCharCode(b);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  },
  /** Null for anything that isn't base64url. */
  decode(text: string): Uint8Array | null {
    if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return null;
    const s = text.replace(/-/g, "+").replace(/_/g, "/");
    const bin = atob(s + "=".repeat((4 - (s.length % 4)) % 4));
    return Uint8Array.from(bin, (c) => c.charCodeAt(0));
  },
};

const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

// ---- Where a subscription may point ----

/**
 * The push services of the browsers that have one: Google (Chrome and others), Mozilla, Apple and Microsoft. The
 * address comes from a device, so it is only ever used when it points at one of these. A name is matched whole
 * (or as a name under `.suffix`), never by looking for a piece of it, so "fcm.googleapis.com.evil.com" is out.
 */
const EXACT_HOSTS = new Set([
  "fcm.googleapis.com",
  "updates.push.services.mozilla.com",
  "web.push.apple.com",
]);
const HOST_SUFFIXES = [".notify.windows.com"];

/** Longest address kept. Real ones are a few hundred characters. */
export const MAX_ENDPOINT = 600;

/**
 * The address as a URL if it may be sent to: https, a known service, the ordinary port, no user name or
 * password. Anything else is null.
 */
export function pushAddress(endpoint: unknown): URL | null {
  if (typeof endpoint !== "string" || endpoint.length > MAX_ENDPOINT) return null;
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port || url.hash) return null;
  // The host as the URL reads it (lower case, no trailing dot kept). IP addresses never match a name below.
  const host = url.hostname;
  if (!EXACT_HOSTS.has(host) && !HOST_SUFFIXES.some((s) => host.endsWith(s) && host.length > s.length))
    return null;
  return url;
}

// ---- Keys ----

export type Keys = { p256dh: string; auth: string };

/** A receiver's public key is 65 bytes (uncompressed P-256 point), its secret 16. Null when either is wrong. */
export function readKeys(keys: Keys): { p256dh: Uint8Array; auth: Uint8Array } | null {
  const p256dh = b64u.decode(keys.p256dh);
  const auth = b64u.decode(keys.auth);
  if (!p256dh || p256dh.length !== 65 || p256dh[0] !== 4 || !auth || auth.length !== 16) return null;
  return { p256dh, auth };
}

const ecKey = (pub: Uint8Array, d?: Uint8Array) => ({
  kty: "EC",
  crv: "P-256",
  x: b64u.encode(pub.slice(1, 33)),
  y: b64u.encode(pub.slice(33, 65)),
  ...(d ? { d: b64u.encode(d) } : {}),
});

// ---- RFC 8291 ----

/** The record size used. One record holds the whole message. */
const RECORD = 4096;
/** What fits in one record, less the 16-byte tag and the padding delimiter. */
export const MAX_PLAINTEXT = RECORD - 16 - 1;

async function hkdf(secret: Uint8Array, salt: Uint8Array, info: Uint8Array, bytes: number) {
  const key = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  return new Uint8Array(
    await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8),
  );
}

/** What a test may fix, to compare with the example in the RFC. Real sends make their own. */
export type Fixed = { salt: Uint8Array; senderPrivate: Uint8Array; senderPublic: Uint8Array };

/**
 * Encrypt `plaintext` for one subscription: the whole request body (RFC 8188 header, then the one record).
 * Returns null when the subscription's keys are not valid, and throws when the message is too long.
 */
export async function encryptPush(
  plaintext: Uint8Array,
  keys: Keys,
  fixed?: Fixed,
): Promise<Uint8Array | null> {
  const receiver = readKeys(keys);
  if (!receiver) return null;
  if (plaintext.length > MAX_PLAINTEXT) throw new Error("push message too long");
  let uaKey: CryptoKey;
  try {
    // Importing also checks that the point is on the curve (RFC 8291 section 7).
    uaKey = await crypto.subtle.importKey(
      "jwk",
      ecKey(receiver.p256dh),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
  } catch {
    return null;
  }
  let senderPrivate: CryptoKey;
  let senderPublic: Uint8Array;
  if (fixed) {
    senderPublic = fixed.senderPublic;
    senderPrivate = await crypto.subtle.importKey(
      "jwk",
      ecKey(fixed.senderPublic, fixed.senderPrivate),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      ["deriveBits"],
    );
  } else {
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
      "deriveBits",
    ])) as CryptoKeyPair;
    senderPrivate = pair.privateKey;
    senderPublic = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  }
  const salt = fixed?.salt ?? crypto.getRandomValues(new Uint8Array(16));
  // The workers types call this property `$public`, the runtime (and the standard) `public`.
  const ecdh = { name: "ECDH", public: uaKey } as unknown as SubtleCryptoDeriveKeyAlgorithm;
  const shared = new Uint8Array(await crypto.subtle.deriveBits(ecdh, senderPrivate, 256));
  const keyInfo = concat(encoder.encode("WebPush: info\0"), receiver.p256dh, senderPublic);
  const ikm = await hkdf(shared, receiver.auth, keyInfo, 32);
  const cek = await hkdf(ikm, salt, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdf(ikm, salt, encoder.encode("Content-Encoding: nonce\0"), 12);
  const aes = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt"]);
  // 0x02 marks the last (here the only) record.
  const record = concat(plaintext, new Uint8Array([2]));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aes, record));
  const header = new Uint8Array(21);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, RECORD);
  header[20] = senderPublic.length;
  return concat(header, senderPublic, sealed);
}

// ---- RFC 8292 ----

export type Vapid = { signer: CryptoKey; publicKey: string };

let cached: { secret: string; vapid: Vapid | null } | null = null;

/**
 * The signing key from the `VAPID_PRIVATE_KEY` secret (a P-256 key as JWK in JSON), and the public key that goes with
 * it, which the app needs. Null when the secret is missing or isn't such a key: the feature is then off.
 */
export async function loadVapid(secret: string | undefined): Promise<Vapid | null> {
  if (!secret?.trim()) return null;
  if (cached?.secret === secret) return cached.vapid;
  let vapid: Vapid | null = null;
  try {
    const jwk = JSON.parse(secret) as Record<string, unknown>;
    const { x, y, d } = jwk;
    if (
      jwk.kty === "EC" &&
      jwk.crv === "P-256" &&
      typeof x === "string" &&
      typeof y === "string" &&
      typeof d === "string"
    ) {
      const signer = await crypto.subtle.importKey(
        "jwk",
        { kty: "EC", crv: "P-256", x, y, d },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
      const px = b64u.decode(x);
      const py = b64u.decode(y);
      if (px?.length === 32 && py?.length === 32)
        vapid = { signer, publicKey: b64u.encode(concat(new Uint8Array([4]), px, py)) };
    }
  } catch {
    vapid = null;
  }
  cached = { secret, vapid };
  return vapid;
}

/** Who is asking, as the push service sees it. A web address, as the RFC asks for a contact. */
const SUBJECT = "https://buildpair.app";
/** The token is good for this long (the RFC allows at most 24 hours). */
const TOKEN_MS = 12 * 3_600_000;

const json = (v: unknown) => b64u.encode(encoder.encode(JSON.stringify(v)));

/** The `Authorization` value for a push to `audience` (the address's origin): a signed token and the public key. */
export async function vapidHeader(vapid: Vapid, audience: string, now = Date.now()): Promise<string> {
  const head = json({ typ: "JWT", alg: "ES256" });
  const claims = json({ aud: audience, exp: Math.floor((now + TOKEN_MS) / 1000), sub: SUBJECT });
  const signed = `${head}.${claims}`;
  // WebCrypto gives r and s side by side, which is what a JWT wants.
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, vapid.signer, encoder.encode(signed)),
  );
  return `vapid t=${signed}.${b64u.encode(sig)}, k=${vapid.publicKey}`;
}

// ---- Sending ----

/** What came of a send: it went, the subscription is gone, it may work later, or it never will. */
export type Outcome = { kind: "sent" | "gone" | "later" | "never"; status: number };

/** How long one request may take. */
const SEND_MS = 10_000;

/**
 * Send one encrypted body. The address is checked here again, and a redirect is never followed, so a push
 * service can't point this at anywhere else.
 */
export async function sendPush(
  vapid: Vapid,
  endpoint: string,
  body: Uint8Array,
  options: { ttl: number; urgency: "normal" | "high" },
): Promise<Outcome> {
  const url = pushAddress(endpoint);
  if (!url) return { kind: "never", status: 0 };
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(SEND_MS),
      headers: {
        authorization: await vapidHeader(vapid, url.origin),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(options.ttl),
        urgency: options.urgency,
      },
      body,
    });
  } catch {
    return { kind: "later", status: 0 };
  }
  // Not read, and not kept open.
  void res.body?.cancel().catch(() => undefined);
  const { status } = res;
  if (status >= 200 && status < 300) return { kind: "sent", status };
  if (status === 404 || status === 410) return { kind: "gone", status };
  if (status === 408 || status === 429 || status >= 500) return { kind: "later", status };
  return { kind: "never", status };
}
