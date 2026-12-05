// Card rewards (0025) end to end on PGlite: every migration incl. 0025, the real
// routes via inject. BILLING is on, so the free/Plus split (missed rewards + its
// Savings tips are Plus `card_rewards_history`) is exercised.
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_URL = "postgres://pglite/test";
  process.env.JWT_SECRET = "test-secret-test-secret-test-secret";
  process.env.DATA_KEY = "0".repeat(64);
  process.env.WEB_ORIGIN = "https://spendvault.test";
  process.env.BILLING = "on";
  process.env.MAILER_URL = "";
  process.env.ANTHROPIC_API_KEY = "";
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
import { accounts, cardRewardProfiles, transactions, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import { addDays } from "../../src/lib/insights/util.js";
import { todayFor } from "../../src/lib/userTime.js";
import { cardRewardRoutes } from "../../src/routes/cardRewards.js";
import { dashboardRoutes } from "../../src/routes/dashboard.js";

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
  await app.register(cardRewardRoutes);
  await app.register(dashboardRoutes);
  await app.ready();
  return app;
}

let n = 0;
async function makeUser(email: string, plus: boolean) {
  n += 1;
  const [u] = await db
    .insert(users)
    .values({
      email,
      passwordHash: "x",
      displayName: "T",
      inboundToken: `crw${n}${Date.now()}`,
      baseCurrency: "USD",
      timezone: "America/New_York",
      ...(plus ? { plan: "plus", planStatus: "active" } : {}),
    })
    .returning();
  const acct = async (institution: string, kind: string, last4: string, label: string | null) =>
    (await db.insert(accounts).values({ userId: u.id, institution, kind, last4, label, currency: "USD" }).returning())[0].id;
  const flat = await acct("citi", "credit_card", "1111", "Citi Double Cash");
  const grocery = await acct("amex_us", "credit_card", "2222", "Gold card");
  const bank = await acct("chase", "bank", "3333", null);
  return { id: u.id, flat, grocery, bank, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}
type User = Awaited<ReturnType<typeof makeUser>>;

const today = todayFor({ timezone: "America/New_York" });
let fp = 0;
async function spend(u: User, accountId: string, daysAgo: number, amount: number, category: string, merchant = "Shop") {
  fp += 1;
  await db.insert(transactions).values({
    userId: u.id,
    accountId,
    postedOn: addDays(today, -daysAgo),
    descriptionRaw: merchant.toUpperCase(),
    merchant,
    category,
    amount: amount.toFixed(2),
    direction: "debit",
    currency: "USD",
    sourceKind: "statement",
    fingerprint: `crw-${fp}`,
  });
}

let app: Awaited<ReturnType<typeof buildApp>>;
let plus: User;
let free: User;
const call = (who: User, method: "GET" | "PUT" | "DELETE", url: string, payload?: unknown) =>
  app.inject({ method, url, headers: who.auth, ...(payload === undefined ? {} : { payload: payload as object }) });

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  plus = await makeUser("plus-crw@example.com", true);
  free = await makeUser("free-crw@example.com", false);
  for (const u of [plus, free]) {
    await spend(u, u.flat, 10, 900, "groceries"); // 2% here vs 4% on Gold: $18 missed → $6/month
    await spend(u, u.grocery, 12, 300, "dining");
    await spend(u, u.bank, 5, 500, "groceries"); // bank account: never counted
  }
});

describe("card rewards routes", () => {
  it("0025 migration is idempotent (re-run is a no-op)", async () => {
    await migrate(db as never, { migrationsFolder: "./drizzle" });
  });

  it("catalog lists cards + rewardable categories, no links", async () => {
    const res = await call(free, "GET", "/cards/catalog");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.items.length).toBeGreaterThanOrEqual(15);
    expect(body.categories.map((c: { key: string }) => c.key)).not.toContain("card_payment");
    expect(res.body).not.toMatch(/https?:\/\//);
  });

  it("before any PUT: cards listed with a suggestion only, nothing assigned", async () => {
    const res = await call(plus, "GET", "/cards/rewards");
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.cards).toHaveLength(2); // credit cards only
    const flat = body.cards.find((c: { accountId: string }) => c.accountId === plus.flat);
    expect(flat).toMatchObject({ profile: null, suggestedCatalogKey: "citi_double_cash", monthlyRewards: null, spend: 900 });
    expect(body.cards.find((c: { accountId: string }) => c.accountId === plus.grocery).suggestedCatalogKey).toBe("amex_gold");
    expect(body.bestByCategory).toEqual([]);
    expect((await db.select().from(cardRewardProfiles)).length).toBe(0);
  });

  it("PUT validation: own account only, cards only, known keys, rewardable categories", async () => {
    expect((await call(free, "PUT", `/cards/${plus.flat}/rewards`, { catalogKey: "citi_double_cash" })).statusCode).toBe(404);
    const notCard = await call(plus, "PUT", `/cards/${plus.bank}/rewards`, { catalogKey: "citi_double_cash" });
    expect(notCard.statusCode).toBe(400);
    expect(notCard.json().error).toBe("not_a_card");
    expect((await call(plus, "PUT", `/cards/${plus.flat}/rewards`, { catalogKey: "nope" })).json().error).toBe("unknown_card");
    const badCat = await call(plus, "PUT", `/cards/${plus.flat}/rewards`, { catalogKey: null, rewardUnit: "cashback", baseRate: 1, categoryRates: { card_payment: 5 } });
    expect(badCat.json().error).toBe("invalid_category");
    expect((await call(plus, "PUT", `/cards/${plus.flat}/rewards`, { catalogKey: null, rewardUnit: "cashback", baseRate: 99, categoryRates: {} })).statusCode).toBe(400);
    expect((await call(plus, "PUT", `/cards/${plus.flat}/rewards`, { catalogKey: "citi_double_cash", link: "x" })).statusCode).toBe(400);
  });

  it("Plus user: profiles → best per category, missed, fee check, flat example, Savings tip", async () => {
    const put1 = await call(plus, "PUT", `/cards/${plus.flat}/rewards`, { catalogKey: "citi_double_cash" });
    expect(put1.statusCode).toBe(200);
    expect(put1.json()).toMatchObject({ catalogKey: "citi_double_cash", baseRate: 2, annualFee: 0 });
    const put2 = await call(plus, "PUT", `/cards/${plus.grocery}/rewards`, { catalogKey: null, rewardUnit: "points", baseRate: 1, categoryRates: { groceries: 4, dining: 4 }, pointValueCents: 1, annualFee: 250 });
    expect(put2.json()).toMatchObject({ catalogKey: null, name: "Custom rates", annualFee: 250, categoryRates: { groceries: 4, dining: 4 } });
    // Upsert: a second PUT replaces, never duplicates.
    await call(plus, "PUT", `/cards/${plus.grocery}/rewards`, { catalogKey: null, rewardUnit: "points", baseRate: 1, categoryRates: { groceries: 4, dining: 4 }, annualFee: 250 });
    expect((await db.select().from(cardRewardProfiles).where(eq(cardRewardProfiles.userId, plus.id))).length).toBe(2);

    const body = (await call(plus, "GET", "/cards/rewards")).json();
    expect(body.missedLocked).toBe(false);
    expect(body.bestByCategory.find((b: { category: string }) => b.category === "groceries")).toMatchObject({ accountId: plus.grocery, ratePct: 4 });
    expect(body.bestByCategory.find((b: { category: string }) => b.category === "shopping")).toMatchObject({ accountId: plus.flat, ratePct: 2 });
    expect(body.missed.items[0]).toMatchObject({ category: "groceries", fromAccountId: plus.flat, toAccountId: plus.grocery, spend: 900, missed: 18, monthlyMissed: 6 });
    const gold = body.cards.find((c: { accountId: string }) => c.accountId === plus.grocery);
    expect(gold).toMatchObject({ monthlyRewards: 4, annualRewards: 48, annualFee: 250, annualNet: -202 });
    expect(body.flatExample).toMatchObject({ ratePct: 2, monthly: 8, currentMonthly: 10 });

    const savings = (await call(plus, "GET", "/savings")).json();
    const tip = savings.tips.find((t: { id: string }) => t.id === `card_missed:groceries:${plus.flat}:${plus.grocery}`);
    expect(tip).toMatchObject({ kind: "card", monthlySaving: 6 });
  });

  it("free user: best-card view works, missed history and its tips are Plus", async () => {
    await call(free, "PUT", `/cards/${free.flat}/rewards`, { catalogKey: "citi_double_cash" });
    await call(free, "PUT", `/cards/${free.grocery}/rewards`, { catalogKey: "amex_gold" });
    const body = (await call(free, "GET", "/cards/rewards")).json();
    expect(body.missed).toBeNull();
    expect(body.missedLocked).toBe(true);
    expect(body.bestByCategory.find((b: { category: string }) => b.category === "groceries").accountId).toBe(free.grocery);
    const savings = (await call(free, "GET", "/savings")).json();
    expect(savings.tips.some((t: { id: string }) => t.id.startsWith("card_missed:"))).toBe(false);
  });

  it("DELETE: own only (404 otherwise), then the card is unprofiled", async () => {
    expect((await call(free, "DELETE", `/cards/${plus.flat}/rewards`)).statusCode).toBe(404);
    expect((await call(plus, "DELETE", `/cards/${plus.flat}/rewards`)).statusCode).toBe(204);
    expect((await call(plus, "DELETE", `/cards/${plus.flat}/rewards`)).statusCode).toBe(204);
    const body = (await call(plus, "GET", "/cards/rewards")).json();
    expect(body.cards.find((c: { accountId: string }) => c.accountId === plus.flat).profile).toBeNull();
    expect(body.missed.items).toEqual([]);
  });
});
