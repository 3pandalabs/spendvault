// Every response shape in api/ROUTES.md. Money is a number in major units
// (₹123.45 → 123.45); dates are YYYY-MM-DD; timestamps ISO-8601.

export type Currency = "INR" | "USD";

export type CategoryKey =
  | "food_delivery"
  | "dining"
  | "groceries"
  | "shopping"
  | "fuel"
  | "transport"
  | "travel"
  | "utilities"
  | "telecom"
  | "subscriptions"
  | "entertainment"
  | "health"
  | "education"
  | "rent"
  | "insurance"
  | "investments"
  | "emi_loans"
  | "fees_charges"
  | "cash"
  | "transfers"
  | "card_payment"
  | "income"
  | "other";

export type ApiErrorBody = { error: string; code?: string };

// ---- auth / me ----

export type User = {
  id: string;
  email: string;
  displayName: string;
  baseCurrency: Currency;
  alertEmails: boolean;
  deleteOriginals: boolean;
  monthlyBudget: number | null;
  /** IANA zone the API uses for "today" (null = by currency). */
  timezone?: string | null;
  digestWeekly?: boolean;
  digestMonthly?: boolean;
  pennyvaultNudge?: boolean;
  /** 0006 business mode ("I run a business"). */
  businessMode?: boolean;
  businessName?: string | null;
  /** 0007 Better deals: the user turned the feature off / optional US ZIP. */
  dealsHidden?: boolean;
  dealsZip?: string | null;
  /** 0026 card utilization alert threshold in percent (null = off; absent on an older API). */
  cardUtilThreshold?: number | null;
  createdAt: string;
};

export type AuthResponse = { accessToken: string; refreshToken: string; user: User };

export type Me = User & {
  forwardingAddress: string;
  whatsapp: { available: boolean; linkedPhone: string | null; number: string | null };
  setup: { hasDocuments: boolean; hasPasswords: boolean; forwardingConfirmed: boolean };
  llmEnabled: boolean;
  /** Server feature flags. deals = DEALS_ENABLED (off by default); bankLinking = the API's BANK_LINKING flag lets this user see "Connect your bank (beta)". */
  features?: { household: boolean; deals?: boolean; savingsOffers?: boolean; bankLinking?: boolean; push?: boolean; cardCatalog?: boolean; weatherRules?: boolean };
  household?: { id: string; name: string; memberCount: number } | null;
  /** Effective plan: always "plus" while billing is off. */
  plan?: Plan;
  billing?: BillingState;
  /** Businesses that shared read-only accountant access with this user. */
  accountantClients?: number;
  /** 0017 budget month: the setting and what it resolves to now. */
  monthStart?: MonthStart;
  period?: PeriodBasisInfo;
  /** 0024 PennyVault safety settings + payday split (user-entered numbers only). */
  weeklyMoveCap?: number | null;
  rulesPaused?: boolean;
  lowBalanceFloor?: number | null;
  floorAccountId?: string | null;
  paydaySplit?: PaydaySplitLine[];
};

// ---- 0024 PennyVault batch 4A ----
export type PaydaySplitLine = { goalId: string; pct: number | null; amount: number | null };
export type SkippedReason = "paused" | "low_balance";
export type GoalKind = "standard" | "maybuy" | "bill";

// ---- 0017 budget month ----
export type MonthStart = { kind: "calendar" } | { kind: "day"; day: number } | { kind: "payday" };
export type PeriodBasisInfo = { startDay: number; basis: "calendar" | "day" | "payday" | "payday_not_found"; paydayOn: string | null };
export type Period = PeriodBasisInfo & { month: string; start: string; end: string; label: string };
export type BudgetTargets = { month: string; currency: Currency; months: string[]; items: Array<{ category: CategoryKey; label: string; suggested: number; basis: "median_3m" }> };
export type FixedVariable = {
  month: string;
  currency: Currency;
  period: Period;
  fixed: { total: number; items: Array<{ merchant: string; amount: number; category: CategoryKey }> };
  variable: { total: number; byCategory: Array<{ category: CategoryKey; label: string; amount: number }> };
};

export type Plan = "free" | "plus";
export type PlusFeature = "ask" | "household" | "digests" | "unlimited_budgets" | "unlimited_goals" | "tax_export" | "price_tracker" | "business" | "deals" | "bank_sync" | "card_rewards_history" | "card_history" | "signup_bonus" | "savings_offers";
export type BillingState = {
  enabled: boolean;
  /** false for India users: no Stripe prices, checkout or portal. */
  available?: boolean;
  status: string | null;
  interval: "month" | "year" | null;
  renewsAt: string | null;
  cancelAtPeriodEnd: boolean;
  hasCustomer: boolean;
  features: Record<PlusFeature, boolean>;
  limits: { budgets: number | null; goals: number | null };
};
export type BillingPlans = {
  enabled: boolean;
  /** Stripe prices: USD only (India users never see a Stripe price). */
  prices: { USD: { month: number; year: number } };
  features: Array<{ key: PlusFeature; label: string; plan: Plan }>;
  freeCore: string[];
  freeLimits: { budgets: number; goals: number };
};

export type MePatch = {
  /** 0017 budget month start. */
  monthStart?: MonthStart;
  /** 0026 card utilization alert threshold (1..100, null = off). */
  cardUtilThreshold?: number | null;
  displayName?: string;
  alertEmails?: boolean;
  deleteOriginals?: boolean;
  baseCurrency?: Currency;
  monthlyBudget?: number | null;
  timezone?: string | null;
  digestWeekly?: boolean;
  digestMonthly?: boolean;
  pennyvaultNudge?: boolean;
  businessMode?: boolean;
  businessName?: string | null;
  dealsHidden?: boolean;
  dealsZip?: string | null;
  /** 0024 safety settings. */
  weeklyMoveCap?: number | null;
  rulesPaused?: boolean;
  lowBalanceFloor?: number | null;
  floorAccountId?: string | null;
};

// ---- Better deals (0007; only when me.features.deals) ----
export type BillCategory = "internet" | "mobile" | "energy" | "gas" | "insurance" | "streaming";
export type Deal = {
  offerId: string;
  provider: string;
  plan: string;
  monthlyPrice: number;
  monthlySavings: number;
  yearlySavings: number;
  priceAsOf: string;
  notes: string | null;
  nationwide: boolean;
  sponsored: boolean;
  /** API path; open as `${API_URL}${goPath}` (counts the click, then redirects). */
  goPath: string;
};
export type DealBill = {
  category: BillCategory;
  provider: string;
  merchant: string;
  monthlyCost: number;
  confidence: number;
  kind: "auto" | "home" | "renters" | null;
  lastChargedOn: string;
  occurrences: number;
  matchable: boolean;
  deals: Deal[];
};
export type Deals = {
  currency: string;
  zip: string | null;
  minMonthlySavings: number;
  labels: Record<BillCategory, string>;
  hidden: boolean;
  bills: DealBill[];
  totals: { monthly: number; yearly: number; billsWithDeals: number };
};

// ---- Savings offers (0028; only when me.features.savingsOffers) ----
export type SavingsKind = "hysa" | "money_market" | "cd";
export type SavingsOffer = {
  id: string;
  slug: string;
  kind: SavingsKind;
  provider: string;
  product: string;
  /** Percent, e.g. 4.35. */
  apy: number;
  apyAsOf: string;
  minDeposit: number;
  monthlyFee: number;
  currency: string;
  insured: boolean;
  insurer: "fdic" | "ncua" | null;
  termMonths: number | null;
  providerUrl: string;
  affiliateUrl: string | null;
  network: string;
  disclosure: boolean;
  active: boolean;
  notes: string | null;
  updatedAt: string;
};
export type SavingsOffers = { today: string; maxAgeDays: number; items: SavingsOffer[] };

export type ForwardingConfirmation = {
  id: string;
  provider: string;
  forwardFrom: string | null;
  code: string | null;
  confirmUrl: string | null;
  createdAt: string;
  /** Shown for 24 h after Gmail sent it. */
  expiresAt: string;
};

export type ForwardingSetup = {
  address: string;
  gmailFilterQuery: string;
  gmailSteps: string[];
  gmailImportSteps: string[];
  outlook: { steps: string[]; senders: string[] };
  confirmations: ForwardingConfirmation[];
};

// ---- passwords / institutions ----

export type PdfPassword = {
  id: string;
  institution: string | null;
  label: string;
  lastUsedAt: string | null;
  createdAt: string;
};

export type AccountKind = "credit_card" | "bank";

export type Institution = {
  key: string;
  name: string;
  country: "IN" | "US";
  kinds: AccountKind[];
  passwordHint: string | null;
};

// ---- documents ----

export type DocumentSource = "email" | "upload" | "share" | "whatsapp";
export type DocumentKind = "statement" | "alert" | "receipt" | "unknown";
export type DocumentStatus = "received" | "processing" | "parsed" | "needs_password" | "failed" | "ignored" | "pending_extraction";

export type Document = {
  id: string;
  source: DocumentSource;
  kind: DocumentKind;
  status: DocumentStatus;
  filename: string | null;
  mimeType: string;
  sizeBytes: number;
  emailFrom: string | null;
  emailSubject: string | null;
  institution: string | null;
  institutionName: string | null;
  accountId: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  statementTotal: number | null;
  extractedDebits: number | null;
  reconciled: boolean | null;
  openingBalance?: number | null;
  closingBalance?: number | null;
  extractedCredits?: number | null;
  /** closing − (opening ± what we read). Card: positive = charges we didn't read. */
  reconcileDifference?: number | null;
  dueDate?: string | null;
  minimumDue?: number | null;
  creditLimit?: number | null;
  txnCount: number;
  parser: string | null;
  error: string | null;
  hasOriginal: boolean;
  processedAt: string | null;
  createdAt: string;
};

export type Page<T> = { items: T[]; nextCursor: string | null };

// ---- accounts / transactions ----

export type Account = {
  id: string;
  institution: string;
  institutionName: string;
  kind: AccountKind | "cash" | "investment" | "unknown";
  last4: string;
  label: string | null;
  currency: string;
  includeInNetWorth?: boolean;
  /** Linked (bank-linking) balance, provider sign: > 0 = yours, < 0 = owed. */
  linkedBalance?: number | null;
  linkedBalanceAsOf?: string | null;
  txnCount: number;
  lastTxnOn: string | null;
};

export type Direction = "debit" | "credit";

export type Transaction = {
  id: string;
  accountId: string | null;
  documentId: string | null;
  postedOn: string;
  descriptionRaw: string;
  merchant: string;
  category: CategoryKey;
  amount: number;
  direction: Direction;
  currency: string;
  sourceKind: "statement" | "alert" | "csv" | "manual" | "bank";
  /** Linked-bank row the bank still shows as pending: listed, not counted until it posts (absent on an older API). */
  pending?: boolean;
  categoryLocked: boolean;
  receiptId: string | null;
  tags?: string[];
  note?: string | null;
  hasSplit?: boolean;
  /** Household view only: whose transaction this is. */
  ownerId?: string;
  /** Business mode (effective: own marker, else a business rule). */
  bizUse?: BizUse | null;
  bizPct?: number | null;
  bizByRule?: boolean;
  scheduleCLine?: ScheduleCLineKey | null;
  scheduleCLineOverride?: ScheduleCLineKey | "none" | null;
};

export type SplitPart = { category: CategoryKey; amount: number };

export type TransactionDetail = Transaction & { receipt: ReceiptDetail | null; splits?: SplitPart[]; refund?: RefundWatch | null };

export type TransactionPatch = { category?: string; applyToMerchant?: boolean; tags?: string[]; note?: string | null };

export type CategoryRule = { id: string; merchant: string; category: CategoryKey; createdAt: string };

export type TransactionFilter = {
  from?: string;
  to?: string;
  category?: string;
  accountId?: string;
  q?: string;
  tag?: string;
  direction?: Direction | "";
  documentId?: string;
  scope?: "me" | "household";
  member?: string;
  biz?: BizFilter | "";
  limit?: number;
  cursor?: string | null;
};

export type CategoryInfo = { key: CategoryKey; label: string; essential: boolean; spend: boolean };

// ---- alerts ----

export type AlertKind =
  | "category_spike"
  | "daily_spike"
  | "large_new_merchant"
  | "price_hike"
  | "fee"
  | "duplicate"
  | "new_subscription"
  | "over_budget"
  | "card_due"
  | "return_window"
  | "warranty"
  | "refund_missing"
  | "trial_converted"
  | "statement_ready"
  | "annual_fee_due"
  | "subscription_price_up"
  | "duplicate_charge"
  | "card_closing_soon"
  | "card_utilization_high"
  | "card_bonus_deadline";

export type Alert = {
  id: string;
  kind: AlertKind;
  title: string;
  body: string;
  category: CategoryKey | null;
  merchant: string | null;
  amount: number | null;
  baseline: number | null;
  periodStart: string | null;
  createdAt: string;
  dismissedAt: string | null;
};

// ---- dashboard ----

export type Dashboard = {
  month: string;
  currency: Currency;
  availableMonths: string[];
  /** 0017: the period shown (calendar month by default). */
  period?: Period;
  totals: { spend: number; previousMonthSpend: number; avg3MonthSpend: number; income: number; txnCount: number };
  byCategory: Array<{ category: CategoryKey; label: string; amount: number; previous: number; avg3: number; share: number }>;
  byAccount: Array<{ accountId: string; label: string; amount: number }>;
  topMerchants: Array<{ merchant: string; category: CategoryKey; amount: number; count: number }>;
  daily: Array<{ date: string; amount: number }>;
  trend: Array<{ month: string; spend: number }>;
  recentAlerts: Alert[];
  /** All-time receipt counts + this month's receipt-backed spend by item category (absent on an older API). */
  receipts?: {
    total: number;
    matched: number;
    unmatched: number;
    pendingExtraction: number;
    /** 0018: receipts flagged as likely duplicates (left out of the other counts). */
    duplicates?: number;
    itemized: { txnCount: number; amount: number; byCategory: Array<{ category: CategoryKey; label: string; amount: number }> };
  };
  scope?: "me" | "household";
  members?: Array<{ userId: string; displayName: string; isMe: boolean }>;
  safeToSpend?: SafeToSpend | null;
  budgets?: { count: number; over: number; near: number; top: BudgetLine[] } | null;
  netWorth?: { netWorth: number; assets: number; liabilities: number; asOf: string | null } | null;
  /** Unpaid cards due within 14 days or overdue ([] in household view; absent on an older API). */
  upcomingDues?: CardDue[];
  /** Pending bank spend this month, not counted in the totals until it posts (null in household view; absent on an older API). */
  pending?: { count: number; amount: number } | null;
};

export type SafeToSpend = {
  month: string;
  basis: "budget" | "category_budgets" | "income";
  base: number;
  spent: number;
  /** Pending bank charges this month (absent on an older API). */
  pending?: number;
  upcoming: number;
  upcomingItems: Array<{ merchant: string; amount: number; expectedOn: string }>;
  amount: number;
  daysLeft: number;
  perDay: number;
};

// ---- subscriptions / budgets / net worth / household ----

export type SubscriptionItem = {
  merchant: string;
  category: CategoryKey;
  cadence: "weekly" | "monthly" | "yearly";
  amount: number;
  monthlyAmount: number;
  annualCost: number;
  firstChargedOn: string;
  lastChargedOn: string;
  nextExpectedOn: string;
  occurrences: number;
  priceChanged: boolean;
  previousAmount: number | null;
  isNew: boolean;
  /** Official account/help page to cancel it, when we know the service. */
  cancel?: { name: string; url: string; note?: string } | null;
};

export type Subscriptions = { currency: Currency; monthlyTotal: number; yearlyTotal: number; items: SubscriptionItem[] };

export type BudgetLine = {
  category: CategoryKey;
  label: string;
  budget: number;
  spent: number;
  remaining: number;
  progress: number;
  status: "ok" | "near" | "over";
  /** Carried in from earlier months (+ unspent, − overspent). */
  rolledOver: number;
  /** budget + rolledOver */
  available: number;
  rollover: Rollover;
};

export type Rollover = { unspent: boolean; overspend: boolean; since: string | null };

export type Budgets = {
  month: string;
  currency: Currency;
  /** 0017: the period shown (calendar month by default). */
  period?: Period;
  monthlyBudget: number | null;
  totals: { budgeted: number; spent: number; spentInBudgeted: number };
  items: BudgetLine[];
  overall?: { rolledOver: number; available: number | null; remaining: number | null; status: "ok" | "near" | "over" | null; rollover: Rollover };
  currentMonth?: string;
  suggestions: Array<{ category: CategoryKey; label: string; suggested: number; average: number }>;
};

export type NetWorthItemType = "cash" | "investment" | "retirement" | "property" | "vehicle" | "loan" | "mortgage" | "credit_card" | "other";
export type NetWorthItem = { id: string; kind: "asset" | "liability"; type: NetWorthItemType; name: string; amount: number; updatedAt: string };

export type NetWorth = {
  currency: Currency;
  netWorth: number;
  assets: number;
  liabilities: number;
  hasData: boolean;
  asOf: string | null;
  accounts: Array<{
    accountId: string;
    label: string;
    kind: string;
    currency: string;
    includeInNetWorth: boolean;
    balance: number | null;
    asOf: string | null;
    side: "asset" | "liability" | null;
    counted: boolean;
    /** Which balance was used: the latest statement's or the linked bank's (the newer one wins). */
    source?: "statement" | "linked" | null;
    /** ISO time of the linked balance when source = linked. */
    balanceAt?: string | null;
  }>;
  items: NetWorthItem[];
};

export type Household = {
  id: string;
  name: string;
  role: "owner" | "member";
  members: Array<{ userId: string; displayName: string; email: string; role: string; joinedAt: string; isMe: boolean }>;
  invites: Array<{ id: string; email: string; expiresAt: string; createdAt: string }>;
};

export type InvitePreview = {
  valid: boolean;
  code: null | "invalid_or_expired_token" | "wrong_account" | "already_in_household";
  householdName?: string;
  invitedBy?: string | null;
  email?: string;
};

// ---- savings ----

export type FeeType = "late_fee" | "interest" | "forex" | "annual_fee" | "cash_advance" | "atm_fee" | "overlimit" | "overdraft" | "gst_on_fees" | "other";

export type Subscription = {
  merchant: string;
  category: CategoryKey;
  monthlyAmount: number;
  cadence: "monthly" | "yearly" | "weekly";
  lastChargedOn: string;
  occurrences: number;
  annualCost: number;
  priceChanged: boolean;
};

export type Savings = {
  estimatedMonthlySavings: number;
  subscriptions: Subscription[];
  fees: { totalLast12Months: number; items: Array<{ type: FeeType; label: string; amount: number; count: number }> };
  duplicates: Array<{ merchant: string; amount: number; dates: string[]; transactionIds: string[] }>;
  tips: Array<{
    id: string;
    kind: "subscription" | "fee" | "category" | "card" | "duplicate" | "idle_cash";
    title: string;
    body: string;
    monthlySaving: number;
  }>;
};

// ---- whatsapp / export ----

export type WhatsappLink = { code: string; expiresAt: string; number: string | null };

export type ExportData = { transactions: Transaction[]; accounts: Account[]; alerts: Alert[]; receipts: Array<Receipt & { items: ReceiptItem[] }>; [k: string]: unknown };

// ---- receipts ----

export type ReceiptStatus = "processing" | "pending_extraction" | "extracted" | "manual" | "failed";
export type ReceiptMatchStatus = "unmatched" | "auto" | "confirmed";

export type Receipt = {
  id: string;
  documentId: string;
  status: ReceiptStatus;
  merchant: string | null;
  purchasedOn: string | null;
  total: number | null;
  tax: number | null;
  currency: string;
  itemCount: number;
  itemsReconciled: boolean | null;
  parser: string | null;
  error: string | null;
  source: DocumentSource;
  filename: string | null;
  mimeType: string;
  hasImage: boolean;
  transactionId: string | null;
  matchStatus: ReceiptMatchStatus;
  matchedAt: string | null;
  returnDays?: number | null;
  warrantyUntil?: string | null;
  createdAt: string;
  /** 0018: likely the same purchase as this older receipt (never matched, left out of totals until resolved). */
  duplicateOf?: ReceiptDuplicateOf | null;
};

export type ReceiptDuplicateOf = { id: string; merchant: string | null; purchasedOn: string | null; total: number | null };

export type ReceiptItem = {
  id: string;
  name: string;
  quantity: number | null;
  unitPrice: number | null;
  lineTotal: number;
  category: CategoryKey;
  categoryLocked: boolean;
  tags?: string[];
  /** Looks HSA/FSA-eligible (a hint, not advice). Detail view only. */
  hsaSuggested?: boolean;
};

export type ReturnWindow = {
  source: "typical" | "custom" | null;
  policyName: string | null;
  days: number | null;
  note: string | null;
  closesOn: string | null;
  daysLeft: number | null;
  open: boolean;
};

export type ReceiptDetail = Receipt & { items: ReceiptItem[]; transaction: Transaction | null; returnWindow?: ReturnWindow; refund?: RefundWatch | null };

export type ReceiptPatch = {
  merchant?: string | null;
  purchasedOn?: string | null;
  total?: number;
  tax?: number | null;
  currency?: Currency;
  returnDays?: number | null;
  warrantyUntil?: string | null;
};

// ---- 0003: cards, refunds, prices, goals, Ask ----

export type CardDueStatus = "paid" | "overdue" | "due_soon" | "upcoming" | "nothing_due" | "unknown";

export type CardDue = {
  accountId: string;
  label: string;
  currency: string;
  documentId: string;
  statementBalance: number | null;
  minimumDue: number | null;
  dueDate: string | null;
  daysUntilDue: number | null;
  creditLimit: number | null;
  /** balance / limit, 0..n */
  utilization: number | null;
  paidSinceStatement: number;
  status: CardDueStatus;
};

// ---- 0025: card rewards (ROUTES.md "Card rewards"): the user's OWN cards only ----

export type RewardUnit = "cashback" | "points";

export type RewardProfile = {
  accountId: string;
  catalogKey: string | null;
  name: string;
  rewardUnit: RewardUnit;
  baseRate: number;
  categoryRates: Partial<Record<string, number>>;
  merchantRates: Array<{ label: string; rate: number }>;
  pointValueCents: number;
  annualFee: number | null;
  notes: string[];
  asOf: string | null;
};

export type CardCatalogEntry = Omit<RewardProfile, "accountId" | "catalogKey" | "asOf"> & { key: string; issuer: string; institutionKey: string | null };

export type CardCatalog = { asOf: string; items: CardCatalogEntry[]; categories: Array<{ key: string; label: string }> };

export type CardRewardsCard = {
  accountId: string;
  label: string;
  institutionKey: string | null;
  profile: RewardProfile | null;
  suggestedCatalogKey: string | null;
  spend: number;
  monthlySpend: number;
  monthlyRewards: number | null;
  effectivePct: number | null;
  annualRewards: number | null;
  annualFee: number | null;
  annualNet: number | null;
};

export type MissedReward = {
  category: string;
  label: string;
  fromAccountId: string;
  fromLabel: string;
  toAccountId: string;
  toLabel: string;
  spend: number;
  earned: number;
  couldEarn: number;
  fromPct: number;
  toPct: number;
  missed: number;
  monthlyMissed: number;
};

export type CardRewards = {
  asOf: string;
  currency: string;
  windowDays: number;
  windowFrom: string;
  months: number;
  cards: CardRewardsCard[];
  bestByCategory: Array<{ category: string; label: string; accountId: string; cardLabel: string; ratePct: number; tie: boolean; monthlySpend: number }>;
  missed: { monthly: number; total: number; items: MissedReward[] } | null;
  missedLocked: boolean;
  flatExample: { ratePct: number; monthly: number; currentMonthly: number; difference: number } | null;
  note: string;
};

export type RewardProfileInput =
  | { catalogKey: string; pointValueCents?: number; annualFee?: number | null }
  | { catalogKey: null; rewardUnit: RewardUnit; baseRate: number; categoryRates: Partial<Record<string, number>>; pointValueCents?: number; annualFee?: number | null };

export type RefundWatch = {
  id: string;
  transactionId: string | null;
  receiptId: string | null;
  merchant: string;
  amount: number;
  currency: string;
  returnedOn: string;
  status: "waiting" | "overdue" | "refunded" | "closed";
  refundTransactionId: string | null;
  refundedOn: string | null;
  refundAmount: number | null;
  createdAt: string;
};

export type PriceTrack = {
  key: string;
  name: string;
  currency: string;
  points: Array<{ date: string; unitPrice: number; merchant: string | null; receiptId: string }>;
  firstPrice: number;
  latestPrice: number;
  changePct: number;
  since: string;
  latestOn: string;
  minPrice: number;
  maxPrice: number;
  headline: string;
};

/** GET /receipts/:id/compare (api/ROUTES.md): the user's own receipts only, last 90 days. */
export type ReceiptCompare = {
  receiptId: string;
  currency: string;
  store: string | null;
  windowDays: number;
  windowFrom: string;
  status: "ok" | "no_history" | "duplicate" | "no_items";
  itemsTotal: number;
  comparedItems: number;
  items: Array<{
    itemId: string;
    name: string;
    paid: number;
    measureUnit: string | null;
    cheaper: { store: string; date: string; receiptId: string; price: number; unitPricePaid: number; unitPriceThere: number; saving: number };
  }>;
  basket: { store: string; itemsCompared: number; itemsTotal: number; paidHere: number; priceThere: number; saving: number; oldestDate: string; newestDate: string } | null;
  split: {
    saving: number;
    groups: Array<{ store: string; items: Array<{ itemId: string; name: string }> }>;
    restStore: string | null;
    oldestDate: string;
    newestDate: string;
  } | null;
  note: string;
};

export type ReturnsOverview = {
  returnWindows: Array<{ receiptId: string; merchant: string | null; purchasedOn: string | null; total: number | null; currency: string; window: ReturnWindow }>;
  warranties: Array<{ receiptId: string; merchant: string | null; purchasedOn: string | null; total: number | null; currency: string; warrantyUntil: string }>;
  refunds: RefundWatch[];
  policies: Array<{ key: string; name: string; days: number; note: string | null }>;
};

export type GoalStatus = "done" | "on_track" | "behind" | "overdue" | "no_date";

export type Goal = {
  id: string;
  name: string;
  emoji?: string | null;
  template?: "emergency" | "vacation" | "holidays" | "car" | "home" | "other" | null;
  targetAmount: number;
  targetDate: string | null;
  currency: string;
  createdAt: string;
  perWeekNeeded?: number | null;
  onTrack?: boolean | null;
  progress: {
    saved: number;
    remaining: number;
    progress: number;
    monthsLeft: number | null;
    monthlyNeeded: number | null;
    recentMonthlyPace: number;
    status: GoalStatus;
  };
  contributions: Array<{ id: string; amount: number; contributedOn: string; note: string | null; source?: "rules" | null; createdAt: string }>;
  /** 0024 goal kinds (maybuy / bill fields are null for other kinds). */
  kind?: GoalKind;
  item?: string | null;
  decideBy?: string | null;
  decision?: "bought" | "passed" | "waiting" | null;
  decidedAt?: string | null;
  recurrence?: { every: "month" | "quarter" | "year" | "days"; days: number | null } | null;
  dueDay?: number | null;
  nextDueOn?: string | null;
  cycleStartedAt?: string | null;
  cycles?: Array<{ startedAt: string; endedAt: string; dueOn: string; saved: number }>;
};

// ---- 0011: saving rules (SpendVault never moves money) ----
/** Kinds this web app can create. */
export type SavingRuleKind = "per_purchase" | "payday";
/** Every kind the API may return (0013 added the rest; PennyVault creates them). */
export type AnySavingRuleKind =
  | SavingRuleKind
  | "schedule"
  | "round_up"
  | "challenge_52"
  | "percent_of_purchase"
  | "spend_less"
  | "cancelled_subscription"
  | "refund"
  | "challenge_365";
export type SavingRule = {
  id: string;
  goalId: string;
  kind: AnySavingRuleKind;
  match: string | null;
  category: string | null;
  minAmount: number | null;
  /** Dollars per hit (per_purchase) or percent (payday). */
  amount: number;
  cadence?: "week" | "biweek" | "month" | null;
  roundTo?: number | null;
  reverse?: boolean;
  baseline?: number | null;
  /** 0024: round_up only (1..10); the rule's pause start while paused. */
  multiplier?: number | null;
  pausedSince?: string | null;
  active: boolean;
  startsOn: string;
  createdAt: string;
  stats: { hitsThisWeek: number; earnedThisWeek: number; hits: number; earned: number };
};
export type SavingRules = {
  currency: string;
  rules: SavingRule[];
  /** owed = after the weekly cap; capped = the part over it (0024). */
  owedByGoal: Array<{ goalId: string; owed: number; capped?: number }>;
  capped?: number;
  skippedReason?: SkippedReason | null;
  safety?: {
    weeklyMoveCap: number | null;
    movedThisWeek: number;
    capLeft: number | null;
    rulesPaused: boolean;
    pausedSince: string | null;
    lowBalanceFloor: number | null;
    floorAccountId: string | null;
    floorBalance: number | null;
    floorBalanceAsOf: string | null;
  };
  streak: { current: number; best90: number; through: string | null; freezesLeft?: number; frozenWeeks?: string[] };
};
export type SavingRuleInput = { goalId: string; kind: SavingRuleKind; match?: string | null; category?: string | null; minAmount?: number | null; amount: number };

export type AskTurn = { role: "user" | "assistant"; text: string };
export type AskAnswer = { answer: string; toolsUsed: string[]; usage: { used: number; limit: number } };
export type AskUsage = { available: boolean; used: number; limit: number; allowed?: boolean };

export type ManualTransactionInput = {
  postedOn: string;
  amount: number;
  merchant: string;
  direction?: "debit" | "credit";
  category?: CategoryKey;
  accountId?: string | null;
  note?: string | null;
  tags?: string[];
};

export type CalculatorKey = "fire" | "compound" | "loan" | "card_payoff" | "emergency" | "retirement" | "inflation" | "savings_goal";
export type CalculatorPrefill = {
  currency: Currency;
  months: string[];
  avgMonthlySpend: number;
  avgMonthlyEssentialSpend: number;
  avgMonthlyIncome: number;
  netWorth: number | null;
  cards: Array<{ accountId: string; label: string; balance: number; minimumDue: number | null }>;
  goals: Array<{ id: string; name: string; targetAmount: number; targetDate: string | null; saved: number }>;
};
export type ScenarioInputs = Record<string, number | string | boolean | null | Array<Record<string, number | string | boolean | null>>>;
export type CalculatorScenario = { calculator: CalculatorKey; inputs: ScenarioInputs; updatedAt: string };

export const TAX_TAGS = [
  { tag: "tax-deductible", label: "Tax deductible" },
  { tag: "business", label: "Business" },
  { tag: "hsa-fsa", label: "HSA/FSA eligible" },
] as const;

// ---- business mode (0006) ----

export type BizUse = "business" | "personal" | "split";
export type BizFilter = "business" | "personal" | "split" | "unmarked";
export type ScheduleCLineKey =
  | "advertising" | "car_truck" | "commissions" | "contract_labor" | "insurance" | "interest" | "legal_professional" | "office"
  | "rent" | "repairs" | "supplies" | "taxes_licenses" | "travel" | "meals" | "utilities" | "other";

export type ScheduleCLineInfo = { key: ScheduleCLineKey; line: string; label: string; deductiblePct: number };
export type BusinessLines = { lines: ScheduleCLineInfo[]; defaults: Record<string, ScheduleCLineKey | null>; note: string };

export type BusinessProfile = {
  ownerId: string;
  businessName: string;
  ownerName: string;
  businessMode: boolean;
  currency: Currency;
  viewer: "owner" | "accountant";
  readOnly: boolean;
};

export type BizTransaction = {
  id: string;
  postedOn: string;
  merchant: string;
  descriptionRaw: string;
  amount: number;
  direction: Direction;
  category: CategoryKey;
  currency: string;
  sourceKind: string;
  bizUse: BizUse | null;
  bizPct: number | null;
  bizByRule: boolean;
  scheduleCLine: ScheduleCLineKey | null;
  businessAmount: number | null;
  receiptId: string | null;
  note: string | null;
  tags: string[];
  hasSplit: boolean;
};

export type BusinessSummary = {
  from: string;
  to: string;
  currency: Currency;
  business: number;
  personal: number | null;
  unmarked: number | null;
  businessCount: number;
  personalCount: number | null;
  unmarkedCount: number | null;
  businessIncome: number;
  /** Rows in other currencies, left out of the totals (no FX). Optional for older API builds. */
  otherCurrency?: { count: number; currencies: string[] };
};

export type ScheduleC = {
  year: number;
  currency: Currency;
  businessName: string;
  lines: Array<ScheduleCLineInfo & { amount: number; deductible: number; count: number }>;
  totalExpenses: number;
  totalDeductible: number;
  grossReceipts: number;
  unmapped: { amount: number; count: number };
  transactionCount: number;
  unmarkedCount: number | null;
  /** Business rows in other currencies, left out of the totals (no FX). Optional for older API builds. */
  otherCurrency?: { count: number; currencies: string[] };
  note: string;
};

export type BusinessRule = { id: string; merchant: string; use: BizUse; pct: number | null; scheduleCLine: ScheduleCLineKey | "none" | null; createdAt: string };

export type AccountantGrant = {
  id: string;
  email: string;
  status: "pending" | "expired" | "active" | "revoked";
  accountantName: string | null;
  invitedAt: string;
  expiresAt: string;
  acceptedAt: string | null;
  revokedAt: string | null;
  lastAccessAt: string | null;
};

export type AccountantClient = { ownerId: string; grantId: string; businessName: string; ownerName: string; since: string };

export type AccountantInvitePreview = {
  valid: boolean;
  code: null | "invalid_or_expired_token" | "wrong_account" | "cannot_accept_own_invite";
  businessName: string | null;
  ownerName: string | null;
  email: string | null;
};

// ---- bank linking (0008, behind BANK_LINKING) ----
export type BankConnectConfig =
  | { provider: "teller"; applicationId: string; environment: "sandbox" | "development" | "production"; products: string[]; connectJs: string; nonce: string }
  | { provider: "stripe"; publishableKey: string; connectJs: string; nonce: string };
export type BankConnection = {
  id: string;
  provider: string;
  institutionName: string | null;
  status: "active" | "reauth" | "revoked" | "error";
  lastSyncedAt: string | null;
  error: "reconnect_needed" | "account_locked" | "sync_failed" | null;
  createdAt: string;
  accounts: Array<{ id: string; label: string | null; kind: string; last4: string }>;
};
/** GET /bank/accounts (0009). balance uses the provider sign: > 0 = your money, < 0 = owed. */
export type LinkedAccount = {
  id: string;
  connectionId: string;
  connectionStatus: BankConnection["status"];
  institutionName: string | null;
  label: string | null;
  kind: "bank" | "credit_card" | "investment";
  subtype: string | null;
  last4: string;
  currency: string;
  includeInNetWorth: boolean;
  balance: number | null;
  balanceAsOf: string | null;
  refreshStatus: "pending" | "succeeded" | "failed" | null;
  lastRefreshRequestedAt: string | null;
  canRefresh: boolean;
};
export type LinkedAccounts = { accounts: LinkedAccount[]; manualRefreshHours: number; weeklyRefresh: boolean; nextManualRefreshAt: string | null };
export type BalanceRefreshResult = { started: number; skipped: number; nextManualRefreshAt: string | null; manualRefreshHours: number };
