// FABRICATED Stripe Financial Connections-shaped fixtures (field names from
// docs.stripe.com/api/financial_connections, values made up), plus a tiny fake
// Stripe API as a Transport so tests can see every call.
import type { HttpRequest, Transport } from "../../src/lib/bank/types.js";

export const CUSTOMER = "cus_FakeAlice001";
export const SESSION_ID = "fcsess_Fake001";
const day = (n: number) => Math.floor((Date.now() - n * 86_400_000) / 1000);

export const fcAccount = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  object: "financial_connections.account",
  account_holder: { type: "customer", customer: CUSTOMER },
  balance: { as_of: day(0), cash: { available: { usd: 120000 } }, current: { usd: 125000 }, type: "cash" },
  category: "cash",
  subcategory: "checking",
  display_name: "Total Checking",
  institution_name: "Chase",
  last4: "0099",
  livemode: false,
  permissions: ["transactions", "balances"],
  status: "active",
  subscriptions: [],
  supported_payment_method_types: ["us_bank_account"],
  transaction_refresh: null,
  ...extra,
});

export const CARD = fcAccount("fca_FakeCard01", {
  category: "credit",
  subcategory: "credit_card",
  display_name: "Freedom Unlimited",
  last4: "4242",
  balance: { as_of: day(0), credit: { used: { usd: 8646 } }, current: { usd: -8646 }, type: "credit" },
});
export const CHECKING = fcAccount("fca_FakeChk001");
export const INVEST = fcAccount("fca_FakeInv001", { category: "investment", subcategory: "other", display_name: "Brokerage", last4: "7777" });

export const SESSION = {
  id: SESSION_ID,
  object: "financial_connections.session",
  account_holder: { type: "customer", customer: CUSTOMER },
  accounts: { object: "list", data: [CARD, CHECKING, INVEST], has_more: false, url: "/v1/financial_connections/accounts" },
  client_secret: "fcsess_client_secret_FakeSecret",
  livemode: false,
  permissions: ["transactions", "balances"],
};

export const fcTxn = (id: string, account: string, amount: number, daysAgo: number, description: string, status = "posted", refresh = "fctxnref_Fake001") => ({
  id,
  object: "financial_connections.transaction",
  account,
  amount,
  currency: "usd",
  description,
  livemode: false,
  status,
  status_transitions: { posted_at: status === "posted" ? day(daysAgo) : null, void_at: status === "void" ? day(daysAgo) : null },
  transacted_at: day(daysAgo),
  transaction_refresh: refresh,
  updated: day(daysAgo),
});

export const CARD_TXNS = [
  fcTxn("fctxn_Fake101", CARD.id, -8646, 2, "STARBUCKS #01234 SEATTLE WA"),
  fcTxn("fctxn_Fake102", CARD.id, -1999, 1, "NETFLIX.COM"),
  fcTxn("fctxn_Fake103", CARD.id, 5000, 1, "PAYMENT THANK YOU"),
  fcTxn("fctxn_Fake104", CARD.id, -450, 0, "UBER PENDING", "pending"),
];

/** Finishes a pending balance refresh on the fake: new balance (minor units, Stripe sign), as of now. */
export function completeBalanceRefresh(state: ReturnType<typeof fakeStripe>["state"], id: string, currentMinor: number) {
  const a = state.accounts.get(id)!;
  const now = Math.floor(Date.now() / 1000);
  a.balance = { as_of: now, current: { usd: currentMinor }, type: a.category === "credit" ? "credit" : "cash" };
  a.balance_refresh = { last_attempted_at: now, next_refresh_available_at: now, status: "succeeded" };
}

/** A mutable fake of the Stripe API. */
export function fakeStripe() {
  const calls: HttpRequest[] = [];
  const state = {
    accounts: new Map<string, Record<string, unknown>>([CARD, CHECKING, INVEST].map((a) => [a.id, { ...a }])),
    txns: [...CARD_TXNS] as Array<Record<string, unknown>>,
    session: SESSION as Record<string, unknown>,
    customersCreated: 0,
    balanceRefreshes: [] as string[],
  };
  const ok = (body: unknown) => ({ status: 200, body: JSON.stringify(body) });
  const transport: Transport = async (req) => {
    calls.push(req);
    const u = new URL(req.url);
    const path = u.pathname;
    const m = /^\/v1\/financial_connections\/accounts\/([^/]+)(?:\/(\w+))?$/.exec(path);
    if (req.method === "POST" && path === "/v1/customers") {
      state.customersCreated++;
      return ok({ id: CUSTOMER, object: "customer" });
    }
    if (req.method === "POST" && path === "/v1/financial_connections/sessions") return ok({ ...state.session, accounts: { object: "list", data: [], has_more: false } });
    if (req.method === "GET" && path.startsWith("/v1/financial_connections/sessions/")) {
      return path.endsWith(String(state.session.id)) ? ok(state.session) : { status: 404, body: JSON.stringify({ error: { code: "resource_missing" } }) };
    }
    if (m) {
      const a = state.accounts.get(m[1]);
      if (!a) return { status: 404, body: JSON.stringify({ error: { code: "resource_missing" } }) };
      if (req.method === "GET" && !m[2]) return ok(a);
      if (m[2] === "subscribe") {
        a.subscriptions = ["transactions"];
        a.transaction_refresh = { id: "fctxnref_Fake001", last_attempted_at: day(0), next_refresh_available_at: null, status: "succeeded" };
        return ok(a);
      }
      if (m[2] === "unsubscribe") {
        a.subscriptions = [];
        return ok(a);
      }
      if (m[2] === "refresh") {
        if (a.status !== "active") return { status: 400, body: JSON.stringify({ error: { code: "account_inactive" } }) };
        state.balanceRefreshes.push(m[1]);
        a.balance_refresh = { last_attempted_at: day(0), next_refresh_available_at: null, status: "pending" };
        return ok(a);
      }
      if (m[2] === "disconnect") {
        a.status = "disconnected";
        return ok(a);
      }
    }
    if (req.method === "GET" && path === "/v1/financial_connections/transactions") {
      const acct = u.searchParams.get("account");
      const after = u.searchParams.get("transaction_refresh[after]");
      const rows = state.txns.filter((t) => t.account === acct && (!after || String(t.transaction_refresh) > after));
      return ok({ object: "list", data: rows, has_more: false, url: path });
    }
    return { status: 400, body: JSON.stringify({ error: { code: "unexpected_call" } }) };
  };
  return { calls, state, transport };
}
