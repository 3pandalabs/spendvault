// Web Push (0015) crypto, pure: RFC 8291 aes128gcm round trip (decrypted here
// as the browser would), RFC 8292 VAPID JWT verified with the public key, the
// endpoint allow-list, the copy and the streak-at-risk check.
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { streakAtRisk, streakPushPayload, weeklyPushPayload } from "../../src/lib/push/copy.js";
import {
  b64u,
  buildPushRequest,
  encryptPayload,
  fromB64u,
  MAX_PAYLOAD_BYTES,
  subscriptionGone,
  validEndpoint,
  validSubscriptionKeys,
  validVapid,
  vapidAuthorization,
} from "../../src/lib/push/webPush.js";
import { txn } from "../insights/helpers.js";

function browserKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { ecdh, p256dh: b64u(ecdh.getPublicKey()), auth: b64u(randomBytes(16)) };
}

function vapidKeys() {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()), subject: "mailto:3pandas@3pandalabs.com" };
}

/** What the browser does (RFC 8291 §3.4 + RFC 8188), independent of the sender code. */
function decrypt(body: Buffer, ua: ReturnType<typeof browserKeys>): string {
  const salt = body.subarray(0, 16);
  const rs = body.readUInt32BE(16);
  const idlen = body[20];
  const asPublic = body.subarray(21, 21 + idlen);
  const record = body.subarray(21 + idlen);
  expect(rs).toBe(4096);
  expect(record.length).toBeLessThanOrEqual(rs);
  const shared = ua.ecdh.computeSecret(asPublic);
  const info = Buffer.concat([Buffer.from("WebPush: info\0", "latin1"), ua.ecdh.getPublicKey(), asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, fromB64u(ua.auth), info, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "latin1"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "latin1"), 12));
  const d = createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(record.subarray(record.length - 16));
  const plain = Buffer.concat([d.update(record.subarray(0, record.length - 16)), d.final()]);
  expect(plain[plain.length - 1]).toBe(2); // last-record delimiter, no padding
  return plain.subarray(0, plain.length - 1).toString("utf8");
}

describe("web push encryption (RFC 8291 aes128gcm)", () => {
  it("round-trips through a browser-side decrypt", () => {
    const ua = browserKeys();
    const body = encryptPayload(Buffer.from('{"title":"PennyVault","body":"hi"}'), ua.p256dh, ua.auth);
    expect(decrypt(body, ua)).toBe('{"title":"PennyVault","body":"hi"}');
  });
  it("uses a fresh salt and ephemeral key every time", () => {
    const ua = browserKeys();
    const a = encryptPayload(Buffer.from("x"), ua.p256dh, ua.auth);
    const b = encryptPayload(Buffer.from("x"), ua.p256dh, ua.auth);
    expect(a.subarray(0, 16).equals(b.subarray(0, 16))).toBe(false);
    expect(a.subarray(21, 86).equals(b.subarray(21, 86))).toBe(false);
  });
  it("a wrong auth secret can't decrypt", () => {
    const ua = browserKeys();
    const body = encryptPayload(Buffer.from("secret"), ua.p256dh, ua.auth);
    expect(() => decrypt(body, { ...ua, auth: b64u(randomBytes(16)) })).toThrow();
  });
  it("refuses oversized payloads", () => {
    const ua = browserKeys();
    expect(() => encryptPayload(Buffer.alloc(MAX_PAYLOAD_BYTES + 1), ua.p256dh, ua.auth)).toThrow();
  });
});

describe("VAPID (RFC 8292)", () => {
  it("signs an ES256 JWT for the endpoint origin that verifies with the public key", () => {
    const v = vapidKeys();
    const header = vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", v, 1_800_000_000);
    const m = header.match(/^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/)!;
    expect(m).toBeTruthy();
    expect(m[4]).toBe(v.publicKey);
    expect(JSON.parse(fromB64u(m[1]).toString())).toEqual({ typ: "JWT", alg: "ES256" });
    expect(JSON.parse(fromB64u(m[2]).toString())).toEqual({ aud: "https://fcm.googleapis.com", exp: 1_800_000_000 + 12 * 3600, sub: "mailto:3pandas@3pandalabs.com" });
    const pub = fromB64u(v.publicKey);
    const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33)) }, format: "jwk" });
    expect(verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key, dsaEncoding: "ieee-p1363" }, fromB64u(m[3]))).toBe(true);
  });
  it("validates key pairs", () => {
    const v = vapidKeys();
    expect(validVapid(v)).toBe(true);
    expect(validVapid({ ...v, privateKey: vapidKeys().privateKey })).toBe(false);
    expect(validVapid({ ...v, subject: "3pandas@3pandalabs.com" })).toBe(false);
    expect(validVapid({ ...v, publicKey: "" })).toBe(false);
  });
  it("builds the request headers", () => {
    const ua = browserKeys();
    const req = buildPushRequest({ endpoint: "https://updates.push.services.mozilla.com/wpush/v2/x", ...ua }, { a: 1 }, vapidKeys());
    expect(req.headers["Content-Encoding"]).toBe("aes128gcm");
    expect(req.headers.TTL).toBe("86400");
    expect(req.headers.Authorization).toMatch(/^vapid t=/);
    expect(decrypt(req.body, ua)).toBe('{"a":1}');
  });
});

describe("subscription checks", () => {
  it("only known push services over https (no SSRF)", () => {
    expect(validEndpoint("https://fcm.googleapis.com/fcm/send/abc")).toBe(true);
    expect(validEndpoint("https://web.push.apple.com/QX")).toBe(true);
    expect(validEndpoint("https://wns2-by3p.notify.windows.com/w/?token=x")).toBe(true);
    expect(validEndpoint("http://fcm.googleapis.com/fcm/send/abc")).toBe(false);
    expect(validEndpoint("https://169.254.169.254/latest")).toBe(false);
    expect(validEndpoint("https://evilfcm.googleapis.com.attacker.io/x")).toBe(false);
    expect(validEndpoint("https://localhost:8080/x")).toBe(false);
    expect(validEndpoint("https://user:pw@fcm.googleapis.com/x")).toBe(false);
  });
  it("p256dh must be a P-256 point, auth 16 bytes", () => {
    const ua = browserKeys();
    expect(validSubscriptionKeys(ua.p256dh, ua.auth)).toBe(true);
    expect(validSubscriptionKeys(b64u(Buffer.alloc(65, 4)), ua.auth)).toBe(false);
    expect(validSubscriptionKeys(ua.p256dh, b64u(randomBytes(8)))).toBe(false);
  });
  it("404 and 410 mean gone", () => {
    expect(subscriptionGone(404)).toBe(true);
    expect(subscriptionGone(410)).toBe(true);
    expect(subscriptionGone(429)).toBe(false);
    expect(subscriptionGone(500)).toBe(false);
  });
});

describe("push copy + streak at risk", () => {
  it("is short, plain, links to the app and never says invest", () => {
    const w = weeklyPushPayload(12.5, "USD");
    expect(w.body).toBe("Your saving rules add up to $12.50 this week. Move it to your goal account when you're ready.");
    expect(w.url).toBe("https://pennyvault.3pandalabs.com/app");
    const s = streakPushPayload(4);
    expect(s.body).toBe("Your 4-day no-spend streak is still going. Keep tonight spend-free to keep it.");
    expect(s.url).toBe("https://pennyvault.3pandalabs.com/app");
    for (const p of [w, s]) expect(`${p.title} ${p.body}`.toLowerCase()).not.toContain("invest");
  });
  it("needs a 3+ day streak and no discretionary spend dated today", () => {
    const today = "2026-12-03";
    const bills = [txn({ postedOn: today, amount: 50, category: "utilities", currency: "USD" })];
    const coffee = [txn({ postedOn: today, amount: 5, category: "dining", currency: "USD" })];
    expect(streakAtRisk(3, [], "USD", today)).toBe(true);
    expect(streakAtRisk(2, [], "USD", today)).toBe(false);
    expect(streakAtRisk(5, bills, "USD", today)).toBe(true); // essentials don't break it
    expect(streakAtRisk(5, coffee, "USD", today)).toBe(false); // already broken today
  });
});
