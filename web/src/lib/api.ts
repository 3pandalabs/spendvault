"use client";

// Typed client for api/ROUTES.md. The whole web app is client-rendered and
// talks to the API straight from the browser: no server-side fetch means no
// orange-to-orange problem, and the API's bearer check stays the only
// authorization boundary.

import { APP_PAYMENTS_ERROR, APP_PAYMENTS_MESSAGE, isInAndroidApp, isPaymentRequest } from "./appPayments";
import type { AskReportBody } from "./askReport";
import type { BalanceTransferInput, BalanceTransferResult, CardBonus, CardBonusInput, CardFees, CardsOverview } from "./cardTypes";
import type {
  Account,
  Alert,
  BudgetTargets,
  FixedVariable,
  BillingPlans,
  BankConnectConfig,
  BankConnection,
  BalanceRefreshResult,
  LinkedAccounts,
  CalculatorKey,
  CalculatorPrefill,
  CalculatorScenario,
  ManualTransactionInput,
  ScenarioInputs,
  AuthResponse,
  AskAnswer,
  AskTurn,
  AskUsage,
  Budgets,
  CardCatalog,
  CardDue,
  CardRewards,
  RewardProfile,
  RewardProfileInput,
  CategoryInfo,
  CategoryRule,
  Goal,
  SavingRuleInput,
  SavingRules,
  PriceTrack,
  ReceiptCompare,
  RefundWatch,
  ReturnsOverview,
  SplitPart,
  TransactionPatch,
  Currency,
  Dashboard,
  Deals,
  SavingsOffers,
  Document,
  DocumentStatus,
  ExportData,
  ForwardingSetup,
  Household,
  Institution,
  InvitePreview,
  Me,
  MePatch,
  NetWorth,
  NetWorthItem,
  Page,
  PdfPassword,
  Receipt,
  ReceiptDetail,
  ReceiptPatch,
  Savings,
  Subscriptions,
  Transaction,
  TransactionDetail,
  TransactionFilter,
  WhatsappLink,
  AccountantClient,
  AccountantGrant,
  AccountantInvitePreview,
  BizTransaction,
  BizUse,
  BusinessLines,
  BusinessProfile,
  BusinessRule,
  BusinessSummary,
  ScheduleC,
  ScheduleCLineKey,
} from "./types";

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:8080";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

// Codes the API puts in `error` or `code` that deserve friendlier copy.
const MESSAGE_COPY: Record<string, string> = {
  invalid_credentials: "That password is wrong. Try again.",
  registration_failed: "Couldn't create that account. Try signing in instead.",
  invalid_or_expired_token: "That link has expired or already been used. Ask for a new one.",
  original_deleted: "The original file was deleted after parsing, so it can't be retried. Upload it again.",
  whatsapp_unavailable: "WhatsApp isn't switched on yet. Use email forwarding or upload for now.",
  rate_limited: "You're doing that too often. Wait a minute and try again.",
  already_member: "That person is already in your household.",
  household_full: "A household can have up to 4 people (including pending invites).",
  cannot_invite_self: "That's your own email. Invite your partner's address instead.",
  wrong_account: "This invite was sent to a different email address. Sign in with that address to join.",
  already_in_household: "You're already in a household. Leave it first to join this one.",
  invalid_category: "That category can't have a budget.",
  transaction_already_linked: "That transaction already has a receipt. Unlink it there first.",
  llm_unavailable: "AI reading isn't switched on yet. Type the total instead.",
  unsupported_file_type: "That file type isn't supported here.",
  split_must_add_up: "The parts have to add up to the full amount.",
  split_needs_2_to_10_parts: "A split needs between 2 and 10 parts.",
  split_needs_2_categories: "Pick at least two different categories.",
  split_debits_only: "Only charges can be split.",
  already_returned: "This purchase is already marked as returned.",
  refund_debits_only: "Only charges can be returned.",
  amount_required: "Enter the refund amount you expect.",
  too_many_goals: "You can have up to 20 goals.",
  too_many_rules: "You can have up to 10 saving rules.",
  match_or_category_required: "Enter a merchant or pick a category.",
  invalid_amount: "Enter an amount (payday rules take 1 to 50 percent).",
  invalid_rule_category: "Pick a spending category.",
  nothing_owed: "Nothing is owed to this goal right now.",
  ask_limit_reached: "That's today's 20 questions. Ask again tomorrow.",
  ask_failed: "Couldn't get an answer just now. Try again in a moment.",
  invalid_tag: "Pick one of the tax tags.",
  plus_required: "That's part of SpendVault Plus. See Plan to upgrade.",
  [APP_PAYMENTS_ERROR]: APP_PAYMENTS_MESSAGE,
  billing_off: "Paid plans aren't switched on yet. Everything is included for now.",
  billing_unavailable: "Upgrading isn't available just yet. Try again later.",
  billing_failed: "Couldn't reach the payment page. Try again in a moment.",
  already_plus: "You're already on SpendVault Plus.",
  no_subscription: "There's no subscription to manage yet.",
  not_manual: "Only transactions you added by hand can be edited or deleted here.",
  merchant_required: "Add where you spent it.",
  invalid_date: "Pick a real date, up to today.",
  accountant_read_only: "You have read-only access to this business.",
  accountant_route_not_allowed: "That isn't part of the business records you were given access to.",
  already_has_access: "That accountant already has access.",
  too_many_accountants: "You can give up to 5 people accountant access.",
  cannot_accept_own_invite: "That's your own invite. Send it to your accountant's email.",
  invalid_range: "The start date has to be before the end date.",
  range_too_long: "Pick a range of up to 3 years.",
  bank_unavailable: "Bank connections aren't available right now. Email forwarding and uploads still work.",
  invalid_nonce: "That bank sign-in took too long. Start again.",
  invalid_enrollment: "Your bank connection couldn't be confirmed. Try connecting again.",
  bank_failed: "Couldn't reach the bank connection service. Try again in a moment.",
  refresh_too_soon: "Balances were refreshed recently. Each account can be refreshed once every 6 hours.",
};

/** The API said this needs SpendVault Plus (HTTP 402). */
export const isPlusRequired = (e: unknown) => e instanceof ApiError && (e.status === 402 || e.code === "plus_required" || e.message === "plus_required");

/** Human message for any thrown value. */
export function errorMessage(e: unknown): string {
  // Android app: no "upgrade" steering (lib/appPayments.ts).
  if (isPlusRequired(e) && isInAndroidApp()) return `That's part of SpendVault Plus. ${APP_PAYMENTS_MESSAGE}`;
  if (e instanceof ApiError) {
    const copy = MESSAGE_COPY[e.code ?? ""] ?? MESSAGE_COPY[e.message];
    if (copy) return copy;
    if (e.status === 429) return MESSAGE_COPY.rate_limited;
    if (e.status === 404) return "Not found. It may have been deleted.";
    if (e.status === 413) return "That file is too big. Each file can be up to 10 MB.";
    if (e.message && e.message !== "request_failed") return e.message;
    return "Something went wrong.";
  }
  if (e instanceof TypeError) return "Couldn't reach the server. Check your connection and try again.";
  if (e instanceof Error && e.message) return e.message;
  return "Something went wrong.";
}

// ---- tokens ----

const ACCESS_KEY = "sv_access_token";
const REFRESH_KEY = "sv_refresh_token";
const TOKEN_EVENT = "sv-tokens";

export function getTokens() {
  if (typeof window === "undefined") return { access: null, refresh: null };
  try {
    return {
      access: window.localStorage.getItem(ACCESS_KEY),
      refresh: window.localStorage.getItem(REFRESH_KEY),
    };
  } catch {
    return { access: null, refresh: null };
  }
}

export function setTokens(access: string, refresh: string) {
  try {
    window.localStorage.setItem(ACCESS_KEY, access);
    window.localStorage.setItem(REFRESH_KEY, refresh);
  } catch {
    /* storage blocked: the session lasts for this page only */
  }
  window.dispatchEvent(new Event(TOKEN_EVENT));
}

export function clearTokens() {
  try {
    window.localStorage.removeItem(ACCESS_KEY);
    window.localStorage.removeItem(REFRESH_KEY);
  } catch {
    /* ignore */
  }
  window.dispatchEvent(new Event(TOKEN_EVENT));
}

/** Subscribe to token changes in this tab and others (for useSyncExternalStore). */
export function subscribeTokens(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(TOKEN_EVENT, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(TOKEN_EVENT, onChange);
  };
}

// One refresh in flight at a time: refresh tokens rotate, so two parallel 401s
// each spending the same refresh token would log the user out.
let refreshing: Promise<string | null> | null = null;

function refreshTokens(): Promise<string | null> {
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const { refresh } = getTokens();
    if (!refresh) return null;
    try {
      const res = await fetch(`${API_URL}/auth/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ refreshToken: refresh }),
      });
      if (!res.ok) {
        clearTokens();
        return null;
      }
      const data = (await res.json()) as AuthResponse;
      setTokens(data.accessToken, data.refreshToken);
      return data.accessToken;
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

async function isCredentialError(res: Response): Promise<boolean> {
  const body = (await res.clone().json().catch(() => null)) as { error?: string; code?: string } | null;
  return body?.code === "invalid_credentials" || body?.error === "invalid_credentials";
}

async function toError(res: Response): Promise<ApiError> {
  const body = (await res.json().catch(() => null)) as { error?: string; code?: string } | null;
  return new ApiError(res.status, body?.error ?? "request_failed", body?.code ?? body?.error);
}

/** `client` = an owner id: read their business data as their accountant (X-SpendVault-Client, GET only). */
type Opts = { method?: string; body?: unknown; form?: FormData; auth?: boolean; client?: string | null };

async function call<T>(path: string, { method = "GET", body, form, auth = true, client }: Opts = {}): Promise<T> {
  const send = (token: string | null) =>
    fetch(`${API_URL}${path}`, {
      method,
      headers: {
        ...(client ? { "x-spendvault-client": client } : {}),
        // Only when there IS a JSON body: Fastify rejects a declared-JSON empty
        // body (FST_ERR_CTP_EMPTY_JSON_BODY). FormData sets its own boundary.
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...(auth && token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
    });

  let res = await send(auth ? getTokens().access : null);
  // A 401 that names wrong credentials (DELETE /me with a bad password) is an
  // answer, not an expired token: don't burn a refresh on it.
  if (auth && res.status === 401 && !(await isCredentialError(res))) {
    const fresh = await refreshTokens();
    if (!fresh) throw new ApiError(401, "Your session has ended. Please sign in again.", "session_ended");
    res = await send(fresh);
  }
  if (!res.ok) throw await toError(res);
  return res.status === 204 ? (undefined as T) : ((await res.json()) as T);
}

function qs(params: Record<string, string | number | boolean | undefined | null>) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") u.set(k, String(v));
  const s = u.toString();
  return s ? `?${s}` : "";
}

const enc = encodeURIComponent;

// ---- auth ----

export const signup = (b: { email: string; password: string; displayName: string; baseCurrency?: Currency }) =>
  call<AuthResponse>("/auth/signup", { method: "POST", body: b, auth: false });
export const login = (b: { email: string; password: string }) =>
  call<AuthResponse>("/auth/login", { method: "POST", body: b, auth: false });
export async function logout() {
  const { refresh } = getTokens();
  try {
    if (refresh) await call<void>("/auth/logout", { method: "POST", body: { refreshToken: refresh } });
  } finally {
    clearTokens();
  }
}
/** → 204 always (no account enumeration). The email links to /reset-password?token=… */
export const requestPasswordReset = (email: string) =>
  call<void>("/auth/password-reset/request", { method: "POST", body: { email }, auth: false });
export const confirmPasswordReset = (token: string, password: string) =>
  call<void>("/auth/password-reset/confirm", { method: "POST", body: { token, password }, auth: false });

// ---- me / setup ----

export const getMe = () => call<Me>("/me");
export const updateMe = (b: MePatch) => call<Me>("/me", { method: "PATCH", body: b });
export const deleteMe = (password: string) => call<void>("/me", { method: "DELETE", body: { password } });
export const exportMe = () => call<ExportData>("/me/export");
export const getForwarding = () => call<ForwardingSetup>("/setup/forwarding");
/** Gmail's filter import file, pre-filled with the user's own address. */
export const downloadGmailFilter = () => downloadAuthed("/setup/gmail-filter.xml", "mailFilters.xml");

// ---- passwords / institutions ----

export const listPasswords = () => call<{ items: PdfPassword[] }>("/pdf-passwords");
export const addPassword = (b: { institution?: string | null; label: string; password: string }) =>
  call<PdfPassword>("/pdf-passwords", { method: "POST", body: b });
export const deletePassword = (id: string) => call<void>(`/pdf-passwords/${enc(id)}`, { method: "DELETE" });
export const listInstitutions = () => call<{ items: Institution[] }>("/institutions", { auth: false });

// ---- documents ----

export const listDocuments = (p: { status?: DocumentStatus; limit?: number; cursor?: string | null } = {}) =>
  call<Page<Document>>(`/documents${qs(p)}`);
export const getDocument = (id: string) => call<Document>(`/documents/${enc(id)}`);
export function uploadDocuments(
  files: File[],
  opts: { source?: "upload" | "share"; kind?: "receipt"; password?: string; savePassword?: boolean } = {},
) {
  const form = new FormData();
  for (const f of files) form.append("file", f, f.name);
  form.append("source", opts.source ?? "upload");
  if (opts.kind) form.append("kind", opts.kind);
  if (opts.password) {
    form.append("password", opts.password);
    form.append("savePassword", opts.savePassword ? "true" : "false");
  }
  // duplicate: this exact file was already uploaded (the existing document comes back).
  return call<{ items: Array<Document & { duplicate?: boolean }> }>("/documents", { method: "POST", form });
}
export const retryDocument = (id: string, b: { password?: string; savePassword?: boolean } = {}) =>
  call<Document>(`/documents/${enc(id)}/retry`, { method: "POST", body: b });
export const deleteDocument = (id: string, deleteTransactions: boolean) =>
  call<void>(`/documents/${enc(id)}${qs({ deleteTransactions })}`, { method: "DELETE" });

// ---- accounts / transactions ----

export const listAccounts = () => call<{ items: Account[] }>("/accounts");
export const updateAccount = (id: string, label: string | null) =>
  call<Account>(`/accounts/${enc(id)}`, { method: "PATCH", body: { label } });
export const setAccountInNetWorth = (id: string, includeInNetWorth: boolean) =>
  call<Account>(`/accounts/${enc(id)}`, { method: "PATCH", body: { includeInNetWorth } });
export const listTransactions = (f: TransactionFilter = {}) => call<Page<Transaction>>(`/transactions${qs(f)}`);
export const addManualTransaction = (b: ManualTransactionInput) => call<Transaction>("/transactions", { method: "POST", body: b });
export const updateManualTransaction = (id: string, b: Partial<ManualTransactionInput>) => call<Transaction>(`/transactions/${enc(id)}`, { method: "PATCH", body: b });
export const deleteManualTransaction = (id: string) => call<void>(`/transactions/${enc(id)}`, { method: "DELETE" });
export const updateTransaction = (id: string, b: TransactionPatch) => call<Transaction>(`/transactions/${enc(id)}`, { method: "PATCH", body: b });
export const setSplits = (id: string, parts: SplitPart[]) => call<{ parts: SplitPart[] }>(`/transactions/${enc(id)}/splits`, { method: "PUT", body: { parts } });
export const clearSplits = (id: string) => call<void>(`/transactions/${enc(id)}/splits`, { method: "DELETE" });
export const listTags = () => call<{ items: Array<{ tag: string; count: number }> }>("/tags");
export const listCategoryRules = () => call<{ items: CategoryRule[] }>("/category-rules");
export const addCategoryRule = (b: { merchant: string; category: string; applyToPast?: boolean }) =>
  call<{ rule: CategoryRule; updated: number }>("/category-rules", { method: "POST", body: b });
export const deleteCategoryRule = (id: string) => call<void>(`/category-rules/${enc(id)}`, { method: "DELETE" });
export const listCategories = () => call<{ items: CategoryInfo[] }>("/categories", { auth: false });
export const getTransaction = (id: string) => call<TransactionDetail>(`/transactions/${enc(id)}`);

// ---- receipts ----

export const listReceipts = (p: { match?: "all" | "matched" | "unmatched"; limit?: number; cursor?: string | null } = {}) =>
  call<Page<Receipt>>(`/receipts${qs(p)}`);
export const getReceipt = (id: string) => call<ReceiptDetail>(`/receipts/${enc(id)}`);
export const updateReceipt = (id: string, b: ReceiptPatch) => call<ReceiptDetail>(`/receipts/${enc(id)}`, { method: "PATCH", body: b });
export const updateReceiptItem = (id: string, itemId: string, category: string) =>
  call<ReceiptDetail>(`/receipts/${enc(id)}/items/${enc(itemId)}`, { method: "PATCH", body: { category } });
export const setReceiptItemTags = (id: string, itemId: string, tags: string[]) =>
  call<ReceiptDetail>(`/receipts/${enc(id)}/items/${enc(itemId)}`, { method: "PATCH", body: { tags } });
export const getPriceTracks = (p: { q?: string; limit?: number } = {}) => call<{ items: PriceTrack[] }>(`/receipts/prices${qs(p)}`);
/** "Could this be cheaper?" from the user's own receipts (Plus, same gate as the price tracker). */
export const getReceiptCompare = (id: string) => call<ReceiptCompare>(`/receipts/${enc(id)}/compare`);
export const getReturns = () => call<ReturnsOverview>("/receipts/returns");
export const receiptCandidates = (id: string) => call<{ items: Array<Transaction & { score: number }> }>(`/receipts/${enc(id)}/candidates`);
export const linkReceipt = (id: string, transactionId: string) =>
  call<ReceiptDetail>(`/receipts/${enc(id)}/link`, { method: "POST", body: { transactionId } });
export const confirmReceipt = (id: string) => call<ReceiptDetail>(`/receipts/${enc(id)}/confirm`, { method: "POST" });
export const unlinkReceipt = (id: string) => call<ReceiptDetail>(`/receipts/${enc(id)}/unlink`, { method: "POST" });
export const extractReceipt = (id: string) => call<ReceiptDetail>(`/receipts/${enc(id)}/extract`, { method: "POST" });
export const rematchReceipts = () => call<{ matched: number }>("/receipts/rematch", { method: "POST" });
/** "Keep both": not a duplicate after all (0018). */
export const keepReceipt = (id: string) => call<ReceiptDetail>(`/receipts/${enc(id)}/keep`, { method: "POST" });
export const deleteReceipt = (id: string) => call<void>(`/receipts/${enc(id)}`, { method: "DELETE" });

/** The decrypted receipt image as a blob (bearer-authenticated, so no plain <img src>). */
export async function fetchReceiptImage(id: string, client?: string | null): Promise<Blob> {
  const path = client !== undefined ? `/business/receipts/${enc(id)}/image` : `/receipts/${enc(id)}/image`;
  const send = (token: string | null) =>
    fetch(`${API_URL}${path}`, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(client ? { "x-spendvault-client": client } : {}) }, cache: "no-store" });
  let res = await send(getTokens().access);
  if (res.status === 401) {
    const fresh = await refreshTokens();
    if (!fresh) throw new ApiError(401, "Your session has ended. Please sign in again.", "session_ended");
    res = await send(fresh);
  }
  if (!res.ok) throw await toError(res);
  return res.blob();
}

// ---- dashboard / alerts / savings ----

export const getDashboard = (month?: string, scope?: { scope?: "me" | "household"; member?: string }) =>
  call<Dashboard>(`/dashboard${qs({ month, scope: scope?.scope, member: scope?.member })}`);
export const listAlerts = (p: { includeDismissed?: boolean; limit?: number } = {}) =>
  call<{ items: Alert[] }>(`/alerts${qs(p)}`);
export const dismissAlert = (id: string) => call<void>(`/alerts/${enc(id)}/dismiss`, { method: "POST" });
export const recomputeAlerts = () => call<{ created: number }>("/alerts/recompute", { method: "POST" });
export const getSavings = () => call<Savings>("/savings");
export const getSubscriptions = () => call<Subscriptions>("/subscriptions");

// ---- better deals (0007; 404 unless DEALS_ENABLED) ----

export const getDeals = () => call<Deals>("/deals");
export const dismissDeal = (offerId: string) => call<void>(`/deals/${encodeURIComponent(offerId)}/dismiss`, { method: "POST" });
export const restoreDeals = () => call<void>("/deals/dismissals", { method: "DELETE" });
/** Outbound partner link: the API counts the click, then redirects. */
export const dealHref = (goPath: string) => `${API_URL}${goPath}`;
export const getSavingsOffers = () => call<SavingsOffers>("/savings-offers");

// ---- budgets / net worth ----

export const getBudgets = (month?: string) => call<Budgets>(`/budgets${qs({ month })}`);
/** 0017: median-of-3-months targets; nothing is saved. */
export const getBudgetTargets = () => call<BudgetTargets>("/budgets/suggestions");
/** 0017: fixed (recurring + card fees) vs variable spend for a period. */
export const getFixedVariable = (month?: string) => call<FixedVariable>(`/reports/fixed-variable${qs({ month })}`);
export const setBudget = (category: string, amount: number) => call<Budgets>(`/budgets/${enc(category)}`, { method: "PUT", body: { amount } });
export const deleteBudget = (category: string) => call<void>(`/budgets/${enc(category)}`, { method: "DELETE" });
export const setBudgetRollover = (category: string, r: { unspent: boolean; overspend: boolean }) =>
  call<Budgets>(`/budgets/${enc(category)}/rollover`, { method: "PUT", body: r });
export const setMonthlyRollover = (r: { unspent: boolean; overspend: boolean }) => call<Budgets>("/budgets-total/rollover", { method: "PUT", body: r });
export const setMonthlyBudget = (amount: number | null) => call<Budgets>("/budgets-total", { method: "PUT", body: { amount } });
export const getNetWorth = () => call<NetWorth>("/net-worth");
export const addNetWorthItem = (b: Omit<NetWorthItem, "id" | "updatedAt">) => call<NetWorthItem>("/net-worth/items", { method: "POST", body: b });
export const updateNetWorthItem = (id: string, b: Partial<Omit<NetWorthItem, "id" | "updatedAt">>) =>
  call<NetWorthItem>(`/net-worth/items/${enc(id)}`, { method: "PATCH", body: b });
export const deleteNetWorthItem = (id: string) => call<void>(`/net-worth/items/${enc(id)}`, { method: "DELETE" });

// ---- household ----

export const getHousehold = () => call<{ household: Household | null }>("/household");
export const inviteToHousehold = (email: string) => call<{ emailed: boolean; household: Household }>("/household/invites", { method: "POST", body: { email } });
export const cancelHouseholdInvite = (id: string) => call<void>(`/household/invites/${enc(id)}`, { method: "DELETE" });
export const previewHouseholdInvite = (token: string) => call<InvitePreview>(`/household/join${qs({ token })}`);
export const joinHousehold = (token: string) => call<{ household: Household }>("/household/join", { method: "POST", body: { token } });
export const leaveHousehold = () => call<void>("/household/members/me", { method: "DELETE" });

/** Downloads a bearer-authenticated file (CSV export) via a temporary blob link. */
export async function downloadAuthed(path: string, filename: string, client?: string | null): Promise<void> {
  const send = (token: string | null) =>
    fetch(`${API_URL}${path}`, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(client ? { "x-spendvault-client": client } : {}) }, cache: "no-store" });
  let res = await send(getTokens().access);
  if (res.status === 401) {
    const fresh = await refreshTokens();
    if (!fresh) throw new ApiError(401, "Your session has ended. Please sign in again.", "session_ended");
    res = await send(fresh);
  }
  if (!res.ok) throw await toError(res);
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// ---- cards / refunds / goals / ask ----

export const getCards = () => call<{ items: CardDue[] }>("/cards");
export const getCardCatalog = () => call<CardCatalog>("/cards/catalog");
export const getCardRewards = () => call<CardRewards>("/cards/rewards");
export const putCardRewards = (accountId: string, body: RewardProfileInput) => call<RewardProfile>(`/cards/${enc(accountId)}/rewards`, { method: "PUT", body });
export const deleteCardRewards = (accountId: string) => call<void>(`/cards/${enc(accountId)}/rewards`, { method: "DELETE" });
export const listRefunds = () => call<{ items: RefundWatch[] }>("/refunds");
export const markReturned = (b: { transactionId?: string; receiptId?: string; returnedOn?: string; amount?: number }) =>
  call<RefundWatch>("/refunds", { method: "POST", body: b });
export const closeRefund = (id: string) => call<RefundWatch>(`/refunds/${enc(id)}/close`, { method: "POST" });
export const deleteRefund = (id: string) => call<void>(`/refunds/${enc(id)}`, { method: "DELETE" });
export const listGoals = () => call<{ currency: string; items: Goal[] }>("/goals");
export const createGoal = (b: { name: string; targetAmount: number; targetDate?: string | null; startingAmount?: number }) =>
  call<Goal>("/goals", { method: "POST", body: b });
export const updateGoal = (id: string, b: { name?: string; targetAmount?: number; targetDate?: string | null }) =>
  call<Goal>(`/goals/${enc(id)}`, { method: "PATCH", body: b });
export const deleteGoal = (id: string) => call<void>(`/goals/${enc(id)}`, { method: "DELETE" });
export const addContribution = (id: string, b: { amount: number; contributedOn?: string; note?: string | null }) =>
  call<Goal>(`/goals/${enc(id)}/contributions`, { method: "POST", body: b });
export const deleteContribution = (id: string, cid: string) => call<Goal>(`/goals/${enc(id)}/contributions/${enc(cid)}`, { method: "DELETE" });
export const listSavingRules = () => call<SavingRules>("/saving-rules");
export const createSavingRule = (b: SavingRuleInput) => call<SavingRules>("/saving-rules", { method: "POST", body: b });
export const updateSavingRule = (id: string, b: { active?: boolean; amount?: number; minAmount?: number | null; match?: string | null; category?: string | null }) =>
  call<SavingRules>(`/saving-rules/${enc(id)}`, { method: "PATCH", body: b });
export const deleteSavingRule = (id: string) => call<void>(`/saving-rules/${enc(id)}`, { method: "DELETE" });
export const settleSavingRules = (goalId: string) => call<SavingRules>("/saving-rules/settle", { method: "POST", body: { goalId } });
export const getAskUsage = () => call<AskUsage>("/ask/usage");
export const ask = (question: string, history: AskTurn[] = []) => call<AskAnswer>("/ask", { method: "POST", body: { question, history } });
/** → 204. Flags an AI answer; never sends the question or answer text. */
export const reportAskAnswer = (body: AskReportBody) => call<void>("/ask/report", { method: "POST", body });

// ---- whatsapp ----

// ---- SpendVault Plus + calculators (0004/0005) ----

export const getBillingPlans = () => call<BillingPlans>("/billing/plans", { auth: false });
// Refused inside the Android app before any request (no checkout session is created).
function refuseInApp(path: string) {
  if (isInAndroidApp() && isPaymentRequest("POST", path)) throw new ApiError(403, APP_PAYMENTS_ERROR, APP_PAYMENTS_ERROR);
}
export const startCheckout = (interval: "month" | "year") => {
  refuseInApp("/billing/checkout");
  return call<{ url: string }>("/billing/checkout", { method: "POST", body: { interval } });
};
export const openBillingPortal = () => {
  refuseInApp("/billing/portal");
  return call<{ url: string }>("/billing/portal", { method: "POST" });
};
export const getCalculatorPrefill = () => call<CalculatorPrefill>("/calculators/prefill");
export const listScenarios = () => call<{ items: CalculatorScenario[] }>("/calculator-scenarios");
export const saveScenario = (calculator: CalculatorKey, inputs: ScenarioInputs) =>
  call<CalculatorScenario>(`/calculator-scenarios/${enc(calculator)}`, { method: "PUT", body: { inputs } });
export const deleteScenario = (calculator: CalculatorKey) => call<void>(`/calculator-scenarios/${enc(calculator)}`, { method: "DELETE" });

export const linkWhatsapp = () => call<WhatsappLink>("/whatsapp/link", { method: "POST" });
export const unlinkWhatsapp = () => call<void>("/whatsapp/link", { method: "DELETE" });

// ---- bank linking (0008, BANK_LINKING) ----

export const getBankConfig = () => call<BankConnectConfig>("/bank/config");
export const enrollBank = (provider: BankConnectConfig["provider"], nonce: string, enrollment: unknown) => call<BankConnection>("/bank/enroll", { method: "POST", body: { provider, nonce, enrollment } });
export const startBankSession = () => call<{ clientSecret: string }>("/bank/session", { method: "POST" });
export const listBankConnections = () => call<{ connections: BankConnection[] }>("/bank/connections");
export const deleteBankConnection = (id: string) => call<{ providerRevoked: boolean }>(`/bank/connections/${enc(id)}`, { method: "DELETE" });
export const listLinkedAccounts = () => call<LinkedAccounts>("/bank/accounts");
export const refreshBankBalances = () => call<BalanceRefreshResult>("/bank/balances/refresh", { method: "POST" });

// ---- business mode (0006) ----
// `client` (an owner id) = read that business as their accountant; null/undefined = your own.

type Range = { year?: number; from?: string; to?: string };
export const getBusinessProfile = (client?: string | null) => call<BusinessProfile>("/business/profile", { client });
export const getBusinessLines = (client?: string | null) => call<BusinessLines>("/business/lines", { client });
export const listBusinessTransactions = (p: Range & { use?: "business" | "personal" | "split" | "unmarked" | "all"; q?: string; limit?: number; cursor?: string | null }, client?: string | null) =>
  call<{ from: string; to: string; items: BizTransaction[]; nextCursor: string | null }>(`/business/transactions${qs(p)}`, { client });
export const getBusinessSummary = (p: Range & { month?: string }, client?: string | null) => call<BusinessSummary>(`/business/summary${qs(p)}`, { client });
export const getScheduleC = (year: number, client?: string | null) => call<ScheduleC>(`/business/schedule-c${qs({ year })}`, { client });
export const getBusinessReceipt = (id: string, client?: string | null) => call<ReceiptDetail>(`/business/receipts/${enc(id)}`, { client });
export const downloadBusinessExport = (kind: "quickbooks" | "xero" | "accountant", p: Range & { businessOnly?: boolean }, client?: string | null) => {
  const tag = p.year ? String(p.year) : `${p.from ?? ""}_${p.to ?? ""}`;
  return downloadAuthed(`/business/export/${kind}.csv${qs(p)}`, `spendvault-${kind}-${tag}.csv`, client);
};
export const markTransactions = (b: { ids: string[]; use?: BizUse | null; pct?: number; scheduleCLine?: ScheduleCLineKey | "none" | null }) =>
  call<{ updated: number }>("/business/transactions/mark", { method: "PUT", body: b });
export const listBusinessRules = () => call<{ items: BusinessRule[] }>("/business/rules");
export const addBusinessRule = (b: { merchant: string; use: BizUse; pct?: number; scheduleCLine?: ScheduleCLineKey | "none" | null }) =>
  call<{ rule: BusinessRule; matched: number }>("/business/rules", { method: "POST", body: b });
export const deleteBusinessRule = (id: string) => call<void>(`/business/rules/${enc(id)}`, { method: "DELETE" });
export const listAccountants = () => call<{ items: AccountantGrant[] }>("/business/accountants");
export const inviteAccountant = (email: string) => call<{ emailed: boolean; items: AccountantGrant[] }>("/business/accountants", { method: "POST", body: { email } });
export const revokeAccountant = (id: string) => call<void>(`/business/accountants/${enc(id)}`, { method: "DELETE" });
export const listClients = () => call<{ items: AccountantClient[] }>("/accountant/clients");
export const leaveClient = (ownerId: string) => call<void>(`/accountant/clients/${enc(ownerId)}`, { method: "DELETE" });
export const previewAccountantInvite = (token: string) => call<AccountantInvitePreview>(`/accountant/join${qs({ token })}`);
export const acceptAccountantInvite = (token: string) => call<{ ownerId: string; clients: AccountantClient[] }>("/accountant/join", { method: "POST", body: { token } });

// ---- card batch 2 (0026) ----
export const getCardsOverview = () => call<CardsOverview>("/cards/overview");
export const setCardApr = (accountId: string, apr: number | null) => call<{ accountId: string; apr: number | null }>(`/cards/${enc(accountId)}/apr`, { method: "PUT", body: { apr } });
export const getCardFees = () => call<CardFees>("/cards/fees");
export const calcBalanceTransfer = (b: BalanceTransferInput) => call<BalanceTransferResult>("/cards/balance-transfer", { method: "POST", body: b });
export const listCardBonuses = () => call<{ items: CardBonus[] }>("/cards/bonuses");
export const setCardBonus = (accountId: string, b: CardBonusInput) => call<CardBonus>(`/cards/${enc(accountId)}/bonus`, { method: "PUT", body: b });
export const deleteCardBonus = (accountId: string) => call<void>(`/cards/${enc(accountId)}/bonus`, { method: "DELETE" });
