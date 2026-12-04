// DB side of the insights engine: loads rows for the pure analytics modules.
// (Imports db; the pure modules in this folder never import this file.)
import { and, asc, eq, gte, isNull, lte, sql } from "drizzle-orm";
import type { NetWorthAccountInput, NetWorthItemInput } from "./networth.js";
import { db } from "../../db/index.js";
import { accounts, alerts, budgets, documents, netWorthItems, transactions } from "../../db/schema.js";
import { institutionName } from "../institutions.js";
import { num, toNum } from "../money.js";
import { addDays, type Txn } from "./util.js";
import { monthStartOf, paydayDates, PAYDAY_LOOKBACK_DAYS, resolveMonthStart, type PeriodBasisInfo } from "./period.js";
import type { BudgetInput, Rollover } from "./budgets.js";

/**
 * Non-superseded, POSTED transactions of one currency, optionally bounded by date:
 * the input of every spend view. Pending bank rows (0012) are left out until they
 * post; `loadPendingTxns` reads those for the Overview "Pending" line.
 */
export async function loadTxns(userId: string, currency: string, from?: string, to?: string): Promise<Txn[]> {
  return selectTxns(userId, currency, false, from, to);
}

/** Pending bank rows (0012) of one currency, optionally bounded by date. Never counted as spend. */
export async function loadPendingTxns(userId: string, currency: string, from?: string, to?: string): Promise<Txn[]> {
  return selectTxns(userId, currency, true, from, to);
}

async function selectTxns(userId: string, currency: string, pending: boolean, from?: string, to?: string): Promise<Txn[]> {
  const rows = await db
    .select({
      id: transactions.id,
      accountId: transactions.accountId,
      postedOn: transactions.postedOn,
      merchant: transactions.merchant,
      category: transactions.category,
      amount: transactions.amount,
      direction: transactions.direction,
      currency: transactions.currency,
      descriptionRaw: transactions.descriptionRaw,
      sourceKind: transactions.sourceKind,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, userId),
        isNull(transactions.supersededBy),
        eq(transactions.pending, pending),
        eq(transactions.currency, currency),
        from ? gte(transactions.postedOn, from) : undefined,
        to ? lte(transactions.postedOn, to) : undefined,
      ),
    )
    .orderBy(asc(transactions.postedOn), asc(transactions.id));
  return rows.map((r) => ({ ...r, amount: num(r.amount), direction: r.direction === "credit" ? "credit" : "debit" }));
}

/**
 * Months with any non-superseded, posted transaction in the currency, newest first.
 * `startDay` (0017 budget month, period.ts): keys are period keys (dates shifted back startDay − 1 days).
 */
export async function loadAvailableMonths(userId: string, currency: string, startDay = 1): Promise<string[]> {
  const shift = Math.max(0, Math.min(27, Math.trunc(startDay) - 1));
  const rows = await db.execute<{ m: string }>(sql`
    SELECT DISTINCT to_char(posted_on - ${shift}::int, 'YYYY-MM') AS m FROM transactions
    WHERE user_id = ${userId} AND superseded_by IS NULL AND pending = false AND currency = ${currency}
    ORDER BY m DESC`);
  return rows.rows.map((r) => r.m);
}

/**
 * The budget month in use (0017): the user's setting resolved against their recent
 * income for `payday` (one small query only then). `recent` = rows already loaded
 * that cover the payday look-back, to skip the query.
 */
export async function loadPeriodInfo(
  userId: string,
  currency: string,
  today: string,
  u: { monthStartKind: string | null; monthStartDay: number | null },
  recent?: readonly Txn[],
): Promise<PeriodBasisInfo> {
  const ms = monthStartOf(u.monthStartKind, u.monthStartDay);
  if (ms.kind !== "payday") return resolveMonthStart(ms);
  const rows = recent ?? (await loadTxns(userId, currency, addDays(today, -PAYDAY_LOOKBACK_DAYS), today));
  return resolveMonthStart(ms, paydayDates(rows, currency, today));
}

type AccountRow = typeof accounts.$inferSelect;

export function accountLabel(a: Pick<AccountRow, "label" | "institution" | "kind" | "last4"> & { institutionName?: string | null }): string {
  if (a.label) return a.label;
  const inst = institutionName(a.institution) ?? a.institutionName ?? (a.institution === "unknown" ? "Account" : a.institution);
  const kind = a.kind === "credit_card" ? " card" : a.kind === "bank" ? " account" : a.kind === "investment" ? " investments" : "";
  return `${inst}${kind}${a.last4 ? ` ••${a.last4}` : ""}`;
}

export async function loadAccountLabels(userId: string): Promise<Array<{ id: string; label: string }>> {
  const rows = await db.select().from(accounts).where(eq(accounts.userId, userId));
  return rows.map((a) => ({ id: a.id, label: accountLabel(a) }));
}

type AlertRow = typeof alerts.$inferSelect;

/** The `Alert` shape from ROUTES.md. */
export function alertView(a: AlertRow) {
  return {
    id: a.id,
    kind: a.kind,
    title: a.title,
    body: a.body,
    category: a.category,
    merchant: a.merchant,
    amount: toNum(a.amount),
    baseline: toNum(a.baseline),
    periodStart: a.periodStart,
    createdAt: a.createdAt.toISOString(),
    dismissedAt: a.dismissedAt ? a.dismissedAt.toISOString() : null,
  };
}

/** Category budgets (base currency) with their rollover settings (0005). */
export async function loadBudgets(userId: string): Promise<BudgetInput[]> {
  const rows = await db.select().from(budgets).where(eq(budgets.userId, userId));
  return rows.map((r) => ({
    category: r.category,
    amount: num(r.amount),
    rollover: { unspent: r.rolloverUnspent, overspend: r.rolloverOverspend, since: r.rolloverSince },
  }));
}

/** The overall monthly budget's rollover settings from a users row. */
export const monthlyRolloverOf = (u: { budgetRolloverUnspent: boolean; budgetRolloverOverspend: boolean; budgetRolloverSince: string | null }): Rollover => ({
  unspent: u.budgetRolloverUnspent,
  overspend: u.budgetRolloverOverspend,
  since: u.budgetRolloverSince,
});

/**
 * Accounts with the closing balance of their latest parsed statement (by
 * period end, then processing time) and their linked balance (0009), plus the
 * manual net-worth items.
 */
export async function loadNetWorthInputs(userId: string): Promise<{ accounts: NetWorthAccountInput[]; items: NetWorthItemInput[] }> {
  const [acctRows, latest, itemRows] = await Promise.all([
    db.select().from(accounts).where(eq(accounts.userId, userId)),
    db.execute<{ account_id: string; closing_balance: string; as_of: string }>(sql`
      SELECT DISTINCT ON (account_id) account_id, closing_balance::text,
             coalesce(period_end, processed_at::date, created_at::date)::text AS as_of
      FROM ${documents}
      WHERE user_id = ${userId} AND account_id IS NOT NULL AND kind = 'statement' AND status = 'parsed'
        AND closing_balance IS NOT NULL
      ORDER BY account_id, period_end DESC NULLS LAST, processed_at DESC NULLS LAST`),
    db.select().from(netWorthItems).where(eq(netWorthItems.userId, userId)).orderBy(asc(netWorthItems.createdAt)),
  ]);
  const bal = new Map(latest.rows.map((r) => [r.account_id, r]));
  return {
    accounts: acctRows.map((a) => ({
      accountId: a.id,
      label: accountLabel(a),
      kind: a.kind,
      currency: a.currency,
      includeInNetWorth: a.includeInNetWorth,
      balance: bal.has(a.id) ? num(bal.get(a.id)!.closing_balance) : null,
      asOf: bal.get(a.id)?.as_of ?? null,
      // 0009: linked balance (provider sign); computeNetWorth keeps the newer of the two.
      linkedBalance: a.balance === null ? null : num(a.balance),
      linkedAsOf: a.balanceAsOf ? a.balanceAsOf.toISOString() : null,
    })),
    items: itemRows.map(netWorthItemView),
  };
}

/**
 * Linked checking accounts (0010 subtype) counted in net worth, with a positive
 * balance in the given currency: the input of the idle-cash tip (savings.ts).
 */
export async function loadCheckingBalances(userId: string, currency: string): Promise<Array<{ balance: number; asOf: string }>> {
  const rows = await db
    .select({ balance: accounts.balance, balanceAsOf: accounts.balanceAsOf })
    .from(accounts)
    .where(
      and(
        eq(accounts.userId, userId),
        eq(accounts.kind, "bank"),
        eq(accounts.subtype, "checking"),
        eq(accounts.currency, currency),
        eq(accounts.includeInNetWorth, true),
        sql`${accounts.balance} > 0`,
        sql`${accounts.balanceAsOf} IS NOT NULL`,
      ),
    );
  return rows.map((r) => ({ balance: num(r.balance!), asOf: r.balanceAsOf!.toISOString() }));
}

export function netWorthItemView(i: typeof netWorthItems.$inferSelect): NetWorthItemInput {
  return { id: i.id, kind: i.kind, type: i.type, name: i.name, amount: num(i.amount), updatedAt: i.updatedAt.toISOString() };
}
