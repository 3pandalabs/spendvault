import { sql } from "drizzle-orm";
import {
  boolean,
  customType,
  date,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

// Source of truth for the DB shape is drizzle/*.sql (hand-written,
// idempotent). Keep this file in sync with it.

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

const id = () => uuid("id").primaryKey().default(sql`gen_random_uuid()`);
const createdAt = () => timestamp("created_at", { withTimezone: true }).notNull().defaultNow();

export const users = pgTable("users", {
  id: id(),
  email: text("email").notNull().unique(),
  passwordHash: text("password_hash").notNull(),
  displayName: text("display_name").notNull(),
  // Local part of the personal forwarding address (<mailbox>+<token>@INBOUND_DOMAIN).
  inboundToken: text("inbound_token").notNull().unique(),
  // DB default stays "INR" (no migration); sign-up sets it explicitly (lib/currency.ts, USD by default).
  baseCurrency: text("base_currency").notNull().default("INR"),
  alertEmails: boolean("alert_emails").notNull().default(true),
  // Delete the encrypted original right after a successful parse.
  deleteOriginals: boolean("delete_originals").notNull().default(true),
  whatsappPhone: text("whatsapp_phone").unique(),
  whatsappLinkCode: text("whatsapp_link_code"),
  whatsappLinkExpiresAt: timestamp("whatsapp_link_expires_at", { withTimezone: true }),
  lastDigestAt: timestamp("last_digest_at", { withTimezone: true }),
  // Overall monthly spending budget (safe-to-spend basis). drizzle/0002_planning.sql.
  monthlyBudget: numeric("monthly_budget", { precision: 14, scale: 2 }),
  // 0003: IANA time zone from the browser ("today" for dues, digests); null = by currency.
  timezone: text("timezone"),
  digestWeekly: boolean("digest_weekly").notNull().default(false),
  digestMonthly: boolean("digest_monthly").notNull().default(true),
  lastWeeklyDigest: text("last_weekly_digest"), // week start YYYY-MM-DD last sent
  lastMonthlyDigest: text("last_monthly_digest"), // YYYY-MM last sent
  // 0004: SpendVault Plus (lib/plan.ts). Only read when BILLING=on.
  plan: text("plan").notNull().default("free"), // free | plus
  planStatus: text("plan_status"), // Stripe subscription status
  planInterval: text("plan_interval"), // month | year
  planRenewsAt: timestamp("plan_renews_at", { withTimezone: true }),
  planCancelAtPeriodEnd: boolean("plan_cancel_at_period_end").notNull().default(false),
  planEventAt: timestamp("plan_event_at", { withTimezone: true }),
  stripeCustomerId: text("stripe_customer_id"),
  stripeSubscriptionId: text("stripe_subscription_id"),
  // 0005: overall monthly budget rollover (see budgets.rollover_*).
  budgetRolloverUnspent: boolean("budget_rollover_unspent").notNull().default(false),
  budgetRolloverOverspend: boolean("budget_rollover_overspend").notNull().default(false),
  budgetRolloverSince: text("budget_rollover_since"),
  // 0006: business mode ("I run a business") + optional business name.
  businessMode: boolean("business_mode").notNull().default(false),
  businessName: text("business_name"),
  // 0013: PennyVault weekly nudge (opt-in) + the week's Monday last claimed.
  pennyvaultNudge: boolean("pennyvault_nudge").notNull().default(false),
  lastPennyvaultNudge: text("last_pennyvault_nudge"),
  // 0015 PennyVault web push (opt-in) + claims: the week's Monday / the local date last pushed.
  pennyvaultPush: boolean("pennyvault_push").notNull().default(false),
  lastPushWeekly: text("last_push_weekly"),
  lastPushStreak: text("last_push_streak"),
  // 0007: Better deals (lib/deals). Hidden = the user turned the feature off; ZIP optional (NULL = nationwide only).
  dealsHidden: boolean("deals_hidden").notNull().default(false),
  dealsZip: text("deals_zip"),
  // 0016: place for `weather` saving rules (rounded to 2 decimals; US only).
  weatherLat: numeric("weather_lat", { precision: 5, scale: 2 }),
  weatherLon: numeric("weather_lon", { precision: 6, scale: 2 }),
  weatherPlace: text("weather_place"),
  // 0017: budget month start (lib/insights/period.ts): calendar | day (month_start_day 1..28) | payday.
  monthStartKind: text("month_start_kind").notNull().default("calendar"),
  monthStartDay: smallint("month_start_day"),
  // 0023 PennyVault reminder timing: last visit (POST /pennyvault/active) + local date of the last daily reminder push.
  lastActiveAt: timestamp("last_active_at", { withTimezone: true }),
  lastPushReminder: text("last_push_reminder"),
  // 0024 PennyVault safety settings (insights/savingRules.ts applyWeeklyCap / skippedReason) + payday split.
  weeklyMoveCap: numeric("weekly_move_cap", { precision: 14, scale: 2 }),
  rulesPaused: boolean("rules_paused").notNull().default(false),
  rulesPauseRanges: jsonb("rules_pause_ranges").$type<Array<{ from: string; to: string | null }>>().notNull().default([]),
  lowBalanceFloor: numeric("low_balance_floor", { precision: 14, scale: 2 }),
  floorAccountId: uuid("floor_account_id").references((): AnyPgColumn => accounts.id, { onDelete: "set null" }),
  paydaySplit: jsonb("payday_split").$type<Array<{ goalId: string; pct: number | null; amount: number | null }>>().notNull().default([]),
  // 0026: card utilization alert threshold in percent (1..100); null = utilization + closing-soon alerts off.
  cardUtilThreshold: smallint("card_util_threshold").default(30),
  deletedAt: timestamp("deleted_at", { withTimezone: true }),
  createdAt: createdAt(),
});

export const sessions = pgTable("sessions", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  refreshTokenHash: text("refresh_token_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  createdAt: createdAt(),
});

export const passwordResetTokens = pgTable("password_reset_tokens", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  usedAt: timestamp("used_at", { withTimezone: true }),
  createdAt: createdAt(),
});

// Gmail (and Outlook) send a confirmation mail to a new forwarding address.
// The inbound pipeline captures it so the setup wizard can show the code.
export const forwardingConfirmations = pgTable("forwarding_confirmations", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  provider: text("provider").notNull(), // gmail | outlook | other
  forwardFrom: text("forward_from"), // the user's mailbox that asked to forward
  code: text("code"),
  confirmUrl: text("confirm_url"),
  createdAt: createdAt(),
});

// One card or bank account. Created on the fly when a document names one.
export const accounts = pgTable(
  "accounts",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    institution: text("institution").notNull(), // registry key, e.g. "hdfc", or "unknown"
    kind: text("kind").notNull(), // credit_card | bank | cash | investment (0009, linked only: balance, no transactions) | unknown
    last4: text("last4").notNull().default(""),
    label: text("label"),
    currency: text("currency").notNull().default("INR"),
    // Latest statement closing balance counts toward net worth (0002).
    includeInNetWorth: boolean("include_in_net_worth").notNull().default(true),
    // 0008 bank linking: the connection and provider account this row is synced from (null = statements only).
    bankConnectionId: uuid("bank_connection_id"),
    providerAccountId: text("provider_account_id"),
    // 0009: provider institution name (banks outside lib/institutions.ts) + the linked balance.
    institutionName: text("institution_name"),
    /** Provider sign convention: > 0 = money owed TO the holder; a card with debt is < 0. */
    balance: numeric("balance", { precision: 14, scale: 2 }),
    balanceAsOf: timestamp("balance_as_of", { withTimezone: true }),
    balanceRefreshStatus: text("balance_refresh_status"),
    /** Last PAID refresh we asked the provider for (weekly sweep + manual button): the cost guard. */
    balanceRequestedAt: timestamp("balance_requested_at", { withTimezone: true }),
    // 0010: the provider's sub-type for linked accounts ("checking", "savings", ...); null = unknown.
    subtype: text("subtype"),
    // 0026: purchase APR the user typed in for this card (percent, e.g. 24.99); null = not set.
    apr: numeric("apr", { precision: 5, scale: 2 }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("accounts_user_inst_kind_last4").on(t.userId, t.institution, t.kind, t.last4)],
);

// Saved PDF passwords, AES-256-GCM encrypted (lib/crypto.ts). Never returned.
export const pdfPasswords = pgTable("pdf_passwords", {
  id: id(),
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  institution: text("institution"), // null = try for any bank
  label: text("label").notNull(),
  secretEnc: bytea("secret_enc").notNull(),
  lastUsedAt: timestamp("last_used_at", { withTimezone: true }),
  createdAt: createdAt(),
});

// pending_extraction: receipts only (stored, waiting for AI extraction or a manual total).
export const DOCUMENT_STATUSES = ["received", "processing", "parsed", "needs_password", "failed", "ignored", "pending_extraction"] as const;
export type DocumentStatus = (typeof DOCUMENT_STATUSES)[number];
export const DOCUMENT_SOURCES = ["email", "upload", "share", "whatsapp"] as const;
export type DocumentSource = (typeof DOCUMENT_SOURCES)[number];

export const documents = pgTable(
  "documents",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    source: text("source").$type<DocumentSource>().notNull(),
    // statement (PDF/CSV/XLSX) | alert (a per-transaction email body) | receipt | unknown
    kind: text("kind").notNull().default("unknown"),
    status: text("status").$type<DocumentStatus>().notNull().default("received"),
    filename: text("filename"),
    mimeType: text("mime_type").notNull(),
    // Encrypted original. Nulled after a successful parse when the user has
    // deleteOriginals on. Email-body alerts store the text body here.
    contentEnc: bytea("content_enc"),
    sha256: text("sha256").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    emailFrom: text("email_from"),
    emailSubject: text("email_subject"),
    institution: text("institution"),
    accountId: uuid("account_id").references(() => accounts.id, { onDelete: "set null" }),
    periodStart: date("period_start"),
    periodEnd: date("period_end"),
    // From the statement itself ("total amount due" / closing balance).
    statementTotal: numeric("statement_total", { precision: 14, scale: 2 }),
    // Sum of the debits we extracted for the period, for reconciliation.
    extractedDebits: numeric("extracted_debits", { precision: 14, scale: 2 }),
    reconciled: boolean("reconciled"),
    // 0002: both ends of the statement and the signed gap (lib/ingest/reconcile.ts).
    openingBalance: numeric("opening_balance", { precision: 14, scale: 2 }),
    closingBalance: numeric("closing_balance", { precision: 14, scale: 2 }),
    extractedCredits: numeric("extracted_credits", { precision: 14, scale: 2 }),
    reconcileDiff: numeric("reconcile_diff", { precision: 14, scale: 2 }),
    // 0003: card statements: payment due date, minimum due, credit limit.
    dueDate: date("due_date"),
    minimumDue: numeric("minimum_due", { precision: 14, scale: 2 }),
    creditLimit: numeric("credit_limit", { precision: 14, scale: 2 }),
    // 0026: purchase APR printed on a card statement (percent), rules parser only.
    purchaseApr: numeric("purchase_apr", { precision: 5, scale: 2 }),
    txnCount: integer("txn_count").notNull().default(0),
    parser: text("parser"), // e.g. "rules:statement", "llm", "csv", "rules:alert"
    error: text("error"),
    whatsappFrom: text("whatsapp_from"),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("documents_user_sha").on(t.userId, t.sha256), index("documents_user_created").on(t.userId, t.createdAt)],
);

export const transactions = pgTable(
  "transactions",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    accountId: uuid("account_id").references(() => accounts.id, { onDelete: "set null" }),
    documentId: uuid("document_id").references(() => documents.id, { onDelete: "set null" }),
    postedOn: date("posted_on").notNull(),
    descriptionRaw: text("description_raw").notNull(),
    merchant: text("merchant").notNull(), // normalized display name
    category: text("category").notNull(), // lib/categories.ts key
    // Always positive. direction says which way the money moved.
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
    direction: text("direction").notNull(), // debit | credit
    currency: text("currency").notNull().default("INR"),
    sourceKind: text("source_kind").notNull(), // statement | alert | csv | manual (0005, typed in by the user) | bank (0008, lib/bank)
    fingerprint: text("fingerprint").notNull(),
    // An alert transaction later matched by a statement line points here and is
    // excluded from every total (WHERE superseded_by IS NULL).
    supersededBy: uuid("superseded_by"),
    // The user set the category by hand; recategorization never overrides it.
    categoryLocked: boolean("category_locked").notNull().default(false),
    // 0003: user tags (incl. tax tags, lib/tax.ts) and a free-text note.
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    note: text("note"),
    // 0006 business mode: business | personal | split | null (unmarked); pct 1..99 for split;
    // schedule_c_line = override key (lib/business/scheduleC.ts) or 'none'.
    bizUse: text("biz_use"),
    bizPct: smallint("biz_pct"),
    scheduleCLine: text("schedule_c_line"),
    // 0008: the provider's transaction id for source_kind = 'bank' rows (unique per user when set).
    providerTxnId: text("provider_txn_id"),
    // 0012: a bank row the bank still shows as pending. Listed, but left out of every
    // spend view until it posts (the same row is then updated in place, pending = false).
    pending: boolean("pending").notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("transactions_user_fp").on(t.userId, t.fingerprint),
    index("transactions_user_posted").on(t.userId, t.postedOn),
  ],
);

// Per-user "this merchant is always <category>" overrides.
export const categoryRules = pgTable(
  "category_rules",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    merchant: text("merchant").notNull(), // normalized merchant name, lowercase
    category: text("category").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("category_rules_user_merchant").on(t.userId, t.merchant)],
);

export const ALERT_KINDS = [
  "category_spike",
  "daily_spike",
  "large_new_merchant",
  "price_hike",
  "fee",
  "duplicate",
  "new_subscription",
  "over_budget",
  // 0003
  "card_due",
  "return_window",
  "warranty",
  "refund_missing",
  "trial_converted",
  // A bank's "your statement is ready" mail with no file (lib/ingest/store.ts).
  "statement_ready",
  // A card's annual fee was charged about a year ago and is likely due again soon.
  "annual_fee_due",
  // 0017: a subscription's price rose ≥ max(1 unit, 5%); a recurring merchant charged the same amount twice.
  "subscription_price_up",
  "duplicate_charge",
  // 0026 card batch 2: statement closing soon with high utilization; utilization above the user's
  // threshold; a sign-up bonus deadline a week away with the target not reached.
  "card_closing_soon",
  "card_utilization_high",
  "card_bonus_deadline",
] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

export const alerts = pgTable(
  "alerts",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").$type<AlertKind>().notNull(),
    // Stable key so the hourly sweep never raises the same alert twice,
    // e.g. "category_spike:food_delivery:2026-11".
    dedupeKey: text("dedupe_key").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    category: text("category"),
    merchant: text("merchant"),
    amount: numeric("amount", { precision: 14, scale: 2 }),
    baseline: numeric("baseline", { precision: 14, scale: 2 }),
    periodStart: date("period_start"),
    data: jsonb("data"),
    emailedAt: timestamp("emailed_at", { withTimezone: true }),
    dismissedAt: timestamp("dismissed_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("alerts_user_dedupe").on(t.userId, t.dedupeKey), index("alerts_user_created").on(t.userId, t.createdAt)],
);

// ---------------------------------------------------------------- receipts

export const RECEIPT_STATUSES = ["processing", "pending_extraction", "extracted", "manual", "failed"] as const;
export type ReceiptStatus = (typeof RECEIPT_STATUSES)[number];
export const RECEIPT_MATCH_STATUSES = ["unmatched", "auto", "confirmed"] as const;
export type ReceiptMatchStatus = (typeof RECEIPT_MATCH_STATUSES)[number];

// One receipt per `documents` row (kind = receipt); the encrypted original is
// documents.content_enc. drizzle/0001_receipts.sql.
export const receipts = pgTable(
  "receipts",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    documentId: uuid("document_id").notNull().references(() => documents.id, { onDelete: "cascade" }),
    status: text("status").$type<ReceiptStatus>().notNull().default("processing"),
    merchant: text("merchant"),
    purchasedOn: date("purchased_on"),
    total: numeric("total", { precision: 14, scale: 2 }),
    tax: numeric("tax", { precision: 14, scale: 2 }),
    currency: text("currency").notNull().default("INR"),
    // Line items (+ tax) add up to the total within tolerance.
    itemsReconciled: boolean("items_reconciled"),
    parser: text("parser"), // "llm:receipt" | "manual"
    error: text("error"),
    transactionId: uuid("transaction_id").references(() => transactions.id, { onDelete: "set null" }),
    matchStatus: text("match_status").$type<ReceiptMatchStatus>().notNull().default("unmatched"),
    matchedAt: timestamp("matched_at", { withTimezone: true }),
    // Transactions the user unlinked from this receipt: auto-match skips them.
    rejectedTxnIds: uuid("rejected_txn_ids").array().notNull().default(sql`'{}'::uuid[]`),
    // 0003: return window override in days (null = typical for the merchant, 0 = final sale) + warranty end.
    returnDays: integer("return_days"),
    warrantyUntil: date("warranty_until"),
    // 0018: likely the same purchase as this OLDER receipt (lib/receipts/duplicates.ts); never auto-matched,
    // left out of receipt-based totals. duplicate_kept = the user chose "keep both" (never re-flagged).
    duplicateOf: uuid("duplicate_of").references((): AnyPgColumn => receipts.id, { onDelete: "set null" }),
    duplicateKept: boolean("duplicate_kept").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("receipts_document").on(t.documentId),
    index("receipts_user_created").on(t.userId, t.createdAt),
    index("receipts_user_purchased").on(t.userId, t.purchasedOn),
    index("receipts_duplicate_of").on(t.duplicateOf).where(sql`${t.duplicateOf} IS NOT NULL`),
    uniqueIndex("receipts_transaction").on(t.transactionId).where(sql`${t.transactionId} IS NOT NULL`),
  ],
);

export const receiptItems = pgTable(
  "receipt_items",
  {
    id: id(),
    receiptId: uuid("receipt_id").notNull().references(() => receipts.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    name: text("name").notNull(),
    quantity: numeric("quantity", { precision: 12, scale: 3 }),
    unitPrice: numeric("unit_price", { precision: 14, scale: 2 }),
    lineTotal: numeric("line_total", { precision: 14, scale: 2 }).notNull(),
    category: text("category").notNull(),
    categoryLocked: boolean("category_locked").notNull().default(false),
    tags: text("tags").array().notNull().default(sql`'{}'::text[]`),
    // 0019: generic product name + size of ONE unit from the AI read (lib/receipts/itemKey.ts); null on older rows.
    canonicalName: text("canonical_name"),
    sizeValue: numeric("size_value", { precision: 12, scale: 3 }),
    sizeUnit: text("size_unit"),
    createdAt: createdAt(),
  },
  (t) => [index("receipt_items_receipt").on(t.receiptId, t.position)],
);

// ---------------------------------------------------------------- planning (0002)

// Per-category monthly budgets, in the user's base currency.
export const budgets = pgTable(
  "budgets",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    category: text("category").notNull(),
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
    // 0005: carry unspent (and/or overspent) money into next month, counted from `rolloverSince` (YYYY-MM).
    rolloverUnspent: boolean("rollover_unspent").notNull().default(false),
    rolloverOverspend: boolean("rollover_overspend").notNull().default(false),
    rolloverSince: text("rollover_since"),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("budgets_user_category").on(t.userId, t.category)],
);

export const NET_WORTH_KINDS = ["asset", "liability"] as const;
export type NetWorthKind = (typeof NET_WORTH_KINDS)[number];
export const NET_WORTH_TYPES = ["cash", "investment", "retirement", "property", "vehicle", "loan", "mortgage", "credit_card", "other"] as const;

// Manual assets/liabilities (cash, investments, home, car, loans...).
export const netWorthItems = pgTable(
  "net_worth_items",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").$type<NetWorthKind>().notNull(),
    type: text("type").notNull(),
    name: text("name").notNull(),
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(), // always >= 0; kind says which side
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [index("net_worth_items_user").on(t.userId)],
);

// Shared household (couples). A user is in at most one household.
export const households = pgTable("households", {
  id: id(),
  name: text("name").notNull(),
  createdBy: uuid("created_by").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
});

export const householdMembers = pgTable(
  "household_members",
  {
    householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull().default("member"), // owner | member
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("household_members_user").on(t.userId), index("household_members_household").on(t.householdId)],
);

export const householdInvites = pgTable(
  "household_invites",
  {
    id: id(),
    householdId: uuid("household_id").notNull().references(() => households.id, { onDelete: "cascade" }),
    email: text("email").notNull(), // lowercase
    tokenHash: text("token_hash").notNull(),
    invitedBy: uuid("invited_by").references(() => users.id, { onDelete: "set null" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("household_invites_token").on(t.tokenHash), index("household_invites_household").on(t.householdId)],
);

// ---------------------------------------------------------------- tools (0003)

// A user split of one transaction across categories (parts sum to its amount).
export const transactionSplits = pgTable(
  "transaction_splits",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    transactionId: uuid("transaction_id").notNull().references(() => transactions.id, { onDelete: "cascade" }),
    position: integer("position").notNull(),
    category: text("category").notNull(),
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("transaction_splits_txn").on(t.transactionId, t.position), index("transaction_splits_user").on(t.userId)],
);

// "I returned this": waits for the refund credit (lib/insights/refunds.ts).
export const refundWatches = pgTable(
  "refund_watches",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    transactionId: uuid("transaction_id").references(() => transactions.id, { onDelete: "set null" }),
    receiptId: uuid("receipt_id").references(() => receipts.id, { onDelete: "set null" }),
    merchant: text("merchant").notNull(),
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
    currency: text("currency").notNull(),
    returnedOn: date("returned_on").notNull(),
    refundTransactionId: uuid("refund_transaction_id").references(() => transactions.id, { onDelete: "set null" }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("refund_watches_user").on(t.userId, t.createdAt)],
);

export const savingsGoals = pgTable(
  "savings_goals",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    targetAmount: numeric("target_amount", { precision: 14, scale: 2 }).notNull(),
    targetDate: date("target_date"),
    currency: text("currency").notNull(),
    emoji: text("emoji"), // 0013, ≤ 8 code points
    template: text("template"), // 0013, GOAL_TEMPLATES (insights/goals.ts)
    // 0014 goal account (null label = none): where the user keeps the money. Never fetched or moved.
    accountLabel: text("account_label"),
    accountInstitution: text("account_institution"),
    accountUrl: text("account_url"), // https only
    accountLinkedAccountId: uuid("account_linked_account_id").references(() => accounts.id, { onDelete: "set null" }),
    accountSince: date("account_since"),
    shared: boolean("shared").notNull().default(false), // 0015: visible to the owner's household
    // 0024 goal kinds (insights/goalKinds.ts): standard | maybuy | bill.
    kind: text("kind").notNull().default("standard"),
    item: text("item"), // maybuy, plain text ≤ 120
    decideBy: date("decide_by"), // maybuy
    decision: text("decision"), // maybuy: bought | passed | waiting
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    recurrenceEvery: text("recurrence_every"), // bill: month | quarter | year | days
    recurrenceDays: smallint("recurrence_days"), // bill, every = days: 1..366
    dueDay: smallint("due_day"), // bill, month|quarter|year: 1..31
    dueAnchor: date("due_anchor"), // bill: the first due date
    cycleStartedAt: timestamp("cycle_started_at", { withTimezone: true }), // bill: null = since created
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [index("savings_goals_user").on(t.userId)],
);

export const goalContributions = pgTable(
  "goal_contributions",
  {
    id: id(),
    goalId: uuid("goal_id").notNull().references(() => savingsGoals.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(), // negative = withdrawal
    contributedOn: date("contributed_on").notNull(),
    note: text("note"),
    source: text("source"), // 0011: 'rules' = settled from saving rules; 0014: 'detected' = confirmed detected move; 0015: 'member' = a household member; null = by hand
    contributorId: uuid("contributor_id").references(() => users.id, { onDelete: "set null" }), // 0015, source = 'member'
    settlesGoalId: uuid("settles_goal_id"), // 0027: a 'rules' row moved here by settle `toGoalId` = the goal whose owed it settled (no FK on purpose); null = goal_id
    createdAt: createdAt(),
  },
  (t) => [index("goal_contributions_goal").on(t.goalId, t.contributedOn)],
);

// 0024 bill fund cycles: one row per "I paid it" (history; contributions are never deleted).
export const goalCycles = pgTable(
  "goal_cycles",
  {
    id: id(),
    goalId: uuid("goal_id").notNull().references(() => savingsGoals.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    startedAt: timestamp("started_at", { withTimezone: true }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }).notNull(),
    dueOn: date("due_on").notNull(),
    saved: numeric("saved", { precision: 14, scale: 2 }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("goal_cycles_goal").on(t.goalId, t.endedAt)],
);

// 0011 saving rules: a tally owed to a goal (lib/insights/savingRules.ts). No money moves.
export const savingRules = pgTable(
  "saving_rules",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    goalId: uuid("goal_id").notNull().references(() => savingsGoals.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // SAVING_RULE_KINDS (insights/savingRules.ts)
    match: text("match"),
    category: text("category"),
    minAmount: numeric("min_amount", { precision: 14, scale: 2 }),
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(), // dollars per hit / step / monthly amount, or a percent
    active: boolean("active").notNull().default(true),
    startsOn: date("starts_on").notNull(),
    // 0013
    cadence: text("cadence"), // schedule week|biweek|month; spend_less week|month
    roundTo: integer("round_to"), // round_up 1|2|5
    reverse: boolean("reverse").notNull().default(false), // challenge_52 counting down
    baseline: numeric("baseline", { precision: 14, scale: 2 }), // spend_less; null = automatic
    maxPerDay: smallint("max_per_day"), // 0014 habit: logs per date (1..10)
    condition: text("condition"), // 0016 weather: rain|snow|temp_above|temp_below
    threshold: numeric("threshold", { precision: 6, scale: 2 }), // 0016 weather temp: °F
    multiplier: smallint("multiplier"), // 0024 round_up: 1..10 (null = 1)
    pausedRanges: jsonb("paused_ranges").$type<Array<{ from: string; to: string | null }>>().notNull().default([]), // 0024
    createdAt: createdAt(),
  },
  (t) => [index("saving_rules_user").on(t.userId)],
);

// 0016 one observed day per rounded point (NWS observations; shared, no user id).
export const weatherDays = pgTable(
  "weather_days",
  {
    id: id(),
    lat2: numeric("lat2", { precision: 5, scale: 2 }).notNull(),
    lon2: numeric("lon2", { precision: 6, scale: 2 }).notNull(),
    date: date("date").notNull(),
    precipMm: numeric("precip_mm", { precision: 7, scale: 2 }),
    snowMm: numeric("snow_mm", { precision: 7, scale: 2 }),
    tmaxC: numeric("tmax_c", { precision: 5, scale: 2 }),
    tminC: numeric("tmin_c", { precision: 5, scale: 2 }),
    conditions: text("conditions"),
    fetchedAt: timestamp("fetched_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("weather_days_point_date").on(t.lat2, t.lon2, t.date)],
);

// 0014 habit rules: one row per "I did it" tap.
export const savingRuleLogs = pgTable(
  "saving_rule_logs",
  {
    id: id(),
    ruleId: uuid("rule_id").notNull().references(() => savingRules.id, { onDelete: "cascade" }),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    loggedOn: date("logged_on").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("saving_rule_logs_rule_day").on(t.ruleId, t.loggedOn), index("saving_rule_logs_user").on(t.userId)],
);

// 0014 detected moves: each candidate (lib/insights/detectedMoves.ts) decided once.
export const detectedMoveDecisions = pgTable(
  "detected_move_decisions",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    goalId: uuid("goal_id").notNull().references(() => savingsGoals.id, { onDelete: "cascade" }),
    moveId: text("move_id").notNull(),
    decision: text("decision").notNull(), // confirmed | dismissed
    amount: numeric("amount", { precision: 14, scale: 2 }).notNull(),
    transactionIds: text("transaction_ids").array().notNull(),
    contributionId: uuid("contribution_id").references(() => goalContributions.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("detected_move_decisions_user_move").on(t.userId, t.moveId)],
);

// 0013 streak freezes: one per user per calendar month; covers the week starting week_start.
export const streakFreezes = pgTable(
  "streak_freezes",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    month: text("month").notNull(), // YYYY-MM (the user's month when used)
    weekStart: date("week_start").notNull(),
    // 0023: monthly (one per month) | earned (milestones) | repair (win-back; `streak`, and `day` for daily)
    source: text("source").notNull().default("monthly"),
    streak: text("streak"), // repair only: daily | weekly
    day: date("day"), // daily repair: the one missed day it covers
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("streak_freezes_user_month_monthly").on(t.userId, t.month).where(sql`"source" = 'monthly'`), index("streak_freezes_user").on(t.userId)],
);

// Ask SpendVault token usage (never the question or the answer).
export const askUsage = pgTable(
  "ask_usage",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    toolCalls: integer("tool_calls").notNull().default(0),
    ok: boolean("ok").notNull().default(true),
    feature: text("feature").notNull().default("ask"), // 0015: ask | coach
    createdAt: createdAt(),
  },
  (t) => [index("ask_usage_user_created").on(t.userId, t.createdAt)],
);

// ---------------------------------------------------------------- Plus billing (0004)

// Stripe webhook idempotency: one row per event id, written with its effect.
export const stripeEvents = pgTable("stripe_events", {
  id: text("id").primaryKey(),
  type: text("type").notNull(),
  userId: uuid("user_id"),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------- calculators (0005)

// Optional saved inputs for one calculator (results are recomputed client-side).
export const calculatorScenarios = pgTable(
  "calculator_scenarios",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    calculator: text("calculator").notNull(),
    inputs: jsonb("inputs").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("calculator_scenarios_user_calc").on(t.userId, t.calculator)],
);

// ---------------------------------------------------------------- business mode (0006)

// "Merchant X is business / personal / N% business", applied at read time (a transaction's own marker wins).
export const businessRules = pgTable(
  "business_rules",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    merchant: text("merchant").notNull(), // lowercase normalized merchant (ruleKey)
    bizUse: text("biz_use").notNull(),
    bizPct: smallint("biz_pct"),
    scheduleCLine: text("schedule_c_line"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("business_rules_user_merchant").on(t.userId, t.merchant)],
);

// Read-only accountant access to an owner's business-marked data (lib/business/access.ts).
export const accountantGrants = pgTable(
  "accountant_grants",
  {
    id: id(),
    ownerId: uuid("owner_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    email: text("email").notNull(), // lowercase
    tokenHash: text("token_hash").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    accountantUserId: uuid("accountant_user_id").references(() => users.id, { onDelete: "cascade" }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    lastAccessAt: timestamp("last_access_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("accountant_grants_owner").on(t.ownerId), uniqueIndex("accountant_grants_token").on(t.tokenHash)],
);

// 0007: Better deals offer catalog (ops-managed), outbound click counts, per-user dismissals.
export const dealOffers = pgTable(
  "deal_offers",
  {
    id: id(),
    slug: text("slug").notNull(),
    category: text("category").notNull(), // lib/deals/bills.ts BILL_CATEGORIES
    provider: text("provider").notNull(),
    plan: text("plan").notNull(),
    monthlyPrice: numeric("monthly_price", { precision: 10, scale: 2 }).notNull(),
    currency: text("currency").notNull().default("USD"),
    zips: text("zips").array(), // null = nationwide
    providerUrl: text("provider_url").notNull(),
    affiliateUrl: text("affiliate_url"),
    network: text("network").notNull().default("none"), // impact | awin | cj | direct | none
    disclosure: boolean("disclosure").notNull().default(true),
    active: boolean("active").notNull().default(true),
    priceAsOf: date("price_as_of", { mode: "string" }).notNull(),
    notes: text("notes"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("deal_offers_slug").on(t.slug)],
);

export const dealClicks = pgTable("deal_clicks", {
  id: id(), // random click id; the only value a partner ever sees (as a sub-id)
  offerId: uuid("offer_id").notNull().references(() => dealOffers.id, { onDelete: "cascade" }),
  userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
  createdAt: createdAt(),
});

export const dealDismissals = pgTable("deal_dismissals", {
  userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  offerId: uuid("offer_id").notNull().references(() => dealOffers.id, { onDelete: "cascade" }),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------- savings offers (0028)

// Ops-managed savings accounts (lib/savingsOffers). No user data. Ranked by APY only.
export const savingsOffers = pgTable(
  "savings_offers",
  {
    id: id(),
    slug: text("slug").notNull(),
    kind: text("kind").notNull(), // hysa | money_market | cd
    provider: text("provider").notNull(),
    product: text("product").notNull(),
    apy: numeric("apy", { precision: 6, scale: 3 }).notNull(), // percent
    apyAsOf: date("apy_as_of", { mode: "string" }).notNull(),
    minDeposit: numeric("min_deposit", { precision: 12, scale: 2 }).notNull().default("0"),
    monthlyFee: numeric("monthly_fee", { precision: 8, scale: 2 }).notNull().default("0"),
    currency: text("currency").notNull().default("USD"),
    insurer: text("insurer"), // fdic | ncua | null
    termMonths: integer("term_months"), // CDs only
    providerUrl: text("provider_url").notNull(),
    affiliateUrl: text("affiliate_url"),
    network: text("network").notNull().default("none"),
    disclosure: boolean("disclosure").notNull().default(true),
    active: boolean("active").notNull().default(true),
    notes: text("notes"),
    createdAt: createdAt(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("savings_offers_slug").on(t.slug)],
);

// ---------------------------------------------------------------- bank linking (0008)

export const BANK_PROVIDERS = ["teller", "plaid", "stripe"] as const;
export const BANK_CONNECTION_STATUSES = ["active", "reauth", "revoked", "error"] as const;
export type BankConnectionStatus = (typeof BANK_CONNECTION_STATUSES)[number];

// One bank login (Teller enrollment / Plaid Item). The access token is
// AES-256-GCM encrypted with DATA_KEY and never leaves lib/bank/db.ts.
export const bankConnections = pgTable(
  "bank_connections",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    providerItemId: text("provider_item_id").notNull(),
    providerUserId: text("provider_user_id"),
    institutionId: text("institution_id"),
    institutionName: text("institution_name"),
    accessTokenEnc: bytea("access_token_enc"),
    keyVersion: smallint("key_version").notNull().default(1),
    status: text("status").$type<BankConnectionStatus>().notNull().default("active"),
    cursor: text("cursor"),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true }),
    error: text("error"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("bank_connections_provider_item").on(t.provider, t.providerItemId), index("bank_connections_user").on(t.userId)],
);

// Webhook idempotency: one row per provider event id.
export const bankEvents = pgTable("bank_events", {
  id: text("id").primaryKey(),
  provider: text("provider").notNull(),
  type: text("type").notNull(),
  connectionId: uuid("connection_id"),
  createdAt: createdAt(),
});

// ---------------------------------------------------------------- PennyVault social (0015)

// Web push subscriptions (one per browser endpoint).
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("push_subscriptions_endpoint").on(t.endpoint), index("push_subscriptions_user").on(t.userId)],
);

// Friend challenges: progress shown to others is a percent only (lib/challenges/*).
export const challenges = pgTable(
  "challenges",
  {
    id: id(),
    ownerId: uuid("owner_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind").notNull(), // no_spend_days | rule_hits | goal_percent
    target: integer("target").notNull(),
    startsOn: date("starts_on").notNull(),
    endsOn: date("ends_on").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("challenges_owner").on(t.ownerId)],
);

export const challengeMembers = pgTable(
  "challenge_members",
  {
    id: id(),
    challengeId: uuid("challenge_id").notNull().references(() => challenges.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "cascade" }), // null until joined
    status: text("status").notNull().default("invited"), // invited | joined
    invitedEmail: text("invited_email"),
    tokenHash: text("token_hash"), // sha256 of the join token; null once joined
    goalId: uuid("goal_id").references(() => savingsGoals.id, { onDelete: "set null" }), // goal_percent
    joinedAt: timestamp("joined_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index("challenge_members_challenge").on(t.challengeId),
    index("challenge_members_user").on(t.userId),
    uniqueIndex("challenge_members_challenge_user").on(t.challengeId, t.userId),
    uniqueIndex("challenge_members_token").on(t.tokenHash),
  ],
);

// 0023 PennyVault batch 4B (lib/pennyvault/*). Nothing here is shown to another person with an amount.
export const pennyvaultState = pgTable("pennyvault_state", {
  userId: uuid("user_id").primaryKey().references(() => users.id, { onDelete: "cascade" }),
  doc: jsonb("doc").notNull().default(sql`'{}'::jsonb`),
  version: integer("version").notNull().default(0),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export const pennyvaultStreakBreaks = pgTable(
  "pennyvault_streak_breaks",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    streak: text("streak").notNull(), // daily | weekly
    missed: text("missed").notNull(), // the missed day, or the missed week's Monday
    previousLength: integer("previous_length").notNull(),
    brokenAt: timestamp("broken_at", { withTimezone: true }).notNull().defaultNow(),
    repairedAt: timestamp("repaired_at", { withTimezone: true }),
    partnerNotifiedAt: timestamp("partner_notified_at", { withTimezone: true }),
  },
  (t) => [uniqueIndex("pennyvault_streak_breaks_unique").on(t.userId, t.streak, t.missed)],
);

export const pennyvaultMilestones = pgTable(
  "pennyvault_milestones",
  {
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    tier: text("tier").notNull(),
    grantedFreeze: boolean("granted_freeze").notNull().default(false),
    reachedAt: timestamp("reached_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.tier] })],
);

export const pennyvaultPartners = pgTable(
  "pennyvault_partners",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }), // the person being supported
    email: text("email").notNull(), // the partner's address (normalized)
    partnerUserId: uuid("partner_user_id").references(() => users.id, { onDelete: "set null" }),
    status: text("status").notNull().default("invited"), // invited | active
    tokenHash: text("token_hash"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    lastPausedNotice: text("last_paused_notice"), // owner-local date
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("pennyvault_partners_user").on(t.userId), uniqueIndex("pennyvault_partners_token").on(t.tokenHash), index("pennyvault_partners_partner").on(t.partnerUserId)],
);

export const pennyvaultFriends = pgTable(
  "pennyvault_friends",
  {
    id: id(),
    inviterId: uuid("inviter_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    friendId: uuid("friend_id").references(() => users.id, { onDelete: "cascade" }),
    invitedEmail: text("invited_email").notNull(),
    status: text("status").notNull().default("invited"), // invited | active
    tokenHash: text("token_hash"),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [index("pennyvault_friends_inviter").on(t.inviterId), index("pennyvault_friends_friend").on(t.friendId), uniqueIndex("pennyvault_friends_token").on(t.tokenHash)],
);

// ---------------------------------------------------------------- card rewards (0025)

// One reward profile per credit-card account, set only by the user (PUT /cards/:accountId/rewards).
// catalog_key = a lib/insights/cardCatalog.ts card (rates follow the catalog; the columns are a
// snapshot fallback) or null = custom rates. Rates are per $1 (% back, or points per $1).
export const cardRewardProfiles = pgTable(
  "card_reward_profiles",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    accountId: uuid("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
    catalogKey: text("catalog_key"),
    rewardUnit: text("reward_unit").notNull().default("cashback"), // cashback | points
    baseRate: numeric("base_rate", { precision: 6, scale: 2 }).notNull(),
    categoryRates: jsonb("category_rates").$type<Record<string, number>>().notNull().default({}),
    pointValueCents: numeric("point_value_cents", { precision: 6, scale: 2 }).notNull().default("1"),
    annualFee: numeric("annual_fee", { precision: 10, scale: 2 }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("card_reward_profiles_account").on(t.accountId), index("card_reward_profiles_user").on(t.userId)],
);

// ---------------------------------------------------------------- card sign-up bonus (0026)

// One sign-up bonus tracker per credit-card account, entered by the user (PUT /cards/:accountId/bonus).
// Progress is computed from transactions at read time (insights/cardBonus.ts); nothing else is stored.
export const cardBonuses = pgTable(
  "card_bonuses",
  {
    id: id(),
    userId: uuid("user_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    accountId: uuid("account_id").notNull().references(() => accounts.id, { onDelete: "cascade" }),
    description: text("description").notNull(),
    spendTarget: numeric("spend_target", { precision: 14, scale: 2 }).notNull(),
    startDate: date("start_date").notNull(),
    deadline: date("deadline").notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("card_bonuses_account").on(t.accountId), index("card_bonuses_user").on(t.userId)],
);
