// PennyVault web push (0015) on PGlite: the /push routes (off without VAPID →
// 404), caller-only deletes, opt-in via PATCH /me, the weekly-total push with
// its own claim, the once-a-day "streak at risk" push, and 410 → subscription
// deleted. The network call (lib/push/transport.ts) is mocked.
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { PushRequest } from "../../src/lib/push/webPush.js";

const keys = await vi.hoisted(async () => {
  const { createECDH } = await import("node:crypto");
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  const k = { publicKey: ecdh.getPublicKey().toString("base64url"), privateKey: ecdh.getPrivateKey().toString("base64url") };
  process.env.DATABASE_URL = "postgres://pglite/test";
  process.env.JWT_SECRET = "test-secret-test-secret-test-secret";
  process.env.DATA_KEY = "0".repeat(64);
  process.env.WEB_ORIGIN = "https://spendvault.test";
  process.env.BILLING = "off";
  process.env.MAILER_URL = "";
  process.env.ANTHROPIC_API_KEY = "";
  process.env.VAPID_PUBLIC_KEY = k.publicKey;
  process.env.VAPID_PRIVATE_KEY = k.privateKey;
  process.env.VAPID_SUBJECT = "mailto:3pandas@3pandalabs.com";
  return k;
});

const pushed: PushRequest[] = [];
vi.mock("../../src/lib/push/transport.js", () => ({
  postPush: vi.fn(async (req: PushRequest) => {
    pushed.push(req);
    return req.endpoint.includes("gone") ? 410 : 201;
  }),
}));

vi.mock("../../src/db/index.js", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("../../src/db/schema.js");
  const client = new PGlite();
  const db = drizzle(client, { schema });
  return { db, pool: { end: async () => client.close() }, schema };
});

import { createECDH, randomBytes } from "node:crypto";
import Fastify, { type FastifyError } from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { db } from "../../src/db/index.js";
import { accounts, pushSubscriptions, savingRules, savingsGoals, transactions, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { env } from "../../src/env.js";
import { DomainError } from "../../src/lib/errors.js";
import { resetTestPushBudget, sendPennyPushes } from "../../src/lib/push/db.js";
import { meRoutes } from "../../src/routes/me.js";
import { pushRoutes } from "../../src/routes/push.js";

async function buildApp() {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(authPlugin);
  app.setErrorHandler((err: FastifyError, _req, reply) => {
    if (err instanceof DomainError) return reply.code(err.status).send({ error: err.message, code: err.code });
    if (err.validation) return reply.code(400).send({ error: err.message || "invalid_request", code: "VALIDATION" });
    return reply.code(err.statusCode ?? 500).send({ error: String(err.message) });
  });
  await app.register(meRoutes);
  await app.register(pushRoutes);
  await app.ready();
  return app;
}

// Sunday 2026-12-06 in New York (EST = UTC−5). Week = Nov 30 .. Dec 6.
const SUNDAY_6PM = new Date("2026-12-06T23:00:00Z");
const SUNDAY_4PM = new Date("2026-12-06T21:00:00Z");
const MONDAY_7PM = new Date("2026-12-08T00:00:00Z");

const browser = () => {
  const e = createECDH("prime256v1");
  e.generateKeys();
  return { p256dh: e.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
};

let app: Awaited<ReturnType<typeof buildApp>>;
let n = 0;
async function makeUser(email: string, weeklyAmount: number | null) {
  n += 1;
  const [u] = await db.insert(users).values({ email, passwordHash: "x", displayName: "Pat", inboundToken: `pu${n}${Date.now()}`, baseCurrency: "USD", timezone: "America/New_York" }).returning();
  if (weeklyAmount !== null) {
    const [g] = await db.insert(savingsGoals).values({ userId: u.id, name: "Rainy day", targetAmount: "500", currency: "USD" }).returning();
    await db.insert(savingRules).values({ userId: u.id, goalId: g.id, kind: "schedule", cadence: "week", amount: weeklyAmount.toFixed(2), startsOn: "2026-11-30" });
  }
  return { id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}
const subscribe = (who: { auth: Record<string, string> }, endpoint: string, k = browser()) =>
  app.inject({ method: "POST", url: "/push/subscriptions", headers: who.auth, payload: { endpoint, keys: k } });

let pat: Awaited<ReturnType<typeof makeUser>>;
let sam: Awaited<ReturnType<typeof makeUser>>;
let gus: Awaited<ReturnType<typeof makeUser>>;
let off: Awaited<ReturnType<typeof makeUser>>;

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  pat = await makeUser("pat-push@example.com", 12.5);
  sam = await makeUser("sam-push@example.com", null); // streak only
  gus = await makeUser("gus-push@example.com", 3); // subscription that is gone
  off = await makeUser("off-push@example.com", 9); // never opted in
  // Sam: one coffee on Nov 25, then only essentials up to Dec 5 → a 10-day no-spend streak on Dec 6.
  const [acct] = await db.insert(accounts).values({ userId: sam.id, institution: "chase", kind: "credit_card", last4: "2222", currency: "USD" }).returning();
  const rows = [
    { d: "2026-11-25", merchant: "Blue Bottle", category: "dining", amount: "6.50" },
    { d: "2026-11-28", merchant: "Kroger", category: "groceries", amount: "80.00" },
    { d: "2026-12-05", merchant: "Con Ed", category: "utilities", amount: "90.00" },
  ];
  for (const [i, r] of rows.entries()) {
    await db.insert(transactions).values({ userId: sam.id, accountId: acct.id, postedOn: r.d, descriptionRaw: r.merchant.toUpperCase(), merchant: r.merchant, amount: r.amount, currency: "USD", direction: "debit", category: r.category, fingerprint: `push-${i}`, sourceKind: "manual" });
  }
});

describe("web push routes", () => {
  it("serves the public key and reports push on /me", async () => {
    const res = await app.inject({ method: "GET", url: "/push/vapid-public-key" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ publicKey: keys.publicKey });
    expect((await app.inject({ method: "GET", url: "/me", headers: pat.auth })).json().features.push).toBe(true);
  });

  it("validates subscriptions (known push services only, real keys)", async () => {
    expect((await subscribe(pat, "https://evil.example.com/push")).statusCode).toBe(400);
    expect((await subscribe(pat, "https://fcm.googleapis.com/fcm/send/pat", { p256dh: "AAAA", auth: "BBBB" })).statusCode).toBe(400);
    expect((await app.inject({ method: "POST", url: "/push/subscriptions", payload: { endpoint: "https://fcm.googleapis.com/x", keys: browser() } })).statusCode).toBe(401);
  });

  it("subscribes; deleting someone else's endpoint is a 404", async () => {
    expect((await subscribe(pat, "https://fcm.googleapis.com/fcm/send/pat")).statusCode).toBe(201);
    expect((await subscribe(sam, "https://updates.push.services.mozilla.com/wpush/v2/sam")).statusCode).toBe(201);
    expect((await subscribe(gus, "https://fcm.googleapis.com/fcm/send/gone-gus")).statusCode).toBe(201);
    expect((await subscribe(off, "https://fcm.googleapis.com/fcm/send/off")).statusCode).toBe(201);
    const other = await app.inject({ method: "DELETE", url: "/push/subscriptions", headers: sam.auth, payload: { endpoint: "https://fcm.googleapis.com/fcm/send/pat" } });
    expect(other.statusCode).toBe(404);
    expect(await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, pat.id))).toHaveLength(1);
    // Own temporary endpoint: subscribe then delete.
    expect((await subscribe(sam, "https://fcm.googleapis.com/fcm/send/tmp")).statusCode).toBe(201);
    expect((await app.inject({ method: "DELETE", url: "/push/subscriptions", headers: sam.auth, payload: { endpoint: "https://fcm.googleapis.com/fcm/send/tmp" } })).statusCode).toBe(204);
  });

  it("is off by default and opt-in through PATCH /me", async () => {
    expect((await app.inject({ method: "GET", url: "/me", headers: pat.auth })).json().pennyvaultPush).toBe(false);
    expect(await sendPennyPushes(SUNDAY_6PM)).toBe(0);
    expect(pushed).toHaveLength(0);
    for (const who of [pat, sam, gus]) {
      const res = await app.inject({ method: "PATCH", url: "/me", headers: who.auth, payload: { pennyvaultPush: true } });
      expect(res.json().pennyvaultPush).toBe(true);
    }
  });
});

describe("web push sends", () => {
  it("nothing before Sunday 5pm / 6pm", async () => {
    expect(await sendPennyPushes(SUNDAY_4PM)).toBe(0);
    expect(pushed).toHaveLength(0);
  });

  it("Sunday 6pm: weekly total (own claim) + streak at risk; 410 deletes the subscription", async () => {
    await sendPennyPushes(SUNDAY_6PM);
    const ends = pushed.map((p) => p.endpoint).sort();
    expect(ends).toEqual(["https://fcm.googleapis.com/fcm/send/gone-gus", "https://fcm.googleapis.com/fcm/send/pat", "https://updates.push.services.mozilla.com/wpush/v2/sam"]);
    for (const p of pushed) {
      expect(p.headers["Content-Encoding"]).toBe("aes128gcm");
      expect(p.headers.Authorization).toContain(`k=${keys.publicKey}`);
      // Encrypted: the amount never appears in the clear.
      expect(p.body.toString("latin1")).not.toContain("12.50");
    }
    expect(await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, gus.id))).toHaveLength(0);
    const [p] = await db.select({ w: users.lastPushWeekly, s: users.lastPushStreak, nudge: users.lastPennyvaultNudge }).from(users).where(eq(users.id, pat.id));
    expect(p.w).toBe("2026-11-30");
    expect(p.nudge).toBeNull(); // its own claim, not the email's
    const [s] = await db.select({ s: users.lastPushStreak }).from(users).where(eq(users.id, sam.id));
    expect(s.s).toBe("2026-12-06");
    const [o] = await db.select({ w: users.lastPushWeekly }).from(users).where(eq(users.id, off.id));
    expect(o.w).toBeNull();
  });

  it("a second sweep the same evening sends nothing (claimed)", async () => {
    const before = pushed.length;
    expect(await sendPennyPushes(SUNDAY_6PM)).toBe(0);
    expect(pushed.length).toBe(before);
  });

  it("streak push again the next evening (once per day)", async () => {
    const before = pushed.length;
    await sendPennyPushes(MONDAY_7PM);
    expect(pushed.slice(before).map((p) => p.endpoint)).toEqual(["https://updates.push.services.mozilla.com/wpush/v2/sam"]);
  });

  it("POST /push/test: caller's subscriptions only, 410 deleted, 400 with none, 3 per hour", async () => {
    resetTestPushBudget();
    const tess = await makeUser("tess-push@example.com", null);
    const test = (who: { auth: Record<string, string> }) => app.inject({ method: "POST", url: "/push/test", headers: who.auth });
    expect((await app.inject({ method: "POST", url: "/push/test" })).statusCode).toBe(401);
    const none = await test(tess);
    expect(none.statusCode).toBe(400);
    expect(none.json().error).toBe("no_subscriptions");
    expect((await subscribe(tess, "https://fcm.googleapis.com/fcm/send/tess-a")).statusCode).toBe(201);
    expect((await subscribe(tess, "https://fcm.googleapis.com/fcm/send/gone-tess")).statusCode).toBe(201);
    const before = pushed.length;
    const res = await test(tess);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ sent: 1 });
    // Only tess's endpoints; the 410 one is deleted.
    expect(pushed.slice(before).map((p) => p.endpoint).sort()).toEqual(["https://fcm.googleapis.com/fcm/send/gone-tess", "https://fcm.googleapis.com/fcm/send/tess-a"]);
    expect((await db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, tess.id))).map((r) => r.endpoint)).toEqual(["https://fcm.googleapis.com/fcm/send/tess-a"]);
    expect(pushed[pushed.length - 1].headers["Content-Encoding"]).toBe("aes128gcm");
    expect((await test(tess)).json()).toEqual({ sent: 1 });
    expect((await test(tess)).statusCode).toBe(200);
    const over = await test(tess);
    expect(over.statusCode).toBe(429);
    expect(over.json().error).toBe("push_test_limit");
    expect((await test(pat)).statusCode).toBe(200); // per user
  });

  it("no VAPID keys → routes 404 and nothing is sent", async () => {
    const saved = env.VAPID_PUBLIC_KEY;
    env.VAPID_PUBLIC_KEY = "";
    try {
      expect((await app.inject({ method: "GET", url: "/push/vapid-public-key" })).statusCode).toBe(404);
      expect((await subscribe(pat, "https://fcm.googleapis.com/fcm/send/pat2")).statusCode).toBe(404);
      expect((await app.inject({ method: "DELETE", url: "/push/subscriptions", headers: pat.auth, payload: { endpoint: "https://fcm.googleapis.com/fcm/send/pat" } })).statusCode).toBe(404);
      expect((await app.inject({ method: "POST", url: "/push/test", headers: pat.auth })).statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: "/me", headers: pat.auth })).json().features.push).toBe(false);
      expect(await sendPennyPushes(new Date("2026-12-13T23:00:00Z"))).toBe(0);
    } finally {
      env.VAPID_PUBLIC_KEY = saved;
    }
  });
});
