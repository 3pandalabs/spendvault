// DB side of card batch 2 (0026): statement history, APRs, linked balances and
// sign-up bonuses for the pure modules insights/cardCycle, cardCosts, cardBonus.
// Every query is scoped to the caller. Logs nothing.
import { and, eq, sql } from "drizzle-orm";
import { db } from "../db/index.js";
import { accounts, cardBonuses } from "../db/schema.js";
import { bonusProgress, type CardBonusView } from "./insights/cardBonus.js";
import { feesByCard, type CardFees } from "./insights/cardCosts.js";
import {
  cardOverview,
  lateFeeAccounts,
  overallUtilization,
  type CardCycleInput,
  type CardOverview,
  type CardStatementPoint,
  type OverallUtilization,
} from "./insights/cardCycle.js";
import { accountLabel, loadTxns } from "./insights/load.js";
import { addDays, type Txn } from "./insights/util.js";
import { num, toNum } from "./money.js";
import { loadCardStatements } from "./toolsDb.js";

/** Statement history rows kept per card (closing-date cycle + "above the threshold for N statements"). */
const HISTORY = 13;

/** The caller's credit-card account, or null (→ 404). */
export async function ownCard(userId: string, accountId: string) {
  const [a] = await db
    .select()
    .from(accounts)
    .where(and(eq(accounts.id, accountId), eq(accounts.userId, userId), eq(accounts.kind, "credit_card")))
    .limit(1);
  return a ?? null;
}

async function loadCycleInputs(userId: string): Promise<CardCycleInput[]> {
  const latest = await loadCardStatements(userId);
  if (!latest.length) return [];
  const ids = latest.map((c) => c.accountId);
  const [hist, accts] = await Promise.all([
    db.execute<{ account_id: string; period_end: string; balance: string | null; credit_limit: string | null; purchase_apr: string | null; rn: number }>(sql`
      SELECT account_id, period_end::text, COALESCE(closing_balance, statement_total)::text AS balance, credit_limit::text, purchase_apr::text, rn FROM (
        SELECT d.account_id, d.period_end, d.closing_balance, d.statement_total, d.credit_limit, d.purchase_apr,
               row_number() OVER (PARTITION BY d.account_id ORDER BY d.period_end DESC, d.processed_at DESC NULLS LAST) AS rn
        FROM documents d
        WHERE d.user_id = ${userId} AND d.kind = 'statement' AND d.status = 'parsed' AND d.period_end IS NOT NULL
          AND d.account_id IN (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})
      ) x WHERE rn <= ${HISTORY}`),
    db.select().from(accounts).where(and(eq(accounts.userId, userId), eq(accounts.kind, "credit_card"))),
  ]);
  const byAcct = new Map(accts.map((a) => [a.id, a]));
  const points = new Map<string, CardStatementPoint[]>();
  const aprOf = new Map<string, number>();
  for (const r of [...hist.rows].sort((a, b) => Number(a.rn) - Number(b.rn))) {
    const list = points.get(r.account_id) ?? [];
    // one point per period end (a re-sent statement for the same period counts once)
    if (!list.some((p) => p.periodEnd === r.period_end)) list.push({ periodEnd: r.period_end, statementBalance: toNum(r.balance), creditLimit: toNum(r.credit_limit) });
    points.set(r.account_id, list);
    if (r.purchase_apr !== null && !aprOf.has(r.account_id)) aprOf.set(r.account_id, num(r.purchase_apr));
  }
  return latest.flatMap((c) => {
    const a = byAcct.get(c.accountId);
    if (!a) return [];
    return [
      {
        accountId: c.accountId,
        label: c.label,
        currency: c.currency,
        statements: points.get(c.accountId) ?? [],
        dueDate: c.dueDate,
        statementBalance: c.statementBalance,
        creditLimit: c.creditLimit,
        linkedBalance: toNum(a.balance),
        linkedAsOf: a.balanceAsOf ? a.balanceAsOf.toISOString() : null,
        userApr: toNum(a.apr),
        statementApr: aprOf.get(c.accountId) ?? null,
      },
    ];
  });
}

async function txnsFor(userId: string, currencies: readonly string[], from: string): Promise<Txn[]> {
  return (await Promise.all([...new Set(currencies)].map((cur) => loadTxns(userId, cur, from)))).flat();
}

export type CardsOverview = { currency: string; threshold: number | null; overall: OverallUtilization; items: CardOverview[] };

/** GET /cards/overview (also the input of the card_closing_soon / card_utilization_high alerts). */
export async function loadCardsOverview(userId: string, baseCurrency: string, today: string, threshold: number | null): Promise<CardsOverview> {
  const inputs = await loadCycleInputs(userId);
  if (!inputs.length) return { currency: baseCurrency, threshold, overall: overallUtilization([], baseCurrency, threshold), items: [] };
  const txns = await txnsFor(
    userId,
    inputs.map((i) => i.currency),
    addDays(today, -370),
  );
  const late = lateFeeAccounts(txns, today);
  const items = inputs.map((i) => cardOverview(i, txns, today, threshold, late));
  return { currency: baseCurrency, threshold, overall: overallUtilization(items, baseCurrency, threshold), items };
}

/** GET /cards/fees: base-currency fee scan per credit card, last 365 days. */
export async function loadCardFees(userId: string, baseCurrency: string, today: string): Promise<{ currency: string; from: string; to: string; items: CardFees[] }> {
  const from = addDays(today, -365);
  const cards = await db.select().from(accounts).where(and(eq(accounts.userId, userId), eq(accounts.kind, "credit_card")));
  if (!cards.length) return { currency: baseCurrency, from, to: today, items: [] };
  const txns = await loadTxns(userId, baseCurrency, from, today);
  return {
    currency: baseCurrency,
    from,
    to: today,
    items: feesByCard(
      txns,
      cards.map((a) => ({ accountId: a.id, label: accountLabel(a) })),
      baseCurrency,
      today,
    ),
  };
}

type BonusRow = typeof cardBonuses.$inferSelect;

/** Sign-up bonus trackers with progress, soonest deadline first. */
export async function loadCardBonuses(userId: string, today: string, only?: string): Promise<CardBonusView[]> {
  const rows = await db
    .select({ b: cardBonuses, a: accounts })
    .from(cardBonuses)
    .innerJoin(accounts, eq(accounts.id, cardBonuses.accountId))
    .where(and(eq(cardBonuses.userId, userId), eq(accounts.userId, userId), only ? eq(cardBonuses.accountId, only) : undefined));
  if (!rows.length) return [];
  const from = rows.map((r) => r.b.startDate).sort()[0];
  const txns = await txnsFor(
    userId,
    rows.map((r) => r.a.currency),
    from,
  );
  return rows
    .map(({ b, a }) => bonusProgress(bonusInput(b, accountLabel(a), a.currency), txns, today))
    .sort((x, y) => x.deadline.localeCompare(y.deadline) || x.label.localeCompare(y.label));
}

function bonusInput(b: BonusRow, label: string, currency: string) {
  return { id: b.id, accountId: b.accountId, label, currency, description: b.description, spendTarget: num(b.spendTarget), startDate: b.startDate, deadline: b.deadline };
}
