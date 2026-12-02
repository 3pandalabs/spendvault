// Provider-neutral bank linking. Pure module (no env/db).
//
// One BankProvider per aggregator (Teller, Stripe Financial Connections; Plaid
// could be added behind the same interface). Everything the rest of
// the app sees is normalized here, so lib/bank/db.ts never branches on the
// provider's JSON.

export type BankProviderName = "teller" | "plaid" | "stripe";

/** What the browser widget (Teller Connect / Plaid Link) hands back, after validation. */
export type Enrollment = {
  /** Secret. Encrypted with DATA_KEY before it is stored; never logged or returned. */
  accessToken: string;
  /** Teller enrollment id / Plaid item id: what webhooks refer to. */
  itemId: string;
  providerUserId: string | null;
  institutionName: string | null;
};

export type BankAccount = {
  id: string; // provider account id
  itemId: string;
  institutionId: string | null;
  institutionName: string | null;
  name: string;
  /** Our accounts.kind: credit_card | bank | investment (balance only: never subscribed to or synced for transactions). */
  kind: "credit_card" | "bank" | "investment";
  last4: string;
  /** The provider's own sub-type, lowercase ("checking", "savings", ...). Null/undefined = unknown. */
  subtype?: string | null;
  currency: string;
  open: boolean;
  /**
   * The balance the provider already has (free to read), major units, PROVIDER sign:
   * > 0 = money owed to the holder, < 0 = owed by them (card debt). Undefined/null = none.
   */
  balance?: { current: number; currency: string; asOf: string } | null;
  /** State of the latest paid balance refresh, when the provider has one. */
  balanceRefresh?: { status: string; nextAvailableAt: string | null } | null;
};

/** What a paid balance refresh did per provider account. */
export type BalanceRefreshOutcome = { accountId: string; outcome: "started" | "pending" | "unavailable" | "inactive" | "failed" };

export type BankTxn = {
  id: string; // provider transaction id
  accountId: string; // provider account id
  postedOn: string; // YYYY-MM-DD
  description: string;
  /** Counterparty / merchant name when the provider has one. */
  merchant: string | null;
  amount: number; // > 0, major units
  direction: "debit" | "credit";
  /** Provider category, passed to categoryFromHint (never beats a user rule). */
  categoryHint: string | null;
  pending: boolean;
};

export type SyncResult = {
  /** Transactions in the window, posted and pending (0012: `pending` flagged; db.ts stores them and updates the same row when it posts). */
  transactions: BankTxn[];
  /** Provider ids explicitly removed (Plaid `removed`); empty for Teller. */
  removedIds: string[];
  /**
   * When set, the provider returned EVERY posted transaction of these accounts
   * between start and end, so a stored bank row in that window that is missing
   * now was removed at the bank (Teller re-issues ids for some pending→posted
   * changes). db.ts deletes those.
   */
  completeWindow: { start: string; end: string; accountIds: string[] } | null;
  nextCursor: string;
};

export type WebhookEvent = {
  id: string;
  type: string;
  /** Enrollment / item the event is about, when it has one. */
  itemId: string | null;
  /** What we do with it. */
  action: "sync" | "reauth" | "balance" | "ignore";
  reason: string | null;
};

export type ProviderErrorKind = "reauth" | "gone" | "rate_limited" | "unavailable" | "unauthorized" | "bad_request" | "other";

/** A provider HTTP failure. `code` is the provider's error code (never contains the token). */
export class BankProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    readonly status: number,
    readonly code: string | null,
  ) {
    super(`bank provider error ${status}${code ? ` ${code}` : ""}`);
    this.name = "BankProviderError";
  }
}

export interface BankProvider {
  readonly name: BankProviderName;
  /** Validates the widget's success payload (and its signature when the provider signs it). Throws on anything off. */
  /** accountHolder = the caller's provider-side holder id (Stripe customer), when the provider binds sessions to one. */
  exchangeEnrollment(payload: unknown, ctx: { nonce: string | null; accountHolder?: string | null }): Promise<Enrollment>;
  listAccounts(accessToken: string): Promise<BankAccount[]>;
  /** Transactions since `cursor` (null = first sync). `today` is UTC YYYY-MM-DD. */
  syncTransactions(accessToken: string, cursor: string | null, today: string, accounts?: BankAccount[]): Promise<SyncResult>;
  /** Verifies a webhook against the RAW body. Null = forged, stale or malformed. */
  verifyWebhook(rawBody: string, headers: Record<string, string | string[] | undefined>, nowSeconds?: number): WebhookEvent | null;
  /** Revokes our access at the provider (stops billing). */
  revoke(accessToken: string): Promise<void>;
  /**
   * Optional (Stripe FC): asks the provider for a fresh balance on these provider account ids.
   * PAID per account (~$0.10 on Stripe): callers must rate-limit (lib/bank/db.ts claims first).
   * The result arrives later (webhook / re-read via listAccounts).
   */
  refreshBalances?(accessToken: string, accountIds: string[]): Promise<BalanceRefreshOutcome[]>;
  /**
   * Optional (Stripe FC): accounts the user linked in the original session that the token
   * doesn't carry yet (e.g. investment accounts dropped before 0009). Free. Returns the new
   * token, or null when nothing changed.
   */
  adoptLinkedAccounts?(accessToken: string, itemId: string, accountHolder: string | null): Promise<string | null>;
}

/** Minimal HTTP transport so providers stay testable (lib/bank/transport.ts is the mTLS one). */
export type HttpRequest = { method: "GET" | "POST" | "DELETE"; url: string; headers: Record<string, string>; body?: string };
export type HttpResponse = { status: number; body: string };
export type Transport = (req: HttpRequest) => Promise<HttpResponse>;
