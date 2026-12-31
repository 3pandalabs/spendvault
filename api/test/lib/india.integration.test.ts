// India users (baseCurrency INR, ROUTES.md "India users") end to end on PGlite with
// BILLING=on and every US-only flag on: never Stripe (checkout/portal 409, no INR
// prices), US-only features hidden in /me and refused by the routes, own-card tools stay.
import { beforeAll, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_URL = "postgres://pglite/test";
  process.env.JWT_SECRET = "test-secret-test-secret-test-secret";
  process.env.DATA_KEY = "0".repeat(64);
  process.env.WEB_ORIGIN = "https://spendvault.test";
  process.env.BILLING = "on";
  process.env.STRIPE_SECRET_KEY = "sk_test_fake";
  process.env.STRIPE_PRICE_USD_MONTH = "price_usd_m";
  process.env.STRIPE_PRICE_USD_YEAR = "price_usd_y";
  process.env.STRIPE_PRICE_INR_MONTH = "price_inr_m";
  process.env.STRIPE_PRICE_INR_YEAR = "price_inr_y";
  process.env.DEALS_ENABLED = "on";
  process.env.SAVINGS_OFFERS_ENABLED = "on";
  process.env.MAILER_URL = "";
  process.env.ANTHROPIC_API_KEY = "";
});

const stripe = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../../src/lib/billing/stripe.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/lib/billing/stripe.js")>();
  return {
    ...orig,
    stripeConfigured: () => true,
    priceIdFor: (cur: string, interval: string) => `price_${cur.toLowerCase()}_${interval}`,
    createCheckoutSession: vi.fn(async () => (stripe.calls++, { url: "https://checkout.stripe.test/s" })),
    createPortalSession: vi.fn(async () => (stripe.calls++, { url: "https://billing.stripe.test/p" })),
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
import { db } from "../../src/db/index.js";
import { accounts, savingsGoals, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import { billingRoutes } from "../../src/routes/billing.js";
import { cardRewardRoutes } from "../../src/routes/cardRewards.js";
import { meRoutes } from "../../src/routes/me.js";
import { savingRuleRoutes } from "../../src/routes/savingRules.js";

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
  await app.register(billingRoutes);
  await app.register(cardRewardRoutes);
  await app.register(meRoutes);
  await app.register(savingRuleRoutes);
  await app.ready();
  return app;
}

type App = Awaited<ReturnType<typeof buildApp>>;
let app: App;
let n = 0;

async function makeUser(currency: "USD" | "INR", extra: Partial<typeof users.$inferInsert> = {}) {
  n += 1;
  const [u] = await db
    .insert(users)
    .values({
      email: `india${n}@example.com`,
      passwordHash: "x",
      displayName: "T",
      inboundToken: `ind${n}${Date.now()}`,
      baseCurrency: currency,
      timezone: currency === "INR" ? "Asia/Kolkata" : "America/New_York",
      ...extra,
    })
    .returning();
  const card = (await db.insert(accounts).values({ userId: u.id, institution: currency === "INR" ? "hdfc" : "chase", kind: "credit_card", last4: "1234", label: currency === "INR" ? "Regalia" : "Freedom Unlimited", currency }).returning())[0].id;
  const goal = (await db.insert(savingsGoals).values({ userId: u.id, name: "Trip", targetAmount: "1000.00", currency }).returning())[0].id;
  return { id: u.id, card, goal, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}

let india: Awaited<ReturnType<typeof makeUser>>;
let us: Awaited<ReturnType<typeof makeUser>>;

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  india = await makeUser("INR", { stripeCustomerId: "cus_fake_in" });
  us = await makeUser("USD");
}, 60_000);

describe("billing: never Stripe for India users", () => {
  it("public price list has USD only, no INR price", async () => {
    const r = await app.inject({ method: "GET", url: "/billing/plans" });
    expect(r.statusCode).toBe(200);
    expect(r.json().prices).toEqual({ USD: { month: 3, year: 29 } });
    expect(r.body).not.toMatch(/INR|599|"month":79/);
  });

  it("checkout and portal → 409 billing_not_in_region; Stripe is never called", async () => {
    const c = await app.inject({ method: "POST", url: "/billing/checkout", headers: india.auth, payload: { interval: "year" } });
    expect(c.statusCode).toBe(409);
    expect(c.json().error).toBe("billing_not_in_region");
    const p = await app.inject({ method: "POST", url: "/billing/portal", headers: india.auth });
    expect(p.statusCode).toBe(409);
    expect(p.json().error).toBe("billing_not_in_region");
    expect(stripe.calls).toBe(0);
  });

  it("US users still reach Stripe checkout (USD price)", async () => {
    const c = await app.inject({ method: "POST", url: "/billing/checkout", headers: us.auth, payload: { interval: "month" } });
    expect(c.statusCode).toBe(200);
    expect(stripe.calls).toBe(1);
  });

  it("/me billing.available is false for India, true for US", async () => {
    expect((await app.inject({ method: "GET", url: "/me", headers: india.auth })).json().billing.available).toBe(false);
    expect((await app.inject({ method: "GET", url: "/me", headers: us.auth })).json().billing.available).toBe(true);
  });
});

describe("US-only features hidden for India users", () => {
  it("/me features: deals, savings offers, bank linking, card catalog, weather rules off for India; on for US", async () => {
    const f = (await app.inject({ method: "GET", url: "/me", headers: india.auth })).json().features;
    expect(f).toMatchObject({ deals: false, savingsOffers: false, bankLinking: false, cardCatalog: false, weatherRules: false });
    const g = (await app.inject({ method: "GET", url: "/me", headers: us.auth })).json().features;
    expect(g).toMatchObject({ deals: true, savingsOffers: true, cardCatalog: true, weatherRules: true });
  });

  it("card catalog is empty and rewards carry no US catalog hint or flat-card example; own card still listed", async () => {
    const cat = (await app.inject({ method: "GET", url: "/cards/catalog", headers: india.auth })).json();
    expect(cat.items).toEqual([]);
    expect(cat.categories.length).toBeGreaterThan(0);
    expect((await app.inject({ method: "GET", url: "/cards/catalog", headers: us.auth })).json().items.length).toBeGreaterThan(0);
    const r = (await app.inject({ method: "GET", url: "/cards/rewards", headers: india.auth })).json();
    expect(r.cards.map((c: { accountId: string }) => c.accountId)).toEqual([india.card]);
    expect(r.cards.every((c: { suggestedCatalogKey: unknown }) => c.suggestedCatalogKey === null)).toBe(true);
    expect(r.flatExample).toBeNull();
    // Custom rates on the user's own card still work.
    const put = await app.inject({ method: "PUT", url: `/cards/${india.card}/rewards`, headers: india.auth, payload: { catalogKey: null, rewardUnit: "points", baseRate: 1.33, categoryRates: {} } });
    expect(put.statusCode).toBe(200);
  });

  it("weather: rule → 400 unsupported_region; place → 400 unsupported_region", async () => {
    const r = await app.inject({ method: "POST", url: "/saving-rules", headers: india.auth, payload: { goalId: india.goal, kind: "weather", amount: 50, condition: "rain" } });
    expect(r.statusCode).toBe(400);
    expect(r.json().error).toBe("unsupported_region");
    const p = await app.inject({ method: "PATCH", url: "/me", headers: india.auth, payload: { weatherLocation: { lat: 40.71, lon: -74.0, place: "New York" } } });
    expect(p.statusCode).toBe(400);
    expect(p.json().error).toBe("unsupported_region");
    // Clearing it is always allowed.
    expect((await app.inject({ method: "PATCH", url: "/me", headers: india.auth, payload: { weatherLocation: null } })).statusCode).toBe(200);
  });
});
