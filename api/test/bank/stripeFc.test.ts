// Stripe Financial Connections provider + routes, with a fake Stripe API: no
// Postgres, Temporal or network. Fixtures are fabricated (test/fixtures/stripeFc.ts).
import { createHmac } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

process.env.DATABASE_URL ??= "postgres://test:test@127.0.0.1:1/never";
process.env.JWT_SECRET ??= "test-secret-test-secret-test-secret";
process.env.DATA_KEY ??= "0".repeat(64);
process.env.BILLING = "off";

import { bankLinkingAllowed, chooseProvider, connectionView, type BankMode } from "../../src/lib/bank/gate.js";
import { accountIdsOf, createStripeFcProvider, fcKeysAllowed, parseCursor, parseFcAccount, parseFcTransaction, stripeFcEventFrom, tokenFor } from "../../src/lib/bank/stripeFc.js";
import { BankProviderError } from "../../src/lib/bank/types.js";
import { CARD, CARD_TXNS, CHECKING, CUSTOMER, INVEST, SESSION_ID, fakeStripe } from "../fixtures/stripeFc.js";

const WHSEC = "whsec_fake_fc_secret";
const sign = (body: string, secret = WHSEC, t = Math.floor(Date.now() / 1000)) => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
const event = (type: string, obj: Record<string, unknown>, id = "evt_Fake001") => JSON.stringify({ id, object: "event", type, livemode: false, data: { object: obj } });

describe("provider selection", () => {
  it("BANK_PROVIDER picks; unset prefers stripe_fc when configured; typos pick nothing", () => {
    expect(chooseProvider(undefined, { stripe: true, teller: true })).toBe("stripe");
    expect(chooseProvider("", { stripe: false, teller: true })).toBe("teller");
    expect(chooseProvider("teller", { stripe: true, teller: true })).toBe("teller");
    expect(chooseProvider("stripe_fc", { stripe: true, teller: false })).toBe("stripe");
    expect(chooseProvider("stripe_fc", { stripe: false, teller: true })).toBeNull();
    expect(chooseProvider("plaid", { stripe: true, teller: true })).toBeNull();
    expect(chooseProvider(undefined, { stripe: false, teller: false })).toBeNull();
  });

  it("keys: TEST only unless allowLive, and never mixed modes", () => {
    expect(fcKeysAllowed("rk_test_abc", "pk_test_abc", false)).toBe(true);
    expect(fcKeysAllowed("sk_live_abc", "pk_live_abc", false)).toBe(false);
    expect(fcKeysAllowed("rk_test_abc", "pk_live_abc", false)).toBe(false);
    expect(fcKeysAllowed("rk_test_abc", "pk_live_abc", true)).toBe(false);
    expect(fcKeysAllowed("rk_live_abc", "pk_live_abc", true)).toBe(true);
  });
});

describe("FC parsing", () => {
  it("accounts: cash → bank, credit → card, investment → investment (balance only), other dropped", () => {
    expect(parseFcAccount(CARD)).toMatchObject({ id: CARD.id, kind: "credit_card", last4: "4242", institutionName: "Chase", currency: "USD", open: true, subscribed: false });
    expect(parseFcAccount(CHECKING)).toMatchObject({ kind: "bank", name: "Total Checking", last4: "0099" });
    expect(parseFcAccount(INVEST)).toMatchObject({ kind: "investment", name: "Brokerage", last4: "7777" });
    expect(parseFcAccount({ ...INVEST, display_name: null })!.name).toBe("Investment account");
    expect(parseFcAccount({ ...INVEST, category: "other" })).toBeNull();
    expect(parseFcAccount({ ...INVEST, category: "toString" })).toBeNull();
    expect(parseFcAccount({ ...CHECKING, status: "disconnected" })!.open).toBe(false);
    expect(parseFcAccount({ id: "acct_x" })).toBeNull();
  });

  it("transactions: minor units, negative = debit, pending/void flagged", () => {
    const [coffee, , payment, pending] = CARD_TXNS.map(parseFcTransaction);
    expect(coffee).toMatchObject({ id: "fctxn_Fake101", accountId: CARD.id, amount: 86.46, direction: "debit", pending: false, void: false });
    expect(coffee!.postedOn).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(payment).toMatchObject({ amount: 50, direction: "credit" });
    expect(pending).toMatchObject({ pending: true });
    expect(parseFcTransaction({ ...CARD_TXNS[0], status: "void" })).toMatchObject({ void: true, pending: true });
    expect(parseFcTransaction({ ...CARD_TXNS[0], amount: "12.00" })).toBeNull();
    expect(parseFcTransaction({ ...CARD_TXNS[0], amount: 0 })).toBeNull();
  });

  it("token marker and cursor round-trip; junk is refused", () => {
    expect(accountIdsOf(tokenFor([CARD.id, CHECKING.id]))).toEqual([CARD.id, CHECKING.id]);
    expect(() => accountIdsOf("abc")).toThrow(BankProviderError);
    expect(() => accountIdsOf("fc:acct_123")).toThrow(BankProviderError);
    expect(parseCursor(JSON.stringify({ [CARD.id]: "fctxnref_1", bad: "x" }))).toEqual({ [CARD.id]: "fctxnref_1" });
    expect(parseCursor("2026-11-28")).toEqual({});
    expect(parseCursor(null)).toEqual({});
  });

  it("webhook events map to sync / reauth / ignore by account id", () => {
    expect(stripeFcEventFrom(event("financial_connections.account.refreshed_transactions", { id: CARD.id, object: "financial_connections.account" }))).toMatchObject({ action: "sync", itemId: CARD.id });
    expect(stripeFcEventFrom(event("financial_connections.account.disconnected", { id: CARD.id, object: "financial_connections.account" }))).toMatchObject({ action: "reauth", reason: "disconnected" });
    expect(stripeFcEventFrom(event("financial_connections.account.refreshed_balance", { id: CARD.id, object: "financial_connections.account" }))).toMatchObject({ action: "balance", itemId: CARD.id });
    expect(stripeFcEventFrom(event("financial_connections.account.refreshed_balance", { id: "cs_x", object: "checkout.session" }))).toMatchObject({ action: "ignore", itemId: null });
    expect(stripeFcEventFrom(event("checkout.session.completed", { id: "cs_test_1", object: "checkout.session" }))).toMatchObject({ action: "ignore", itemId: null });
    expect(stripeFcEventFrom("{nope")).toBeNull();
  });
});

describe("FC provider (fake Stripe API)", () => {
  it("link session: creates the customer only when the user has none; transactions + balances only", async () => {
    const f = fakeStripe();
    const p = createStripeFcProvider({ secretKey: "rk_test_fake", webhookSecret: WHSEC, transport: f.transport });
    const s = await p.createLinkSession({ userId: "u1", customerId: null });
    expect(s).toMatchObject({ sessionId: SESSION_ID, customerId: CUSTOMER });
    expect(f.state.customersCreated).toBe(1);
    const body = new URLSearchParams(f.calls.find((c) => c.url.endsWith("/sessions"))!.body);
    expect(body.get("account_holder[type]")).toBe("customer");
    expect(body.get("account_holder[customer]")).toBe(CUSTOMER);
    expect(body.getAll("permissions[]").sort()).toEqual(["balances", "transactions"]);
    expect(f.calls.every((c) => c.headers.authorization === "Bearer rk_test_fake")).toBe(true);
    await p.createLinkSession({ userId: "u1", customerId: CUSTOMER });
    expect(f.state.customersCreated).toBe(1);
  });

  it("enrollment: only the caller's own session, re-read server side", async () => {
    const f = fakeStripe();
    const p = createStripeFcProvider({ secretKey: "rk_test_fake", webhookSecret: WHSEC, transport: f.transport });
    const e = await p.exchangeEnrollment({ sessionId: SESSION_ID }, { nonce: null, accountHolder: CUSTOMER });
    expect(e).toMatchObject({ itemId: SESSION_ID, providerUserId: CUSTOMER, institutionName: "Chase" });
    expect(accountIdsOf(e.accessToken)).toEqual([CARD.id, CHECKING.id, INVEST.id]); // investment kept for its balance (0009)
    await expect(p.exchangeEnrollment({ sessionId: SESSION_ID }, { nonce: null, accountHolder: "cus_SomeoneElse" })).rejects.toMatchObject({ code: "session_not_yours" });
    await expect(p.exchangeEnrollment({ sessionId: SESSION_ID }, { nonce: null, accountHolder: null })).rejects.toMatchObject({ status: 400 });
    await expect(p.exchangeEnrollment({ sessionId: "fcsess_Other" }, { nonce: null, accountHolder: CUSTOMER })).rejects.toMatchObject({ code: "unknown_session" });
    await expect(p.exchangeEnrollment({ sessionId: SESSION_ID, accounts: [] }, { nonce: null, accountHolder: CUSTOMER })).rejects.toMatchObject({ code: "invalid_enrollment" });
  });

  it("sync: first pass subscribes, next lists posted rows, then only what's new after the cursor", async () => {
    const f = fakeStripe();
    const p = createStripeFcProvider({ secretKey: "rk_test_fake", webhookSecret: WHSEC, transport: f.transport });
    const token = tokenFor([CARD.id, CHECKING.id]);
    const first = await p.syncTransactions(token, null, "2026-11-28");
    expect(first.transactions).toEqual([]);
    expect(f.calls.filter((c) => c.url.endsWith("/subscribe")).map((c) => new URLSearchParams(c.body).get("features[]"))).toEqual(["transactions", "transactions"]);
    const second = await p.syncTransactions(token, first.nextCursor, "2026-11-28");
    // 0012: the pending ride comes through flagged.
    expect(second.transactions.map((t) => [t.id, t.pending])).toEqual([["fctxn_Fake101", false], ["fctxn_Fake102", false], ["fctxn_Fake103", false], ["fctxn_Fake104", true]]);
    expect(second.completeWindow).toBeNull();
    expect(JSON.parse(second.nextCursor)).toEqual({ [CARD.id]: "fctxnref_Fake001", [CHECKING.id]: "fctxnref_Fake001" });
    // Same refresh → nothing listed again.
    f.calls.length = 0;
    const third = await p.syncTransactions(token, second.nextCursor, "2026-11-28");
    expect(third.transactions).toEqual([]);
    expect(f.calls.some((c) => c.url.includes("/financial_connections/transactions"))).toBe(false);
    // A new refresh: the pending ride posted, a charge was voided.
    (f.state.accounts.get(CARD.id)!.transaction_refresh as { id: string }).id = "fctxnref_Fake002";
    f.state.txns.push({ ...CARD_TXNS[3], status: "posted", transaction_refresh: "fctxnref_Fake002" }, { ...CARD_TXNS[1], status: "void", transaction_refresh: "fctxnref_Fake002" });
    const fourth = await p.syncTransactions(token, third.nextCursor, "2026-11-28");
    expect(fourth.transactions.map((t) => t.id)).toEqual(["fctxn_Fake104"]);
    expect(fourth.removedIds).toEqual(["fctxn_Fake102"]);
    const listed = f.calls.find((c) => c.url.includes("/financial_connections/transactions"))!;
    expect(new URL(listed.url).searchParams.get("transaction_refresh[after]")).toBe("fctxnref_Fake001");
  });

  it("all accounts disconnected → reauth", async () => {
    const f = fakeStripe();
    for (const a of f.state.accounts.values()) a.status = "disconnected";
    const p = createStripeFcProvider({ secretKey: "rk_test_fake", webhookSecret: WHSEC, transport: f.transport });
    await expect(p.syncTransactions(tokenFor([CARD.id]), null, "2026-11-28")).rejects.toMatchObject({ kind: "reauth" });
  });

  it("revoke = unsubscribe (stops billing) then disconnect, per account; already gone is fine", async () => {
    const f = fakeStripe();
    const p = createStripeFcProvider({ secretKey: "rk_test_fake", webhookSecret: WHSEC, transport: f.transport });
    await p.revoke(tokenFor([CARD.id, CHECKING.id, "fca_Gone0001"]));
    expect(f.calls.map((c) => `${c.method} ${new URL(c.url).pathname.replace("/v1/financial_connections/accounts/", "")}`)).toEqual([
      `POST ${CARD.id}/unsubscribe`,
      `POST ${CARD.id}/disconnect`,
      `POST ${CHECKING.id}/unsubscribe`,
      `POST ${CHECKING.id}/disconnect`,
      "POST fca_Gone0001/unsubscribe",
      "POST fca_Gone0001/disconnect",
    ]);
    expect(f.state.accounts.get(CARD.id)).toMatchObject({ subscriptions: [], status: "disconnected" });
  });

  it("webhook signature: good passes, forged / stale / unsigned fail", () => {
    const p = createStripeFcProvider({ secretKey: "rk_test_fake", webhookSecret: WHSEC, transport: fakeStripe().transport });
    const body = event("financial_connections.account.refreshed_transactions", { id: CARD.id, object: "financial_connections.account" });
    expect(p.verifyWebhook(body, { "stripe-signature": sign(body) })).toMatchObject({ action: "sync" });
    expect(p.verifyWebhook(body, { "stripe-signature": sign(body, "whsec_attacker") })).toBeNull();
    expect(p.verifyWebhook(body, { "stripe-signature": sign(body, WHSEC, Math.floor(Date.now() / 1000) - 3600) })).toBeNull();
    expect(p.verifyWebhook(`${body} `, { "stripe-signature": sign(body) })).toBeNull();
    expect(p.verifyWebhook(body, {})).toBeNull();
    const noSecret = createStripeFcProvider({ secretKey: "rk_test_fake", webhookSecret: "", transport: fakeStripe().transport });
    expect(noSecret.verifyWebhook(body, { "stripe-signature": sign(body, "") })).toBeNull();
  });
});

// ---------------------------------------------------------------- routes with the Stripe provider

const ALICE = "11111111-1111-4111-8111-111111111111"; // the allowlisted admin
const BOB = "22222222-2222-4222-8222-222222222222";
const ALICE_CONN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const SECRET = "test-secret-test-secret-test-secret";

describe("bank routes with BANK_PROVIDER=stripe_fc", () => {
  let app: FastifyInstance;
  let token: (sub: string) => string;
  const st = { mode: "pilot" as BankMode, allow: new Set(["admin@example.com"]), enqueued: [] as string[], reauth: [] as string[], links: [] as string[], removedWith: [] as string[] };
  const f = fakeStripe();
  const fc = createStripeFcProvider({ secretKey: "rk_test_fake", webhookSecret: WHSEC, transport: f.transport });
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
        accountHolder: async (userId) => (userId === ALICE ? CUSTOMER : null),
        beginLink: async (userId, p) => (st.links.push(userId), p.createLinkSession({ userId, customerId: userId === ALICE ? CUSTOMER : null })),
        webhookSecretSet: (p) => p === "stripe",
        nonceSecret: SECRET,
        list: async (userId) => (userId === ALICE ? [connectionView(conn)] : []),
        get: async (userId, id) => (userId === conn.userId && id === conn.id ? (conn as never) : null),
        create: async (userId) => ({ ...conn, userId }) as never,
        remove: async (_u, c, providerFor) => (st.removedWith.push(providerFor(c.provider)?.name ?? "none"), { providerRevoked: true }),
        enqueue: async (id) => void st.enqueued.push(id),
        claimEvent: async (id) => id !== "evt_dupe",
        idsForItem: async (_p, item) => (item === CARD.id ? [ALICE_CONN] : []),
        markReauth: async (_p, item) => (st.reauth.push(item), 1),
        linkedAccounts: async () => [],
        refreshBalances: async () => [],
        nextManualRefreshAt: async () => null,
        enqueueBalance: async () => undefined,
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
  const hook = (body: string, secret = WHSEC) => app.inject({ method: "POST", url: "/webhooks/stripe-fc", headers: { "content-type": "application/json", "stripe-signature": sign(body, secret) }, payload: body });

  it("off → 404 for everything, anonymous included", async () => {
    st.mode = "off";
    expect((await app.inject({ method: "GET", url: "/bank/config", headers: as(ALICE) })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/bank/session", headers: as(ALICE) })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/bank/session" })).statusCode).toBe(404);
    expect((await hook(event("financial_connections.account.refreshed_transactions", { id: CARD.id, object: "financial_connections.account" }))).statusCode).toBe(404);
    st.mode = "pilot";
  });

  it("pilot: anonymous 401, non-allowlisted 404, the admin gets stripe config", async () => {
    expect((await app.inject({ method: "GET", url: "/bank/config" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/bank/config", headers: as(BOB) })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: "/bank/session", headers: as(BOB) })).statusCode).toBe(404);
    const cfg = await app.inject({ method: "GET", url: "/bank/config", headers: as(ALICE) });
    expect(cfg.statusCode).toBe(200);
    expect(cfg.json()).toMatchObject({ provider: "stripe", publishableKey: "pk_test_fake", connectJs: "https://js.stripe.com/v3" });
    expect(cfg.body).not.toContain("rk_test_fake");
  });

  it("session → client secret only; enroll binds to the caller's customer", async () => {
    const s = await app.inject({ method: "POST", url: "/bank/session", headers: as(ALICE) });
    expect(s.statusCode).toBe(200);
    expect(Object.keys(s.json())).toEqual(["clientSecret"]);
    expect(s.body).not.toContain(CUSTOMER);
    const { nonce } = (await app.inject({ method: "GET", url: "/bank/config", headers: as(ALICE) })).json();
    const wrong = await app.inject({ method: "POST", url: "/bank/enroll", headers: as(ALICE), payload: { provider: "teller", nonce, enrollment: { sessionId: SESSION_ID } } });
    expect(wrong.statusCode).toBe(400);
    const ok = await app.inject({ method: "POST", url: "/bank/enroll", headers: as(ALICE), payload: { provider: "stripe", nonce, enrollment: { sessionId: SESSION_ID } } });
    expect(ok.statusCode).toBe(201);
    expect(ok.body).not.toContain("fca_");
    expect(st.enqueued).toContain(ALICE_CONN);
    // Bob (allowlisted for this check) can't claim Alice's session: his customer differs.
    st.allow.add("bob@example.com");
    const bobNonce = (await app.inject({ method: "GET", url: "/bank/config", headers: as(BOB) })).json().nonce;
    const bob = await app.inject({ method: "POST", url: "/bank/enroll", headers: as(BOB), payload: { provider: "stripe", nonce: bobNonce, enrollment: { sessionId: SESSION_ID } } });
    expect(bob.statusCode).toBe(400);
    st.allow.delete("bob@example.com");
  });

  it("disconnect uses the connection's own provider; another user's id → 404", async () => {
    expect((await app.inject({ method: "DELETE", url: `/bank/connections/${ALICE_CONN}`, headers: as(BOB) })).statusCode).toBe(404);
    const own = await app.inject({ method: "DELETE", url: `/bank/connections/${ALICE_CONN}`, headers: as(ALICE) });
    expect(own.statusCode).toBe(200);
    expect(st.removedWith).toEqual(["stripe"]);
  });

  it("webhook: forged 400, refreshed_transactions queues a sync, disconnected → reauth, duplicate ignored", async () => {
    st.enqueued = [];
    const body = event("financial_connections.account.refreshed_transactions", { id: CARD.id, object: "financial_connections.account" });
    expect((await hook(body, "whsec_attacker")).statusCode).toBe(400);
    expect(st.enqueued).toEqual([]);
    expect((await hook(body)).json()).toMatchObject({ outcome: "sync" });
    expect(st.enqueued).toEqual([ALICE_CONN]);
    expect((await hook(event("financial_connections.account.disconnected", { id: CARD.id, object: "financial_connections.account" }, "evt_2"))).json()).toMatchObject({ outcome: "reauth" });
    expect(st.reauth).toEqual([CARD.id]);
    expect((await hook(event("financial_connections.account.refreshed_transactions", { id: CARD.id, object: "financial_connections.account" }, "evt_dupe"))).json()).toMatchObject({ outcome: "duplicate" });
    // The Teller endpoint has no secret here → 503, never processed with the Stripe secret.
    expect((await app.inject({ method: "POST", url: "/webhooks/teller", headers: { "content-type": "application/json" }, payload: body })).statusCode).toBe(503);
  });
});
