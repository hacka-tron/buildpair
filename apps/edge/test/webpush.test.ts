import { afterEach, describe, expect, it, vi } from "vitest";
import {
  b64u,
  encryptPush,
  loadVapid,
  MAX_PLAINTEXT,
  pushAddress,
  readKeys,
  sendPush,
  vapidHeader,
} from "../src/webpush";
import { receive, subscriber } from "./push-helpers";

const dec = (s: string) => b64u.decode(s.replace(/\s+/g, ""))!;
const text = (b: Uint8Array) => new TextDecoder().decode(b);

// RFC 8291 appendix A (the keys, secret and salt of the example in section 5).
const RFC = {
  plaintext: "When I grow up, I want to be a watermelon",
  auth: "BTBZMqHH6r4Tts7J_aSIgg", // gitleaks:allow (the public example of RFC 8291)
  uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  uaPrivate: "q1dXpw3UpT5VOmu_cf_v6ih07Aems3njxI-JWgLcM94",
  asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
  asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  // The body of section 5. (Appendix A prints a different ciphertext after the same header. That one is a known
  // mistake in the RFC: the values of the appendix, run through its own steps, give section 5's body.)
  body: "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

describe("RFC 8291 encryption", () => {
  it("produces the body of the RFC's worked example", async () => {
    const body = await encryptPush(
      new TextEncoder().encode(RFC.plaintext),
      { p256dh: RFC.uaPublic, auth: RFC.auth },
      {
        salt: dec(RFC.salt),
        senderPrivate: dec(RFC.asPrivate),
        senderPublic: dec(RFC.asPublic),
      },
    );
    expect(b64u.encode(body!)).toBe(RFC.body);
    expect(body!.length).toBe(86 + RFC.plaintext.length + 1 + 16);
  });

  it("is read back by a receiver that follows the RFC on its own", async () => {
    const body = dec(RFC.body);
    expect(text(await receive(body, dec(RFC.uaPrivate), dec(RFC.uaPublic), dec(RFC.auth)))).toBe(
      RFC.plaintext,
    );
  });

  it("makes a new key and salt every time, and the receiver can read each", async () => {
    const sub = await subscriber();
    const a = (await encryptPush(new TextEncoder().encode("one"), sub.keys))!;
    const b = (await encryptPush(new TextEncoder().encode("one"), sub.keys))!;
    expect(b64u.encode(a)).not.toBe(b64u.encode(b));
    expect(text(await receive(a, sub.d, sub.pub, sub.auth))).toBe("one");
    expect(text(await receive(b, sub.d, sub.pub, sub.auth))).toBe("one");
  });

  it("handles any text, and refuses what won't fit in a record", async () => {
    const sub = await subscriber();
    const words = "Päivä 🎉 日本語";
    const body = (await encryptPush(new TextEncoder().encode(words), sub.keys))!;
    expect(text(await receive(body, sub.d, sub.pub, sub.auth))).toBe(words);
    await expect(encryptPush(new Uint8Array(MAX_PLAINTEXT + 1), sub.keys)).rejects.toThrow();
    expect(await encryptPush(new Uint8Array(MAX_PLAINTEXT), sub.keys)).not.toBeNull();
  });

  it("refuses keys that are the wrong size or not on the curve", async () => {
    const sub = await subscriber();
    const msg = new TextEncoder().encode("x");
    expect(await encryptPush(msg, { ...sub.keys, auth: "AAAA" })).toBeNull();
    expect(await encryptPush(msg, { ...sub.keys, p256dh: "AAAA" })).toBeNull();
    expect(await encryptPush(msg, { ...sub.keys, p256dh: "not base64!" })).toBeNull();
    const off = new Uint8Array(65).fill(7);
    off[0] = 4;
    expect(await encryptPush(msg, { ...sub.keys, p256dh: b64u.encode(off) })).toBeNull();
    expect(readKeys({ p256dh: b64u.encode(new Uint8Array(65)), auth: sub.keys.auth })).toBeNull();
  });
});

async function makeSecret() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
  ])) as CryptoKeyPair;
  return JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
}

describe("RFC 8292 token", () => {
  it("is signed by the key, names the service and expires within a day", async () => {
    const secret = await makeSecret();
    const vapid = (await loadVapid(secret))!;
    const now = Date.parse("2027-01-04T15:00:00Z");
    const header = await vapidHeader(vapid, "https://fcm.googleapis.com", now);
    const [, t, k] = /^vapid t=([\w.-]+), k=([\w-]+)$/.exec(header)!;
    expect(k).toBe(vapid.publicKey);
    expect(b64u.decode(k!)!.length).toBe(65);
    const [h, c, s] = t!.split(".") as [string, string, string];
    expect(JSON.parse(text(b64u.decode(h)!))).toEqual({ typ: "JWT", alg: "ES256" });
    const claims = JSON.parse(text(b64u.decode(c)!)) as { aud: string; exp: number; sub: string };
    expect(claims.aud).toBe("https://fcm.googleapis.com");
    expect(claims.exp).toBeGreaterThan(now / 1000);
    expect(claims.exp).toBeLessThanOrEqual(now / 1000 + 86_400);
    expect(claims.sub).toMatch(/^(https:\/\/|mailto:)/);
    // The signature checks against the public key the app is given, and against nothing else.
    const verifyKey = (pub: Uint8Array) =>
      crypto.subtle.importKey(
        "jwk",
        { kty: "EC", crv: "P-256", x: b64u.encode(pub.slice(1, 33)), y: b64u.encode(pub.slice(33)) },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["verify"],
      );
    const sig = b64u.decode(s)!;
    expect(sig.length).toBe(64);
    const data = new TextEncoder().encode(`${h}.${c}`);
    const ok = (key: CryptoKey, d = data) =>
      crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, d);
    expect(await ok(await verifyKey(b64u.decode(k!)!))).toBe(true);
    expect(await ok(await verifyKey(b64u.decode(k!)!), new TextEncoder().encode(`${h}.${c}x`))).toBe(false);
    const other = (await loadVapid(await makeSecret()))!;
    expect(await ok(await verifyKey(b64u.decode(other.publicKey)!))).toBe(false);
  });

  it("is off without a usable secret", async () => {
    expect(await loadVapid(undefined)).toBeNull();
    expect(await loadVapid("")).toBeNull();
    expect(await loadVapid("not json")).toBeNull();
    expect(await loadVapid('{"kty":"EC","crv":"P-256","x":"AA","y":"AA","d":"AA"}')).toBeNull();
    expect(await loadVapid('{"kty":"RSA"}')).toBeNull();
  });
});

describe("where a subscription may point", () => {
  const good = [
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/gAAAA",
    "https://web.push.apple.com/QWxs",
    "https://wns2-par02p.notify.windows.com/w/?token=abc",
    "https://FCM.GOOGLEAPIS.COM/fcm/send/abc",
    "https://fcm.googleapis.com:443/fcm/send/abc",
  ];
  const bad = [
    "http://fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com.evil.com/fcm/send/abc",
    "https://evilfcm.googleapis.com/x",
    "https://fcm.googleapis.com.@evil.com/x",
    "https://fcm.googleapis.com@evil.com/x",
    "https://user:pw@fcm.googleapis.com/fcm/send/abc",
    "https://user@fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com:8443/fcm/send/abc",
    "https://fcm.googleapis.com:444/x",
    "https://evil.com/?https://fcm.googleapis.com/",
    "https://evil.com/fcm.googleapis.com",
    "https://127.0.0.1/x",
    "https://[::1]/x",
    "https://169.254.169.254/latest",
    "https://2130706433/x",
    "https://localhost/x",
    "https://notify.windows.com/x",
    "https://evilnotify.windows.com/x",
    "https://x.notify.windows.com.evil.com/x",
    "https://fcm.googleapis.com./x",
    "https://fcm.googleapis.com/x#frag",
    "ftp://fcm.googleapis.com/x",
    "javascript:alert(1)",
    "//fcm.googleapis.com/x",
    "",
    "fcm.googleapis.com/x",
    `https://fcm.googleapis.com/${"a".repeat(700)}`,
  ];
  it.each(good)("allows %s", (u) => expect(pushAddress(u)).not.toBeNull());
  it.each(bad)("refuses %s", (u) => expect(pushAddress(u)).toBeNull());
  it("refuses what isn't text", () => {
    expect(pushAddress(null)).toBeNull();
    expect(pushAddress(42)).toBeNull();
    expect(pushAddress({ href: "https://fcm.googleapis.com/x" })).toBeNull();
  });
});

describe("sending", () => {
  afterEach(() => vi.restoreAllMocks());
  const body = new Uint8Array([1, 2, 3]);
  const opts = { ttl: 60, urgency: "high" } as const;
  async function vapid() {
    return (await loadVapid(await makeSecret()))!;
  }

  it("posts the body once with the token, to the address and nowhere else, without following redirects", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
      calls.push({ url: String(url), init: init as RequestInit });
      return new Response(null, { status: 201 });
    });
    const v = await vapid();
    expect(await sendPush(v, "https://fcm.googleapis.com/fcm/send/abc", body, opts)).toEqual({
      kind: "sent",
      status: 201,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://fcm.googleapis.com/fcm/send/abc");
    expect(calls[0]!.init.redirect).toBe("manual");
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h["content-encoding"]).toBe("aes128gcm");
    expect(h.ttl).toBe("60");
    expect(h.authorization).toMatch(/^vapid t=.+, k=.+$/);
  });

  it("does not even try an address that isn't a push service", async () => {
    const spy = vi.spyOn(globalThis, "fetch");
    const v = await vapid();
    for (const u of [
      "http://fcm.googleapis.com/x",
      "https://fcm.googleapis.com.evil.com/x",
      "https://127.0.0.1/x",
    ])
      expect(await sendPush(v, u, body, opts)).toEqual({ kind: "never", status: 0 });
    expect(spy).not.toHaveBeenCalled();
  });

  it.each([
    [404, "gone"],
    [410, "gone"],
    [429, "later"],
    [500, "later"],
    [503, "later"],
    [400, "never"],
    [401, "never"],
    [403, "never"],
    [413, "never"],
    // A redirect is an answer, not an instruction.
    [301, "never"],
    [307, "never"],
  ])("reads %i as %s", async (status, kind) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status, headers: { location: "https://evil.com/" } }),
    );
    expect(await sendPush(await vapid(), "https://updates.push.services.mozilla.com/x", body, opts)).toEqual({
      kind,
      status,
    });
  });

  it("reads a network failure as worth another try", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("down"));
    expect(await sendPush(await vapid(), "https://fcm.googleapis.com/x", body, opts)).toEqual({
      kind: "later",
      status: 0,
    });
  });
});
