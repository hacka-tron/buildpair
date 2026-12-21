import { expect } from "vitest";
import { b64u, type Keys } from "../src/webpush";

/** An independent reading of RFC 8291 for the receiver: what a browser does with the body. */
export async function receive(
  body: Uint8Array,
  uaPrivate: Uint8Array,
  uaPublic: Uint8Array,
  auth: Uint8Array,
) {
  const salt = body.slice(0, 16);
  expect(new DataView(body.buffer, body.byteOffset).getUint32(16)).toBe(4096);
  const idLen = body[20]!;
  const asPublic = body.slice(21, 21 + idLen);
  const ct = body.slice(21 + idLen);
  const jwk = (pub: Uint8Array, d?: Uint8Array) => ({
    kty: "EC",
    crv: "P-256",
    x: b64u.encode(pub.slice(1, 33)),
    y: b64u.encode(pub.slice(33)),
    ...(d ? { d: b64u.encode(d) } : {}),
  });
  const alg = { name: "ECDH", namedCurve: "P-256" };
  const priv = await crypto.subtle.importKey("jwk", jwk(uaPublic, uaPrivate), alg, false, ["deriveBits"]);
  const sender = await crypto.subtle.importKey("jwk", jwk(asPublic), alg, false, []);
  const secret = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "ECDH", public: sender } as unknown as SubtleCryptoDeriveKeyAlgorithm,
      priv,
      256,
    ),
  );
  const e = new TextEncoder();
  const join = (...p: Uint8Array[]) => Uint8Array.from(p.flatMap((x) => [...x]));
  const derive = async (s: Uint8Array, salt: Uint8Array, info: Uint8Array, n: number) =>
    new Uint8Array(
      await crypto.subtle.deriveBits(
        { name: "HKDF", hash: "SHA-256", salt, info },
        await crypto.subtle.importKey("raw", s, "HKDF", false, ["deriveBits"]),
        n * 8,
      ),
    );
  const ikm = await derive(secret, auth, join(e.encode("WebPush: info\0"), uaPublic, asPublic), 32);
  const cek = await derive(ikm, salt, e.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await derive(ikm, salt, e.encode("Content-Encoding: nonce\0"), 12);
  const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["decrypt"]);
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce }, key, ct));
  expect(plain.at(-1)).toBe(2);
  return plain.slice(0, -1);
}

export async function subscriber() {
  const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ])) as CryptoKeyPair;
  const pub = new Uint8Array((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer);
  const jwk = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey;
  const auth = crypto.getRandomValues(new Uint8Array(16));
  return {
    pub,
    d: b64u.decode(jwk.d!)!,
    auth,
    keys: { p256dh: b64u.encode(pub), auth: b64u.encode(auth) } as Keys,
  };
}
