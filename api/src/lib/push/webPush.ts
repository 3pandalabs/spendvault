// Web Push (0015, PennyVault): RFC 8291 message encryption (aes128gcm, one
// record) + RFC 8292 VAPID (ES256 JWT), node crypto only. Pure: no env/db; the
// caller passes the VAPID keys. Never logs payloads (they can carry amounts).
import { createCipheriv, createECDH, createPrivateKey, createPublicKey, hkdfSync, randomBytes, sign } from "node:crypto";

export type Vapid = { publicKey: string; privateKey: string; subject: string };
export type PushTarget = { endpoint: string; p256dh: string; auth: string };
export type PushRequest = { endpoint: string; headers: Record<string, string>; body: Buffer };

/** Record size we declare; one record holds the whole payload. */
export const RECORD_SIZE = 4096;
/** Payload cap (plaintext bytes) so it fits one record with the delimiter and tag. */
export const MAX_PAYLOAD_BYTES = 3000;
export const PUSH_TTL_SECONDS = 24 * 3600;
export const VAPID_JWT_SECONDS = 12 * 3600;

/**
 * Push services we post to. The endpoint is browser-supplied, so this
 * allow-list keeps the server from being pointed at arbitrary hosts (SSRF).
 */
export const PUSH_HOST_SUFFIXES = ["fcm.googleapis.com", "android.googleapis.com", "push.services.mozilla.com", "push.apple.com", "notify.windows.com"];

export const b64u = (b: Buffer) => b.toString("base64url");
export const fromB64u = (s: string) => Buffer.from(s, "base64url");

const isB64u = (s: string) => /^[A-Za-z0-9_-]+={0,2}$/.test(s);

/** An https endpoint on a known push service. */
export function validEndpoint(endpoint: string): boolean {
  if (endpoint.length > 1000) return false;
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || (u.port && u.port !== "443")) return false;
  const host = u.hostname.toLowerCase();
  return PUSH_HOST_SUFFIXES.some((s) => host === s || host.endsWith(`.${s}`));
}

const jwkPublic = (point: Buffer) => ({ kty: "EC", crv: "P-256", x: b64u(point.subarray(1, 33)), y: b64u(point.subarray(33, 65)) });

/** 65-byte uncompressed P-256 point that is actually on the curve. */
export function validPublicPoint(b64: string): boolean {
  if (!isB64u(b64)) return false;
  const p = fromB64u(b64);
  if (p.length !== 65 || p[0] !== 4) return false;
  try {
    createPublicKey({ key: jwkPublic(p), format: "jwk" });
    return true;
  } catch {
    return false;
  }
}

/** The browser's p256dh (P-256 point) and auth (16 bytes) look right. */
export function validSubscriptionKeys(p256dh: string, auth: string): boolean {
  return validPublicPoint(p256dh) && isB64u(auth) && fromB64u(auth).length === 16;
}

/** VAPID keys: the private scalar must produce the public point; subject mailto:/https:. */
export function validVapid(v: Vapid): boolean {
  if (!v.publicKey || !v.privateKey || !/^(mailto:|https:)/.test(v.subject)) return false;
  if (!validPublicPoint(v.publicKey) || !isB64u(v.privateKey)) return false;
  const d = fromB64u(v.privateKey);
  if (d.length !== 32) return false;
  try {
    const ecdh = createECDH("prime256v1");
    ecdh.setPrivateKey(d);
    return ecdh.getPublicKey().equals(fromB64u(v.publicKey));
  } catch {
    return false;
  }
}

/**
 * RFC 8291 aes128gcm body: header (salt 16 | rs uint32 | idlen 1 | keyid = our
 * ephemeral public key 65) followed by one encrypted record (payload + 0x02).
 * `opts` fixes the salt / ephemeral key for tests only.
 */
export function encryptPayload(plaintext: Buffer, p256dh: string, auth: string, opts: { salt?: Buffer; asPrivate?: Buffer } = {}): Buffer {
  if (plaintext.length > MAX_PAYLOAD_BYTES) throw new Error("push payload too large");
  const uaPublic = fromB64u(p256dh);
  const authSecret = fromB64u(auth);
  const ecdh = createECDH("prime256v1");
  if (opts.asPrivate) ecdh.setPrivateKey(opts.asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "latin1"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, authSecret, keyInfo, 32));
  const salt = opts.salt ?? randomBytes(16);
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "latin1"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "latin1"), 12));
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const record = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(RECORD_SIZE, 16);
  header[20] = asPublic.length;
  return Buffer.concat([header, asPublic, record]);
}

/** RFC 8292 `Authorization: vapid t=<jwt>, k=<public key>` for the endpoint's origin. */
export function vapidAuthorization(endpoint: string, v: Vapid, nowSec: number): string {
  const aud = new URL(endpoint).origin;
  const enc = (o: object) => b64u(Buffer.from(JSON.stringify(o)));
  const unsigned = `${enc({ typ: "JWT", alg: "ES256" })}.${enc({ aud, exp: nowSec + VAPID_JWT_SECONDS, sub: v.subject })}`;
  const key = createPrivateKey({ key: { ...jwkPublic(fromB64u(v.publicKey)), d: v.privateKey }, format: "jwk" });
  const sig = sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${unsigned}.${b64u(sig)}, k=${v.publicKey}`;
}

/** The POST to send `payload` (JSON) to one subscription. */
export function buildPushRequest(target: PushTarget, payload: unknown, v: Vapid, now: Date = new Date()): PushRequest {
  const body = encryptPayload(Buffer.from(JSON.stringify(payload), "utf8"), target.p256dh, target.auth);
  return {
    endpoint: target.endpoint,
    headers: {
      TTL: String(PUSH_TTL_SECONDS),
      "Content-Encoding": "aes128gcm",
      "Content-Type": "application/octet-stream",
      Urgency: "normal",
      Authorization: vapidAuthorization(target.endpoint, v, Math.floor(now.getTime() / 1000)),
    },
    body,
  };
}

/** The push service says this subscription is gone: delete it. */
export const subscriptionGone = (status: number) => status === 404 || status === 410;
