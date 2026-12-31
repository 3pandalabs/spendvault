// Better deals routes with an in-memory store: flag off → 404, click redirect +
// logging with no PII, dismiss, hide setting, ops auth. No Postgres needed.
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { DealsStore, OfferInput, OfferRow } from "../../src/lib/deals/db.js";
import type { Txn } from "../../src/lib/insights/util.js";
import { monthly } from "../insights/helpers.js";

process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/never";
process.env.JWT_SECRET ??= "test-secret-test-secret-test-secret";
process.env.DATA_KEY ??= "0".repeat(64);

const USER = "11111111-1111-4111-8111-111111111111";
const INDIA_USER = "33333333-3333-4333-8333-333333333333";
const OFFER = "0f8fad5b-d9cb-469f-a165-70867728950e";
const AFF = "7c9e6679-7425-40de-944b-e07fc1f90ae7";
const KEY = "c".repeat(64);
const ZIP = "10027";

const row = (id: string, p: Partial<OfferRow>): OfferRow => ({
  id,
  slug: id.slice(0, 8),
  category: "mobile",
  provider: "Visible",
  plan: "Visible",
  monthlyPrice: 25,
  currency: "USD",
  zips: null,
  providerUrl: "https://www.visible.com/plans",
  affiliateUrl: null,
  network: "none",
  disclosure: true,
  active: true,
  priceAsOf: "2026-11-28",
  notes: null,
  updatedAt: "2026-11-28T00:00:00.000Z",
  ...p,
});

function fakeStore() {
  const s = {
    hidden: false,
    offers: [row(OFFER, {}), row(AFF, { provider: "Mint Mobile", monthlyPrice: 15, affiliateUrl: "https://aff.example/track?sub={click_id}", network: "impact" })],
    dismissed: new Set<string>(),
    clicks: [] as Array<{ clickId: string; offerId: string; userId: string }>,
    upserts: [] as OfferInput[],
  };
  const txns: Txn[] = monthly("Verizon Wireless", "telecom", "2026-06", [85, 85, 85, 85, 85, 85]).map((t) => ({ ...t, currency: "USD" }));
  const store: DealsStore = {
    userSettings: async (id) =>
      id === USER ? { currency: "USD", zip: ZIP, hidden: s.hidden, today: "2026-11-20" } : id === INDIA_USER ? { currency: "INR", zip: null, hidden: false, today: "2026-11-20" } : null,
    loadTxns: async () => txns,
    offers: async ({ activeOnly }) => s.offers.filter((o) => !activeOnly || o.active),
    dismissed: async () => new Set(s.dismissed),
    dismiss: async (_u, id) => (s.offers.some((o) => o.id === id) ? (s.dismissed.add(id), true) : false),
    restoreDismissed: async () => void s.dismissed.clear(),
    offerForRedirect: async (id) => {
      const o = s.offers.find((x) => x.id === id && x.active);
      return o ? { affiliateUrl: o.affiliateUrl, providerUrl: o.providerUrl } : null;
    },
    logClick: async (clickId, offerId, userId) => void s.clicks.push({ clickId, offerId, userId }),
    upsertOffer: async (i) => (s.upserts.push(i), row(OFFER, i)),
  };
  return { s, store };
}

let on: FastifyInstance;
let off: FastifyInstance;
let state: ReturnType<typeof fakeStore>["s"];
let offState: ReturnType<typeof fakeStore>["s"];
let auth: { authorization: string };

async function build(enabled: boolean, store: DealsStore) {
  const Fastify = (await import("fastify")).default;
  const { serializerCompiler, validatorCompiler } = await import("fastify-type-provider-zod");
  const { authPlugin } = await import("../../src/auth/plugin.js");
  const { dealsRoutesWith } = await import("../../src/routes/deals.js");
  const app = Fastify();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(authPlugin);
  await app.register(dealsRoutesWith(store, { enabled, minMonthlySavings: 5, clickKey: KEY, adminToken: "ops-token" }));
  await app.ready();
  return app;
}

beforeAll(async () => {
  const { signAccessToken } = await import("../../src/auth/jwt.js");
  auth = { authorization: `Bearer ${signAccessToken({ sub: USER })}` };
  const a = fakeStore();
  const b = fakeStore();
  state = a.s;
  offState = b.s;
  on = await build(true, a.store);
  off = await build(false, b.store);
});
afterAll(async () => {
  await on?.close();
  await off?.close();
});

describe("DEALS_ENABLED off", () => {
  it("every user-facing deals route is 404, and nothing is logged", async () => {
    const reqs = [
      { method: "GET", url: "/deals", headers: auth },
      { method: "POST", url: `/deals/${OFFER}/dismiss`, headers: auth },
      { method: "DELETE", url: "/deals/dismissals", headers: auth },
      { method: "GET", url: `/go/deal/${OFFER}` },
    ] as const;
    for (const r of reqs) expect((await off.inject(r as never)).statusCode, r.url).toBe(404);
    // Without auth too: the flag is checked before auth, so nothing reveals the feature.
    for (const url of ["/deals", "/deals/dismissals"]) expect((await off.inject({ method: url === "/deals" ? "GET" : "DELETE", url })).statusCode).toBe(404);
    expect(offState.clicks).toEqual([]);
    expect(offState.dismissed.size).toBe(0);
  });
});

describe("India users (INR)", () => {
  it("every user deals route is 404: the offers are US only", async () => {
    const { signAccessToken } = await import("../../src/auth/jwt.js");
    const india = { authorization: `Bearer ${signAccessToken({ sub: INDIA_USER })}` };
    expect((await on.inject({ method: "GET", url: "/deals", headers: india })).statusCode).toBe(404);
    expect((await on.inject({ method: "POST", url: `/deals/${OFFER}/dismiss`, headers: india })).statusCode).toBe(404);
    expect((await on.inject({ method: "DELETE", url: "/deals/dismissals", headers: india })).statusCode).toBe(404);
    expect(state.dismissed.size).toBe(0);
  });
});

describe("GET /deals", () => {
  it("401 without auth", async () => {
    expect((await on.inject({ method: "GET", url: "/deals" })).statusCode).toBe(401);
  });

  it("matches the Verizon bill to cheaper plans with savings, sponsored label and a /go link", async () => {
    const res = await on.inject({ method: "GET", url: "/deals", headers: auth });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.hidden).toBe(false);
    const [b] = body.bills;
    expect(b).toMatchObject({ category: "mobile", provider: "Verizon Wireless", monthlyCost: 85 });
    expect(b.deals.map((d: { provider: string; monthlySavings: number }) => [d.provider, d.monthlySavings])).toEqual([
      ["Mint Mobile", 70],
      ["Visible", 60],
    ]);
    for (const d of b.deals) {
      expect(d.sponsored).toBe(true);
      expect(d.goPath).toMatch(new RegExp(`^/go/deal/${d.offerId}\\?t=`));
      expect(d.goPath).not.toContain(USER);
      expect(d).not.toHaveProperty("affiliateUrl");
    }
    expect(body.totals).toEqual({ monthly: 70, yearly: 840, billsWithDeals: 1 });
  });
});

describe("GET /go/deal/:offerId", () => {
  const goPath = async (provider: string) => {
    const body = (await on.inject({ method: "GET", url: "/deals", headers: auth })).json();
    return body.bills[0].deals.find((d: { provider: string }) => d.provider === provider).goPath as string;
  };

  it("logs one click (click id, offer, user only) and 302s to the affiliate URL with only the click id", async () => {
    state.clicks.length = 0;
    const res = await on.inject({ method: "GET", url: await goPath("Mint Mobile") });
    expect(res.statusCode).toBe(302);
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(state.clicks).toHaveLength(1);
    const c = state.clicks[0];
    expect(Object.keys(c).sort()).toEqual(["clickId", "offerId", "userId"]);
    expect(c).toMatchObject({ offerId: AFF, userId: USER });
    const loc = String(res.headers.location);
    expect(loc).toBe(`https://aff.example/track?sub=${c.clickId}`);
    // No PII or spending data in what the partner receives.
    // (the random click id is stripped first: a UUID can contain "85" by chance)
    const rest = loc.replace(c.clickId, "");
    for (const leak of [USER, ZIP, "85", "verizon", "Verizon"]) expect(rest).not.toContain(leak);
  });

  it("no affiliate URL → plain provider page", async () => {
    const res = await on.inject({ method: "GET", url: await goPath("Visible") });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe("https://www.visible.com/plans");
  });

  it("missing or forged token: still redirects, but the click isn't counted", async () => {
    state.clicks.length = 0;
    expect((await on.inject({ method: "GET", url: `/go/deal/${OFFER}` })).statusCode).toBe(302);
    expect((await on.inject({ method: "GET", url: `/go/deal/${OFFER}?t=forged` })).statusCode).toBe(302);
    expect(state.clicks).toEqual([]);
  });

  it("unknown, inactive or malformed offer → 404", async () => {
    expect((await on.inject({ method: "GET", url: "/go/deal/2c1b8f0e-0000-4000-8000-000000000000" })).statusCode).toBe(404);
    expect((await on.inject({ method: "GET", url: "/go/deal/not-a-uuid" })).statusCode).toBe(404);
    state.offers[0].active = false;
    expect((await on.inject({ method: "GET", url: `/go/deal/${OFFER}` })).statusCode).toBe(404);
    state.offers[0].active = true;
  });
});

describe("dismiss and hide", () => {
  it("a dismissed offer disappears; restore brings it back; unknown offer → 404", async () => {
    expect((await on.inject({ method: "POST", url: `/deals/${AFF}/dismiss`, headers: auth })).statusCode).toBe(204);
    let body = (await on.inject({ method: "GET", url: "/deals", headers: auth })).json();
    expect(body.bills[0].deals.map((d: { offerId: string }) => d.offerId)).toEqual([OFFER]);
    expect((await on.inject({ method: "POST", url: "/deals/2c1b8f0e-0000-4000-8000-000000000000/dismiss", headers: auth })).statusCode).toBe(404);
    expect((await on.inject({ method: "DELETE", url: "/deals/dismissals", headers: auth })).statusCode).toBe(204);
    body = (await on.inject({ method: "GET", url: "/deals", headers: auth })).json();
    expect(body.bills[0].deals).toHaveLength(2);
  });

  it("hidden in Settings → no bills, no deals", async () => {
    state.hidden = true;
    const body = (await on.inject({ method: "GET", url: "/deals", headers: auth })).json();
    expect(body).toMatchObject({ hidden: true, bills: [], totals: { monthly: 0, yearly: 0, billsWithDeals: 0 } });
    state.hidden = false;
  });
});

describe("ops catalog", () => {
  const good = { slug: "visible-visible", category: "mobile", provider: "Visible", plan: "Visible", monthlyPrice: 25, providerUrl: "https://www.visible.com/plans", priceAsOf: "2026-11-28" };
  it("needs the ops bearer token", async () => {
    expect((await on.inject({ method: "GET", url: "/ops/deals/offers" })).statusCode).toBe(401);
    expect((await on.inject({ method: "GET", url: "/ops/deals/offers", headers: auth })).statusCode).toBe(401);
    expect((await on.inject({ method: "GET", url: "/ops/deals/offers", headers: { authorization: "Bearer ops-token" } })).statusCode).toBe(200);
  });
  it("upsert validates (https only, known category, no unknown fields)", async () => {
    const h = { authorization: "Bearer ops-token", "content-type": "application/json" };
    expect((await on.inject({ method: "PUT", url: "/ops/deals/offers", headers: h, payload: good })).statusCode).toBe(200);
    expect(state.upserts.at(-1)).toMatchObject({ network: "none", affiliateUrl: null, zips: null, active: true });
    for (const bad of [{ ...good, providerUrl: "http://x.example" }, { ...good, category: "loans" }, { ...good, commission: 50 }])
      expect((await on.inject({ method: "PUT", url: "/ops/deals/offers", headers: h, payload: bad })).statusCode).toBe(400);
  });
});
