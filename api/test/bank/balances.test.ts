// 0009 linked balances: Stripe FC balance parsing + sign, the paid refresh call
// (only when Stripe would accept it), adopting accounts the session linked, and
// the routes' cost guard (manual refresh rate limit). Fake Stripe API, no Postgres.
import { createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Imports are hoisted above plain statements, so the env must be set in vi.hoisted:
// otherwise src/env.ts (via lib/bank/db.ts → db/index.ts) throws in CI, where there is no .env.
vi.hoisted(() => {
  process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/never";
  process.env.JWT_SECRET ??= "test-secret-test-secret-test-secret";
  process.env.DATA_KEY ??= "0".repeat(64);
  process.env.BILLING = "off";
});

import { bankLinkingAllowed, connectionView, type BankMode } from "../../src/lib/bank/gate.js";
import { createStripeFcProvider, parseFcAccount, parseFcBalance, tokenFor } from "../../src/lib/bank/stripeFc.js";
import { instKeyOf } from "../../src/lib/bank/db.js";
import type { BalanceWork } from "../../src/lib/bank/queue.js";
import { CARD, CHECKING, CUSTOMER, INVEST, SESSION_ID, completeBalanceRefresh, fakeStripe } from "../fixtures/stripeFc.js";

const WHSEC = "whsec_fake_fc_secret";
const mk = (f: ReturnType<typeof fakeStripe>) => createStripeFcProvider({ secretKey: "rk_test_fake", webhookSecret: WHSEC, transport: f.transport });

describe("FC balance parsing", () => {
  it("minor units → major, Stripe sign kept: cash positive, card debt negative", () => {
    expect(parseFcAccount(CHECKING)!.balance).toMatchObject({ current: 1250, currency: "USD" });
    expect(parseFcAccount(CARD)!.balance).toMatchObject({ current: -86.46, currency: "USD" });
    expect(parseFcAccount(INVEST)!.balance).toMatchObject({ current: 1250 });
    expect(parseFcAccount(CARD)!.balance!.asOf).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it("no balance / no as_of / junk → null; zero-decimal currencies stay whole", () => {
    expect(parseFcBalance({ balance: null })).toBeNull();
    expect(parseFcBalance({ balance: { as_of: null, current: { usd: 100 } } })).toBeNull();
    expect(parseFcBalance({ balance: { as_of: 1_790_000_000, current: {} } })).toBeNull();
    expect(parseFcBalance({ balance: { as_of: 1_790_000_000, current: { jpy: 5000 } } })).toMatchObject({ current: 5000, currency: "JPY" });
    expect(parseFcAccount({ ...CHECKING, balance: null })!.balance).toBeNull();
  });

  it("balance_refresh state is surfaced", () => {
    const a = parseFcAccount({ ...CHECKING, balance_refresh: { status: "pending", last_attempted_at: 1, next_refresh_available_at: null } })!;
    expect(a.balanceRefresh).toEqual({ status: "pending", nextAvailableAt: null });
    expect(parseFcAccount(CHECKING)!.balanceRefresh).toBeNull();
  });

  it("unknown banks get a provider-name key, never a shared 'unknown' row", () => {
    expect(instKeyOf({ institutionId: null, institutionName: "Chase" })).toBe("chase");
    expect(instKeyOf({ institutionId: null, institutionName: "Robinhood" })).toBe("x_robinhood");
    expect(instKeyOf({ institutionId: null, institutionName: "Fidelity Investments" })).toBe("x_fidelity_investments");
    expect(instKeyOf({ institutionId: null, institutionName: null })).toBe("unknown");
    expect(instKeyOf({ institutionId: null, institutionName: "  ** " })).toBe("unknown");
  });
});

describe("FC paid balance refresh (fake Stripe)", () => {
  it("POSTs refresh features[]=balance only for the token's accounts", async () => {
    const f = fakeStripe();
    const out = await mk(f).refreshBalances!(tokenFor([CARD.id, CHECKING.id]), [CARD.id, "fca_NotMine01"]);
    expect(out).toEqual([{ accountId: CARD.id, outcome: "started" }]);
    const posts = f.calls.filter((c) => c.method === "POST");
    expect(posts.map((c) => new URL(c.url).pathname)).toEqual([`/v1/financial_connections/accounts/${CARD.id}/refresh`]);
    expect(new URLSearchParams(posts[0].body).getAll("features[]")).toEqual(["balance"]);
  });

  it("never pays for a refresh Stripe would refuse: pending, not yet available, inactive", async () => {
    const f = fakeStripe();
    const p = mk(f);
    const token = tokenFor([CARD.id, CHECKING.id, INVEST.id]);
    f.state.accounts.get(CARD.id)!.balance_refresh = { status: "pending", last_attempted_at: 1, next_refresh_available_at: null };
    f.state.accounts.get(CHECKING.id)!.balance_refresh = { status: "succeeded", last_attempted_at: 1, next_refresh_available_at: Math.floor(Date.now() / 1000) + 3600 };
    f.state.accounts.get(INVEST.id)!.status = "inactive";
    const out = await p.refreshBalances!(token, [CARD.id, CHECKING.id, INVEST.id]);
    expect(out.map((o) => o.outcome)).toEqual(["pending", "unavailable", "inactive"]);
    expect(f.state.balanceRefreshes).toEqual([]);
  });

  it("after a refresh completes, listAccounts carries the new balance (free read)", async () => {
    const f = fakeStripe();
    const p = mk(f);
    await p.refreshBalances!(tokenFor([CARD.id]), [CARD.id]);
    expect((await p.listAccounts(tokenFor([CARD.id])))[0].balanceRefresh?.status).toBe("pending");
    completeBalanceRefresh(f.state, CARD.id, -123456);
    const [card] = await p.listAccounts(tokenFor([CARD.id]));
    expect(card.balance).toMatchObject({ current: -1234.56 });
    expect(card.balanceRefresh?.status).toBe("succeeded");
  });

  it("adopts accounts the original session linked that the token lacks (pre-0009 investment), bound to the customer", async () => {
    const f = fakeStripe();
    const p = mk(f);
    const old = tokenFor([CARD.id, CHECKING.id]);
    const next = await p.adoptLinkedAccounts!(old, SESSION_ID, CUSTOMER);
    expect(next).toBe(tokenFor([CARD.id, CHECKING.id, INVEST.id]));
    expect(await p.adoptLinkedAccounts!(next!, SESSION_ID, CUSTOMER)).toBeNull();
    expect(await p.adoptLinkedAccounts!(old, SESSION_ID, "cus_SomeoneElse")).toBeNull();
    expect(await p.adoptLinkedAccounts!(old, SESSION_ID, null)).toBeNull();
    expect(await p.adoptLinkedAccounts!(old, "fcsess_Missing", CUSTOMER)).toBeNull();
    expect(await p.adoptLinkedAccounts!(old, "enr_teller", CUSTOMER)).toBeNull();
  });
});

// ---------------------------------------------------------------- routes: the cost guard

const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";
const ALICE_CONN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SECRET = "test-secret-test-secret-test-secret";

describe("balance routes", () => {
  let app: FastifyInstance;
  let token: (sub: string) => string;
  const f = fakeStripe();
  const fc = mk(f);
  const st = {
    mode: "pilot" as BankMode,
    allow: new Set(["admin@example.com"]),
    next: null as string | null,
    refreshCalls: 0,
    started: 2,
    enqueued: [] as BalanceWork[],
  };
  const emails: Record<string, string> = { [ALICE]: "admin@example.com", [BOB]: "bob@example.com" };
  const conn = { id: ALICE_CONN, userId: ALICE, provider: "stripe", providerItemId: SESSION_ID, institutionName: "Chase", status: "active", lastSyncedAt: null, error: null, createdAt: new Date(), accessTokenEnc: null, cursor: null };

  beforeAll(async () => {
    const Fastify = (await import("fastify")).default;
    const { serializerCompiler, validatorCompiler } = await import("fastify-type-provider-zod");
    const { authPlugin } = await import("../../src/auth/plugin.js");
    const { signAccessToken } = await import("../../src/auth/jwt.js");
    const { makeBankRoutes } = await import("../../src/routes/bank.js");
    token = (sub) => signAccessToken({ sub });
    app = Fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    await app.register(authPlugin);
    await app.register(
      makeBankRoutes({
        mode: () => st.mode,
        allowed: (u) => bankLinkingAllowed(st.mode, st.allow, u),
        gateUser: async (id) => ({ id, email: emails[id] ?? null }),
        hasBankSync: async () => true,
        provider: () => fc,
        providerFor: (name) => (name === "stripe" ? fc : null),
        connectConfig: () => ({ provider: "stripe", publishableKey: "pk_test_fake", connectJs: "https://js.stripe.com/v3" }),
        accountHolder: async () => CUSTOMER,
        beginLink: async (userId, p) => p.createLinkSession({ userId, customerId: CUSTOMER }),
        webhookSecretSet: (p) => p === "stripe",
        nonceSecret: SECRET,
        list: async (userId) => (userId === ALICE ? [connectionView(conn)] : []),
        get: async (userId, id) => (userId === conn.userId && id === conn.id ? (conn as never) : null),
        create: async (userId) => ({ ...conn, userId }) as never,
        remove: async () => ({ providerRevoked: true }),
        enqueue: async () => undefined,
        claimEvent: async (id) => id !== "evt_dupe",
        idsForItem: async (_p, item) => (item === CARD.id ? [ALICE_CONN] : []),
        markReauth: async () => 1,
        linkedAccounts: async (userId) => (userId === ALICE ? [{ id: "acct-1", institutionName: "Robinhood", kind: "investment", balance: 1250, balanceAsOf: new Date().toISOString() }] : []),
        refreshBalances: async () => {
          st.refreshCalls++;
          return [{ connectionId: ALICE_CONN, started: st.started, skipped: 1 }];
        },
        nextManualRefreshAt: async () => st.next,
        enqueueBalance: async (w) => void st.enqueued.push(w),
      }),
    );
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    const { pool } = await import("../../src/db/index.js");
    await pool.end().catch(() => undefined);
  });

  const as = (user: string) => ({ authorization: `Bearer ${token(user)}` });
  const sign = (body: string, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac("sha256", WHSEC).update(`${t}.${body}`).digest("hex")}`;
  const hook = (body: string) => app.inject({ method: "POST", url: "/webhooks/stripe-fc", headers: { "content-type": "application/json", "stripe-signature": sign(body) }, payload: body });

  it("off → 404 (anonymous too); pilot → only allowlisted users", async () => {
    st.mode = "off";
    expect((await app.inject({ method: "GET", url: "/bank/accounts", headers: as(ALICE) })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/bank/balances/refresh", headers: as(ALICE) })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/bank/balances/refresh" })).statusCode).toBe(404);
    st.mode = "pilot";
    expect((await app.inject({ method: "POST", url: "/bank/balances/refresh" })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/bank/balances/refresh", headers: as(BOB) })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/bank/accounts", headers: as(BOB) })).statusCode).toBe(404);
    expect(st.refreshCalls).toBe(0);
  });

  it("GET /bank/accounts → accounts + the refresh policy", async () => {
    const r = await app.inject({ method: "GET", url: "/bank/accounts", headers: as(ALICE) });
    expect(r.statusCode).toBe(200);
    expect(r.json()).toMatchObject({ manualRefreshHours: 6, weeklyRefresh: true, nextManualRefreshAt: null, accounts: [{ kind: "investment", balance: 1250 }] });
  });

  it("manual refresh: 202 + queues the free re-read; inside 6 h → 429 refresh_too_soon without touching Stripe", async () => {
    const ok = await app.inject({ method: "POST", url: "/bank/balances/refresh", headers: as(ALICE) });
    expect(ok.statusCode).toBe(202);
    expect(ok.json()).toMatchObject({ started: 2, skipped: 1, manualRefreshHours: 6 });
    expect(st.enqueued).toEqual([{ connectionId: ALICE_CONN, weekly: false, firstReadDelaySec: 60 }]);
    st.next = new Date(Date.now() + 5 * 3_600_000).toISOString();
    const again = await app.inject({ method: "POST", url: "/bank/balances/refresh", headers: as(ALICE) });
    expect(again.statusCode).toBe(429);
    expect(again.json()).toMatchObject({ error: "refresh_too_soon", nextManualRefreshAt: st.next, manualRefreshHours: 6 });
    expect(st.refreshCalls).toBe(1);
    st.next = null;
  });

  it("nothing started → nothing queued", async () => {
    st.enqueued = [];
    st.started = 0;
    const r = await app.inject({ method: "POST", url: "/bank/balances/refresh", headers: as(ALICE) });
    expect(r.statusCode).toBe(202);
    expect(st.enqueued).toEqual([]);
    st.started = 2;
  });

  it("button-masher: at most 10 calls an hour per user even when accounts are due", async () => {
    let limited = 0;
    for (let i = 0; i < 12; i++) if ((await app.inject({ method: "POST", url: "/bank/balances/refresh", headers: as(ALICE) })).statusCode === 429) limited++;
    expect(limited).toBeGreaterThan(0);
    expect(st.refreshCalls).toBeLessThanOrEqual(10);
  });

  it("refreshed_balance webhook → free re-read queued now", async () => {
    st.enqueued = [];
    const body = JSON.stringify({ id: "evt_bal1", object: "event", type: "financial_connections.account.refreshed_balance", livemode: false, data: { object: { id: CARD.id, object: "financial_connections.account" } } });
    const r = await hook(body);
    expect(r.json()).toMatchObject({ outcome: "balance" });
    expect(st.enqueued).toEqual([{ connectionId: ALICE_CONN, weekly: false, firstReadDelaySec: 0 }]);
  });
});
