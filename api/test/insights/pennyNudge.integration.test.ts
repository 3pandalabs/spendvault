// PennyVault weekly nudge (0013) on PGlite: opt-in via PATCH /me, the weekly
// claim (one email per user per week, even when the sweep runs twice), no email
// when the week's total is 0, and the no-auth turn-off link.
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Mail } from "../../src/lib/mailer.js";

vi.hoisted(() => {
  process.env.DATABASE_URL = "postgres://pglite/test";
  process.env.JWT_SECRET = "test-secret-test-secret-test-secret";
  process.env.DATA_KEY = "0".repeat(64);
  process.env.WEB_ORIGIN = "https://spendvault.test";
  process.env.API_ORIGIN = "https://api.spendvault.test";
  process.env.BILLING = "off";
  process.env.MAILER_URL = "";
  process.env.ANTHROPIC_API_KEY = "";
});

const sent: Mail[] = [];
vi.mock("../../src/lib/mailer.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/lib/mailer.js")>();
  return {
    ...orig,
    sendMail: vi.fn(async (messages: Mail[]) => {
      sent.push(...messages);
      return { delivered: messages.length, failed: 0, skipped: 0 };
    }),
  };
});

vi.mock("../../src/db/index.js", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("../../src/db/schema.js");
  const client = new PGlite();
  const db = drizzle(client, { schema });
  return { db, pool: { end: async () => client.close() }, schema };
});

import Fastify, { type FastifyError } from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { db } from "../../src/db/index.js";
import { savingRules, savingsGoals, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import { makeNudgeOffToken } from "../../src/lib/insights/pennyNudge.js";
import { sendPennyNudges } from "../../src/lib/pennyNudgeSend.js";
import { meRoutes } from "../../src/routes/me.js";
import { pennyNudgeRoutes } from "../../src/routes/pennyNudge.js";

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
  await app.register(pennyNudgeRoutes);
  await app.ready();
  return app;
}

// Sunday 2026-12-06, 18:00 in New York (EST = UTC−5); the week is Nov 30 .. Dec 6.
const SUNDAY_6PM = new Date("2026-12-06T23:00:00Z");
const SUNDAY_4PM = new Date("2026-12-06T21:00:00Z");

let app: Awaited<ReturnType<typeof buildApp>>;
let n = 0;
async function makeUser(email: string, weeklyAmount: number | null) {
  n += 1;
  const [u] = await db.insert(users).values({ email, passwordHash: "x", displayName: "Pat", inboundToken: `pn${n}${Date.now()}`, baseCurrency: "USD", timezone: "America/New_York" }).returning();
  if (weeklyAmount !== null) {
    const [g] = await db.insert(savingsGoals).values({ userId: u.id, name: "Rainy day", targetAmount: "500", currency: "USD" }).returning();
    await db.insert(savingRules).values({ userId: u.id, goalId: g.id, kind: "schedule", cadence: "week", amount: weeklyAmount.toFixed(2), startsOn: "2026-11-30" });
  }
  return { id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}

let pat: Awaited<ReturnType<typeof makeUser>>;
let zed: Awaited<ReturnType<typeof makeUser>>;
let off: Awaited<ReturnType<typeof makeUser>>;

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  pat = await makeUser("pat-pn@example.com", 12.5);
  zed = await makeUser("zed-pn@example.com", null); // no rules: total 0
  off = await makeUser("off-pn@example.com", 9); // never opted in
});

describe("PennyVault nudge", () => {
  it("is off by default and opt-in through PATCH /me", async () => {
    expect((await app.inject({ method: "GET", url: "/me", headers: pat.auth })).json().pennyvaultNudge).toBe(false);
    for (const who of [pat, zed]) {
      const res = await app.inject({ method: "PATCH", url: "/me", headers: who.auth, payload: { pennyvaultNudge: true } });
      expect(res.statusCode).toBe(200);
      expect(res.json().pennyvaultNudge).toBe(true);
    }
  });

  it("not before 5pm on Sunday", async () => {
    expect(await sendPennyNudges(SUNDAY_4PM)).toBe(0);
    expect(sent).toHaveLength(0);
  });

  it("sends once per week, only with a total > 0, with the turn-off link", async () => {
    expect(await sendPennyNudges(SUNDAY_6PM)).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0].to).toBe("pat-pn@example.com");
    expect(sent[0].text).toContain("Your saving rules add up to $12.50 this week. Move it to your goal account when you're ready.");
    expect(sent[0].text).toContain("https://pennyvault.3pandalabs.com/app");
    expect(sent[0].text).toContain("https://api.spendvault.test/pennyvault-nudge/off?t=");
    expect(sent[0].text.toLowerCase()).not.toContain("invest");
    // Second sweep in the same week: claimed, nothing more.
    expect(await sendPennyNudges(SUNDAY_6PM)).toBe(0);
    expect(sent).toHaveLength(1);
    const [p] = await db.select({ last: users.lastPennyvaultNudge }).from(users).where(eq(users.id, pat.id));
    expect(p.last).toBe("2026-11-30");
    const [z] = await db.select({ last: users.lastPennyvaultNudge }).from(users).where(eq(users.id, zed.id));
    expect(z.last).toBe("2026-11-30"); // claimed even though nothing was sent
    const [o] = await db.select({ last: users.lastPennyvaultNudge }).from(users).where(eq(users.id, off.id));
    expect(o.last).toBeNull();
  });

  it("the turn-off link works without auth and rejects forged tokens", async () => {
    const bad = await app.inject({ method: "GET", url: "/pennyvault-nudge/off?t=forged" });
    expect(bad.statusCode).toBe(400);
    expect(bad.headers["content-type"]).toContain("text/html");
    const link = sent[0].text.match(/https:\/\/api\.spendvault\.test(\/pennyvault-nudge\/off\?t=[\w-]+)/)![1];
    const res = await app.inject({ method: "GET", url: link });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("turned off");
    expect((await app.inject({ method: "GET", url: "/me", headers: pat.auth })).json().pennyvaultNudge).toBe(false);
    // One-click POST (form body) works too.
    const post = await app.inject({
      method: "POST",
      url: `/pennyvault-nudge/off?t=${makeNudgeOffToken(zed.id, "0".repeat(64))}`,
      headers: { "content-type": "application/x-www-form-urlencoded" },
      payload: "List-Unsubscribe=One-Click",
    });
    expect(post.statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/me", headers: zed.auth })).json().pennyvaultNudge).toBe(false);
  });
});
