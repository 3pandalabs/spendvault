// Stripe Financial Connections (data only: transactions + balances, no payments)
// behind the BankProvider interface. Pure module: no env/db; lib/bank/config.ts
// passes the key and a fetch transport in.
//
// Built from Stripe's docs, checked 2026-11-28
// (docs.stripe.com/financial-connections/other-data-powered-products,
// /financial-connections/transactions, /financial-connections/webhooks,
// /api/financial_connections/*):
// - POST /v1/financial_connections/sessions with account_holder[type]=customer +
//   account_holder[customer] (no account-less option is documented) and
//   permissions[]. The browser runs stripe.collectFinancialConnectionsAccounts
//   ({ clientSecret }) and gets { financialConnectionsSession: { id, accounts } }.
//   We only trust the session id: the server re-reads it and checks it belongs to
//   the caller's Stripe customer.
// - Up to 180 days of transactions. POST /accounts/:id/subscribe features[]=transactions
//   starts the first refresh and then daily ones; financial_connections.account.
//   refreshed_transactions fires when one finishes. GET /v1/financial_connections/
//   transactions?account=&transaction_refresh[after]=<refresh id> lists what is new
//   or changed since that refresh (our per-account cursor).
// - Billing stops with POST /accounts/:id/unsubscribe features[]=transactions; we
//   also POST /accounts/:id/disconnect (the docs don't say disconnect alone ends
//   the subscription, so revoke does both).
// - amount is in minor units; the docs' example (-1000 "Rocket Rides") implies
//   negative = money out. AMOUNT_SIGN below is the one place to flip it.
// There is no per-connection secret: the "access token" we store (encrypted, like
// Teller's) is just "fc:<account id>,<account id>", which the API key unlocks.
import { z } from "zod";
import { keyAllowed, verifyStripeSignature } from "../billing/stripeEvents.js";
import { BankProviderError, type BankAccount, type BankProvider, type BankTxn, type Enrollment, type ProviderErrorKind, type SyncResult, type Transport, type WebhookEvent } from "./types.js";

export const STRIPE_API = "https://api.stripe.com";
export const STRIPE_JS = "https://js.stripe.com/v3";
export const FC_PERMISSIONS = ["transactions", "balances"] as const;
export const PAGE_SIZE = 100;
export const MAX_PAGES = 50;
/** -1: a negative Stripe amount is a debit (see header). */
export const AMOUNT_SIGN = -1 as const;
const ZERO_DECIMAL = new Set(["JPY", "KRW", "VND", "CLP", "ISK", "UGX", "XAF", "XOF"]);

export type StripeFcConfig = {
  secretKey: string;
  webhookSecret: string;
  transport: Transport;
  baseUrl?: string;
};

/** Secret key sk_/rk_test_ (live only with allowLive); publishable pk_test_ (pk_live_ only with allowLive). */
export function fcKeysAllowed(secretKey: string, publishableKey: string, allowLive: boolean): boolean {
  if (!keyAllowed(secretKey, allowLive)) return false;
  const pkOk = /^pk_test_/.test(publishableKey) || (allowLive && /^pk_live_/.test(publishableKey));
  if (!pkOk) return false;
  // Never mix modes.
  return /_test_/.test(secretKey) === /_test_/.test(publishableKey);
}

// ---------------------------------------------------------------- parsing (exported for tests)

const idRe = (prefix: string) => new RegExp(`^${prefix}_[A-Za-z0-9]{1,120}$`);
const fcaRe = idRe("fca");
const TOKEN_PREFIX = "fc:";

export const tokenFor = (accountIds: string[]) => `${TOKEN_PREFIX}${accountIds.join(",")}`;
export function accountIdsOf(token: string): string[] {
  if (!token.startsWith(TOKEN_PREFIX)) throw new BankProviderError("bad_request", 400, "invalid_token");
  const ids = token.slice(TOKEN_PREFIX.length).split(",").filter(Boolean);
  if (!ids.length || ids.some((i) => !fcaRe.test(i))) throw new BankProviderError("bad_request", 400, "invalid_token");
  return ids;
}

const refreshShape = z.object({ id: z.string().max(140), status: z.string().max(20) }).passthrough().nullish();

const fcAccount = z
  .object({
    id: z.string().regex(fcaRe),
    object: z.literal("financial_connections.account").optional(),
    category: z.string().max(40),
    subcategory: z.string().max(60).nullish(),
    display_name: z.string().max(300).nullish(),
    institution_name: z.string().max(200).nullish(),
    last4: z.string().max(8).nullish(),
    status: z.string().max(20),
    livemode: z.boolean().optional(),
    permissions: z.array(z.string().max(40)).nullish(),
    subscriptions: z.array(z.string().max(40)).nullish(),
    transaction_refresh: refreshShape,
    balance: z
      .object({ current: z.record(z.number()).nullish() })
      .passthrough()
      .nullish(),
  })
  .passthrough();
export type FcAccount = z.infer<typeof fcAccount>;

const fcTxn = z
  .object({
    id: z.string().regex(idRe("fctxn")),
    account: z.string().regex(fcaRe),
    amount: z.number().int(),
    currency: z.string().min(3).max(8),
    description: z.string().max(1000).nullish(),
    status: z.string().max(20),
    transacted_at: z.number().int().positive(),
    status_transitions: z.object({ posted_at: z.number().int().nullish(), void_at: z.number().int().nullish() }).passthrough().nullish(),
  })
  .passthrough();

const sessionShape = z
  .object({
    id: z.string().regex(idRe("fcsess")),
    client_secret: z.string().max(400).nullish(),
    account_holder: z.object({ type: z.string(), customer: z.string().max(140).nullish() }).passthrough().nullish(),
    accounts: z.object({ data: z.array(z.unknown()).max(50) }).passthrough(),
  })
  .passthrough();

export function parseFcAccount(raw: unknown): (BankAccount & { subscribed: boolean; refreshId: string | null; refreshStatus: string | null }) | null {
  const r = fcAccount.safeParse(raw);
  if (!r.success) return null;
  const a = r.data;
  // Cash (checking/savings) and credit only: investment / other accounts carry no spend.
  if (a.category !== "cash" && a.category !== "credit") return null;
  const kind = a.category === "credit" ? "credit_card" : "bank";
  const currencies = Object.keys(a.balance?.current ?? {});
  return {
    id: a.id,
    // Webhooks name the account, not the session: db.ts resolves account ids too.
    itemId: a.id,
    institutionId: null,
    institutionName: a.institution_name?.trim() || null,
    name: (a.display_name ?? "").trim() || (kind === "credit_card" ? "Credit card" : "Bank account"),
    kind,
    last4: (a.last4 ?? "").replace(/\D/g, "").slice(-4),
    currency: (currencies[0] || "usd").toUpperCase(),
    open: a.status === "active",
    subscribed: (a.subscriptions ?? []).includes("transactions"),
    refreshId: a.transaction_refresh?.id ?? null,
    refreshStatus: a.transaction_refresh?.status ?? null,
  };
}

export type ParsedFcTxn = BankTxn & { void: boolean };

export function parseFcTransaction(raw: unknown): ParsedFcTxn | null {
  const r = fcTxn.safeParse(raw);
  if (!r.success) return null;
  const t = r.data;
  if (t.amount === 0) return null;
  const currency = t.currency.toUpperCase();
  const major = ZERO_DECIMAL.has(currency) ? t.amount : t.amount / 100;
  const signed = major * -AMOUNT_SIGN; // > 0 = money in
  const description = (t.description ?? "").trim() || "Bank transaction";
  return {
    id: t.id,
    accountId: t.account,
    postedOn: new Date(t.transacted_at * 1000).toISOString().slice(0, 10),
    description: description.slice(0, 500),
    merchant: null,
    amount: Math.round(Math.abs(major) * 100) / 100,
    direction: signed > 0 ? "credit" : "debit",
    categoryHint: null,
    pending: t.status !== "posted",
    void: t.status === "void",
  };
}

/** Status + Stripe error code → what it means for the connection. */
export function classifyStripeError(status: number, code: string | null): ProviderErrorKind {
  if (code === "account_inactive" || code === "account_disconnected") return "reauth";
  if (status === 401 || status === 403) return "unauthorized";
  if (status === 404) return "gone";
  if (status === 429) return "rate_limited";
  if (status === 400 || status === 402 || status === 409) return "bad_request";
  if (status >= 500) return "unavailable";
  return "other";
}

function errorCodeOf(body: string): string | null {
  try {
    const c = (JSON.parse(body) as { error?: { code?: unknown } })?.error?.code;
    return typeof c === "string" ? c.slice(0, 120) : null;
  } catch {
    return null;
  }
}

/** Per-account cursor: { "<fca id>": "<last transaction refresh id we listed after>" }. */
export function parseCursor(cursor: string | null): Record<string, string> {
  if (!cursor) return {};
  try {
    const v = JSON.parse(cursor) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === "string" && fcaRe.test(e[0])));
  } catch {
    return {};
  }
}

// ---------------------------------------------------------------- webhook events (exported for tests)

const eventShape = z.object({
  id: z.string().min(1).max(128),
  type: z.string().min(1).max(120),
  livemode: z.boolean().optional(),
  data: z.object({ object: z.object({ id: z.string().max(140), object: z.string().max(80).optional() }).passthrough() }).passthrough(),
});

const SYNC_EVENTS = new Set(["financial_connections.account.refreshed_transactions", "financial_connections.account.reactivated"]);
const REAUTH_EVENTS = new Set(["financial_connections.account.disconnected", "financial_connections.account.deactivated"]);

export function stripeFcEventFrom(rawBody: string): WebhookEvent | null {
  let json: unknown;
  try {
    json = JSON.parse(rawBody);
  } catch {
    return null;
  }
  const r = eventShape.safeParse(json);
  if (!r.success) return null;
  const { id, type, data } = r.data;
  const obj = data.object;
  const isAccount = obj.object === "financial_connections.account" && fcaRe.test(obj.id);
  const itemId = isAccount ? obj.id : null;
  const action = itemId && SYNC_EVENTS.has(type) ? "sync" : itemId && REAUTH_EVENTS.has(type) ? "reauth" : "ignore";
  return { id, type, itemId, action, reason: action === "reauth" ? type.split(".").pop()! : null };
}

// ---------------------------------------------------------------- the provider

export type LinkSession = { sessionId: string; clientSecret: string; customerId: string };

export type StripeFcProvider = BankProvider & {
  /** Creates the Stripe customer when the user has none (FC needs an account holder), then an FC session. */
  createLinkSession(holder: { userId: string; customerId: string | null }): Promise<LinkSession>;
};

const form = (pairs: Array<[string, string]>) => {
  const p = new URLSearchParams();
  for (const [k, v] of pairs) p.append(k, v);
  return p.toString();
};

export function createStripeFcProvider(cfg: StripeFcConfig): StripeFcProvider {
  const base = cfg.baseUrl ?? STRIPE_API;

  async function call(method: "GET" | "POST", path: string, body?: Array<[string, string]>): Promise<unknown> {
    const res = await cfg.transport({
      method,
      url: `${base}${path}`,
      headers: {
        authorization: `Bearer ${cfg.secretKey}`,
        accept: "application/json",
        ...(body ? { "content-type": "application/x-www-form-urlencoded" } : {}),
      },
      ...(body ? { body: form(body) } : {}),
    });
    if (res.status < 200 || res.status >= 300) {
      const code = errorCodeOf(res.body);
      throw new BankProviderError(classifyStripeError(res.status, code), res.status, code);
    }
    try {
      return res.body ? JSON.parse(res.body) : null;
    } catch {
      throw new BankProviderError("other", res.status, "invalid_json");
    }
  }

  const getAccount = async (id: string) => {
    const a = parseFcAccount(await call("GET", `/v1/financial_connections/accounts/${encodeURIComponent(id)}`));
    return a;
  };

  async function fullAccounts(token: string) {
    const out: NonNullable<ReturnType<typeof parseFcAccount>>[] = [];
    for (const id of accountIdsOf(token)) {
      try {
        const a = await getAccount(id);
        if (a) out.push(a);
      } catch (err) {
        if (err instanceof BankProviderError && err.kind === "gone") continue;
        throw err;
      }
    }
    return out;
  }

  return {
    name: "stripe",

    async createLinkSession(holder) {
      let customerId = holder.customerId;
      if (!customerId) {
        // The one Stripe object we create from code: FC requires an account holder.
        const c = (await call("POST", "/v1/customers", [
          ["metadata[app]", "spendvault"],
          ["metadata[user_id]", holder.userId],
          ["metadata[purpose]", "bank_linking"],
        ])) as { id?: unknown };
        if (typeof c?.id !== "string" || !/^cus_[A-Za-z0-9]+$/.test(c.id)) throw new BankProviderError("other", 200, "unexpected_shape");
        customerId = c.id;
      }
      const s = sessionShape.safeParse(
        await call("POST", "/v1/financial_connections/sessions", [
          ["account_holder[type]", "customer"],
          ["account_holder[customer]", customerId],
          ...FC_PERMISSIONS.map((p): [string, string] => ["permissions[]", p]),
        ]),
      );
      if (!s.success || !s.data.client_secret) throw new BankProviderError("other", 200, "unexpected_shape");
      return { sessionId: s.data.id, clientSecret: s.data.client_secret, customerId };
    },

    async exchangeEnrollment(payload, ctx): Promise<Enrollment> {
      const p = z.object({ sessionId: z.string().regex(idRe("fcsess")) }).strict().safeParse(payload);
      if (!p.success) throw new BankProviderError("bad_request", 400, "invalid_enrollment");
      if (!ctx.accountHolder) throw new BankProviderError("bad_request", 400, "no_account_holder");
      let raw: unknown;
      try {
        raw = await call("GET", `/v1/financial_connections/sessions/${encodeURIComponent(p.data.sessionId)}`);
      } catch (err) {
        if (err instanceof BankProviderError && err.kind === "gone") throw new BankProviderError("bad_request", 400, "unknown_session");
        throw err;
      }
      const s = sessionShape.safeParse(raw);
      if (!s.success) throw new BankProviderError("other", 200, "unexpected_shape");
      // Binds the session to THIS user: it must be for their Stripe customer.
      if (s.data.account_holder?.type !== "customer" || s.data.account_holder.customer !== ctx.accountHolder) {
        throw new BankProviderError("bad_request", 400, "session_not_yours");
      }
      const accounts = s.data.accounts.data.map(parseFcAccount).filter((a): a is NonNullable<typeof a> => a !== null);
      if (!accounts.length) throw new BankProviderError("bad_request", 400, "no_accounts");
      return { accessToken: tokenFor(accounts.map((a) => a.id)), itemId: s.data.id, providerUserId: ctx.accountHolder, institutionName: accounts[0].institutionName };
    },

    async listAccounts(token) {
      return (await fullAccounts(token)).map(({ subscribed: _s, refreshId: _r, refreshStatus: _st, ...a }) => a);
    },

    async syncTransactions(token, cursor): Promise<SyncResult> {
      const accounts = await fullAccounts(token);
      const active = accounts.filter((a) => a.open);
      if (accounts.length && !active.length) throw new BankProviderError("reauth", 200, "account_disconnected");
      const cur = parseCursor(cursor);
      const next: Record<string, string> = { ...cur };
      const out: BankTxn[] = [];
      const removedIds: string[] = [];
      for (const a of active) {
        if (!a.subscribed) {
          // First sync after linking: subscribing starts the first refresh (and daily ones after);
          // its refreshed_transactions webhook brings us back here.
          await call("POST", `/v1/financial_connections/accounts/${encodeURIComponent(a.id)}/subscribe`, [["features[]", "transactions"]]);
          continue;
        }
        if (a.refreshStatus !== "succeeded" || !a.refreshId) continue;
        if (cur[a.id] === a.refreshId) continue; // nothing new since our last listing
        let startingAfter: string | null = null;
        let pages = 0;
        let complete = false;
        for (;;) {
          const qs = new URLSearchParams({ account: a.id, limit: String(PAGE_SIZE) });
          if (cur[a.id]) qs.set("transaction_refresh[after]", cur[a.id]);
          if (startingAfter) qs.set("starting_after", startingAfter);
          const page = (await call("GET", `/v1/financial_connections/transactions?${qs}`)) as { data?: unknown; has_more?: unknown };
          if (!page || !Array.isArray(page.data)) throw new BankProviderError("other", 200, "unexpected_shape");
          for (const raw of page.data) {
            const t = parseFcTransaction(raw);
            if (!t || t.accountId !== a.id) continue;
            if (t.void) removedIds.push(t.id);
            else if (!t.pending) {
              const { void: _v, ...txn } = t;
              out.push(txn);
            }
          }
          pages++;
          if (page.has_more !== true) {
            complete = true;
            break;
          }
          if (pages >= MAX_PAGES) break;
          const last = page.data[page.data.length - 1] as { id?: unknown };
          if (typeof last?.id !== "string") break;
          startingAfter = last.id;
        }
        // Only move the cursor when we read everything after it.
        if (complete) next[a.id] = a.refreshId;
      }
      return { transactions: out, removedIds, completeWindow: null, nextCursor: JSON.stringify(next) };
    },

    verifyWebhook(rawBody, headers, nowSeconds) {
      const h = headers["stripe-signature"];
      const header = Array.isArray(h) ? h[0] : h;
      if (!cfg.webhookSecret || !verifyStripeSignature(rawBody, header, cfg.webhookSecret, nowSeconds)) return null;
      return stripeFcEventFrom(rawBody);
    },

    async revoke(token) {
      // Unsubscribe first (that is what stops the per-month transactions fee), then disconnect.
      for (const id of accountIdsOf(token)) {
        for (const [path, body] of [
          [`/v1/financial_connections/accounts/${encodeURIComponent(id)}/unsubscribe`, [["features[]", "transactions"]]],
          [`/v1/financial_connections/accounts/${encodeURIComponent(id)}/disconnect`, []],
        ] as Array<[string, Array<[string, string]>]>) {
          try {
            await call("POST", path, body);
          } catch (err) {
            // Already gone / already disconnected: nothing left to stop.
            if (err instanceof BankProviderError && (err.kind === "gone" || err.kind === "bad_request")) continue;
            throw err;
          }
        }
      }
    },
  };
}
