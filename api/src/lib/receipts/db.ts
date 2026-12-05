// DB side of receipts: persisting extractions, matching to transactions,
// re-matching after new statements, and loading item splits for the
// dashboard. (Imports db; the pure modules in this folder never import this.)
// Logs ids and counts only: never amounts, merchants or item names.
import { and, asc, eq, gte, inArray, isNotNull, isNull, lte, ne, sql } from "drizzle-orm";
import { db, type DbOrTx } from "../../db/index.js";
import { documents, receiptItems, receipts, transactions, type ReceiptMatchStatus } from "../../db/schema.js";
import { categorize, type Category } from "../categories.js";
import { errKind, ingestLog } from "../ingest/log.js";
import { num, toDbAmount, toNum } from "../money.js";
import { amountTolerance, linkStillFits, looseScore, matchWindow, pickMatch, type MatchCandidate, type MatchReceipt } from "./match.js";
import { allocateItems, type ItemizedTxn, type SplitItem, type SplitPart } from "./split.js";
import type { ReceiptExtraction } from "./llm.js";
import { findDuplicate, type DupReceipt } from "./duplicates.js";

export type ReceiptRow = typeof receipts.$inferSelect;
export type ReceiptItemRow = typeof receiptItems.$inferSelect;
type DocRow = typeof documents.$inferSelect;

/** Create the receipt row for a receipt document (idempotent). */
export async function ensureReceipt(tx: DbOrTx, doc: Pick<DocRow, "id" | "userId">, currency: string): Promise<ReceiptRow> {
  await tx.insert(receipts).values({ userId: doc.userId, documentId: doc.id, currency }).onConflictDoNothing({ target: receipts.documentId });
  const [r] = await tx.select().from(receipts).where(eq(receipts.documentId, doc.id)).limit(1);
  return r;
}

/** Merchant-level category, used for items the extractor didn't categorize. */
export function merchantCategory(merchant: string | null): Category {
  return merchant ? categorize(merchant, "debit").category : "other";
}

/** Replace a receipt's extracted fields + items. */
export async function saveExtraction(tx: DbOrTx, r: ReceiptRow, ex: ReceiptExtraction): Promise<void> {
  const fallback = merchantCategory(ex.merchant);
  await tx
    .update(receipts)
    .set({
      status: ex.total === null ? "failed" : "extracted",
      error: ex.total === null ? "Couldn't read the total. Enter it by hand." : null,
      merchant: ex.merchant?.slice(0, 120) ?? null,
      purchasedOn: ex.date,
      total: ex.total === null ? null : toDbAmount(ex.total),
      tax: ex.tax === null ? null : toDbAmount(ex.tax),
      currency: ex.currency,
      itemsReconciled: ex.itemsReconciled,
      parser: "llm:receipt",
      updatedAt: new Date(),
    })
    .where(eq(receipts.id, r.id));
  await tx.delete(receiptItems).where(eq(receiptItems.receiptId, r.id));
  if (ex.items.length) {
    await tx.insert(receiptItems).values(
      ex.items.map((it, i) => ({
        receiptId: r.id,
        userId: r.userId,
        position: i,
        name: it.name.slice(0, 200),
        quantity: it.quantity === null ? null : String(Math.round(it.quantity * 1000) / 1000),
        unitPrice: it.unitPrice === null ? null : toDbAmount(it.unitPrice),
        lineTotal: toDbAmount(it.lineTotal),
        category: it.category ?? fallback,
        // 0019: item key for price comparison (null when the model didn't give one).
        canonicalName: it.canonicalName?.slice(0, 120) ?? null,
        sizeValue: it.sizeValue === undefined || it.sizeUnit === undefined ? null : String(it.sizeValue),
        sizeUnit: it.sizeValue === undefined || it.sizeUnit === undefined ? null : it.sizeUnit,
      })),
    );
  }
}

// ---------------------------------------------------------------- matching

function toMatchReceipt(r: ReceiptRow, receivedOn: string): MatchReceipt | null {
  const total = toNum(r.total);
  if (total === null || total <= 0) return null;
  return { total, purchasedOn: r.purchasedOn, receivedOn, merchant: r.merchant, currency: r.currency, rejected: r.rejectedTxnIds };
}

/**
 * Debit, non-superseded, not-yet-linked transactions in the window and amount band.
 * Pending bank rows (0012) included: a receipt is usually photographed while the
 * charge is still pending. Linking never changes totals (receipts only split a
 * transaction's own amount, and pending rows stay out of every spend view).
 */
async function loadCandidates(userId: string, receiptId: string, mr: MatchReceipt, widen = false): Promise<MatchCandidate[]> {
  const w = matchWindow(mr);
  const pad = widen ? 4 : 0;
  const tol = widen ? Math.max(amountTolerance(mr.total), mr.total * 0.1) : amountTolerance(mr.total);
  const rows = await db
    .select({
      id: transactions.id,
      postedOn: transactions.postedOn,
      amount: transactions.amount,
      merchant: transactions.merchant,
      descriptionRaw: transactions.descriptionRaw,
      currency: transactions.currency,
      direction: transactions.direction,
      pending: transactions.pending,
    })
    .from(transactions)
    .where(
      and(
        eq(transactions.userId, userId),
        isNull(transactions.supersededBy),
        eq(transactions.direction, "debit"),
        gte(transactions.postedOn, sql`${w.from}::date - ${pad}::int`),
        lte(transactions.postedOn, sql`${w.to}::date + ${pad}::int`),
        gte(transactions.amount, toDbAmount(Math.max(0, mr.total - tol))),
        lte(transactions.amount, toDbAmount(mr.total + tol)),
        sql`NOT EXISTS (SELECT 1 FROM receipts x WHERE x.transaction_id = ${transactions.id} AND x.id <> ${receiptId}::uuid)`,
      ),
    )
    .orderBy(asc(transactions.postedOn))
    .limit(50);
  return rows.map((r) => ({ ...r, amount: num(r.amount) }));
}

/** Try to auto-link one receipt. Never overrides a link the user confirmed. Returns true when linked. */
export async function matchReceipt(userId: string, receiptId: string): Promise<boolean> {
  const [row] = await db
    .select({ r: receipts, createdAt: documents.createdAt })
    .from(receipts)
    .innerJoin(documents, eq(documents.id, receipts.documentId))
    .where(and(eq(receipts.id, receiptId), eq(receipts.userId, userId)))
    .limit(1);
  // A likely duplicate (0018) is never auto-matched: the original gets the charge.
  if (!row || row.r.transactionId || row.r.duplicateOf) return false;
  const mr = toMatchReceipt(row.r, row.createdAt.toISOString().slice(0, 10));
  if (!mr) return false;
  const best = pickMatch(mr, await loadCandidates(userId, receiptId, mr));
  if (!best) return false;
  try {
    const done = await db
      .update(receipts)
      .set({ transactionId: best.id, matchStatus: "auto", matchedAt: new Date(), updatedAt: new Date() })
      .where(and(eq(receipts.id, receiptId), eq(receipts.userId, userId), isNull(receipts.transactionId), isNull(receipts.duplicateOf)))
      .returning({ id: receipts.id });
    return done.length > 0;
  } catch (err) {
    // Unique index: another receipt grabbed that transaction first.
    if ((err as { code?: string }).code === "23505") return false;
    throw err;
  }
}

/** Bank rows change in place only while pending (0012), which lasts days: look this far back. */
const RECHECK_LINK_DAYS = 45;

/**
 * Clear AUTO links whose bank transaction changed so it no longer fits the receipt
 * (`linkStillFits`: a pending charge that posted far above the total, beyond a tip,
 * or on a much later date). Confirmed links are never touched. Returns how many.
 */
async function dropStaleAutoLinks(userId: string): Promise<number> {
  const rows = await db
    .select({
      id: receipts.id,
      total: receipts.total,
      purchasedOn: receipts.purchasedOn,
      currency: receipts.currency,
      createdAt: documents.createdAt,
      amount: transactions.amount,
      postedOn: transactions.postedOn,
      txnCurrency: transactions.currency,
      direction: transactions.direction,
    })
    .from(receipts)
    .innerJoin(documents, eq(documents.id, receipts.documentId))
    .innerJoin(transactions, eq(transactions.id, receipts.transactionId))
    .where(
      and(
        eq(receipts.userId, userId),
        eq(transactions.userId, userId),
        eq(receipts.matchStatus, "auto"),
        eq(transactions.sourceKind, "bank"),
        gte(transactions.postedOn, sql`current_date - ${RECHECK_LINK_DAYS}::int`),
      ),
    );
  const stale = rows
    .filter((r) => {
      const total = toNum(r.total);
      if (total === null || total <= 0) return true;
      const receipt = { total, purchasedOn: r.purchasedOn, receivedOn: r.createdAt.toISOString().slice(0, 10), currency: r.currency };
      return !linkStillFits(receipt, { amount: num(r.amount), postedOn: r.postedOn, currency: r.txnCurrency, direction: r.direction });
    })
    .map((r) => r.id);
  if (!stale.length) return 0;
  await db
    .update(receipts)
    .set({ transactionId: null, matchStatus: "unmatched", matchedAt: null, updatedAt: new Date() })
    .where(and(eq(receipts.userId, userId), inArray(receipts.id, stale), eq(receipts.matchStatus, "auto")));
  ingestLog.info({ userId, receipts: stale.length }, "receipt auto links cleared after the charge changed");
  return stale.length;
}

/**
 * After new statements/alerts/bank rows land: follow alert→statement supersession,
 * clear auto links whose bank charge changed beyond the receipt (pending → posted),
 * set receipts whose transaction was deleted (FK set null, e.g. a voided pending
 * charge) back to unmatched, then try every unlinked receipt.
 */
export async function rematchReceiptsForUser(userId: string): Promise<number> {
  // Move links off alert rows a statement line has since superseded (unless the
  // statement row is already linked elsewhere).
  await db.execute(sql`
    UPDATE receipts r SET transaction_id = t.superseded_by, updated_at = now()
    FROM transactions t
    WHERE r.user_id = ${userId} AND r.transaction_id = t.id AND t.superseded_by IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM receipts x WHERE x.transaction_id = t.superseded_by)`);
  await dropStaleAutoLinks(userId);
  await db
    .update(receipts)
    .set({ matchStatus: "unmatched", matchedAt: null, updatedAt: new Date() })
    .where(and(eq(receipts.userId, userId), isNull(receipts.transactionId), ne(receipts.matchStatus, "unmatched")));
  const open = await db
    .select({ id: receipts.id })
    .from(receipts)
    .where(and(eq(receipts.userId, userId), isNull(receipts.transactionId), isNotNull(receipts.total), isNull(receipts.duplicateOf)))
    .orderBy(asc(receipts.createdAt))
    .limit(200);
  let matched = 0;
  for (const r of open) {
    try {
      if (await matchReceipt(userId, r.id)) matched++;
    } catch (err) {
      ingestLog.warn({ receiptId: r.id, err: errKind(err) }, "receipt match failed");
    }
  }
  if (open.length) ingestLog.info({ userId, receipts: open.length, matched }, "receipts rematched");
  return matched;
}

/** Ranked transactions the user could link this receipt to (wider than auto-match). */
export async function candidatesFor(userId: string, r: ReceiptRow, receivedOn: string) {
  const mr = toMatchReceipt(r, receivedOn);
  if (!mr) return [];
  const cands = await loadCandidates(userId, r.id, mr, true);
  return cands
    .map((c) => ({ id: c.id, score: looseScore(mr, c) }))
    .sort((x, y) => y.score - x.score)
    .slice(0, 10);
}

// ---------------------------------------------------------------- content duplicates (0018)

const toDup = (r: ReceiptRow, lineTotals: number[]): DupReceipt => ({
  id: r.id,
  currency: r.currency,
  purchasedOn: r.purchasedOn,
  total: toNum(r.total),
  tax: toNum(r.tax),
  lineTotals,
  createdAt: r.createdAt,
});

async function lineTotalsOf(userId: string, ids: string[]): Promise<Map<string, number[]>> {
  const out = new Map<string, number[]>();
  if (!ids.length) return out;
  const rows = await db
    .select({ receiptId: receiptItems.receiptId, lineTotal: receiptItems.lineTotal })
    .from(receiptItems)
    .where(and(eq(receiptItems.userId, userId), inArray(receiptItems.receiptId, ids)));
  for (const r of rows) out.set(r.receiptId, [...(out.get(r.receiptId) ?? []), num(r.lineTotal)]);
  return out;
}

/**
 * Flag (or clear) one receipt as a likely duplicate of an OLDER, unflagged receipt
 * of the same user (`duplicates.ts`). Never touches the older receipt. Skips
 * receipts the user kept ("keep both") or linked by hand; an auto link on a newly
 * flagged receipt is cleared so the charge can go to the original. Returns the
 * original's id, or null.
 */
export async function checkDuplicate(userId: string, receiptId: string): Promise<string | null> {
  const [r] = await db.select().from(receipts).where(and(eq(receipts.id, receiptId), eq(receipts.userId, userId))).limit(1);
  if (!r) return null;
  let found: string | null = null;
  const exempt = r.duplicateKept || (r.transactionId !== null && r.matchStatus === "confirmed");
  if (!exempt && r.total !== null && r.purchasedOn) {
    const cands = await db
      .select()
      .from(receipts)
      .where(
        and(
          eq(receipts.userId, userId),
          ne(receipts.id, r.id),
          isNull(receipts.duplicateOf),
          eq(receipts.currency, r.currency),
          eq(receipts.purchasedOn, r.purchasedOn),
          eq(receipts.total, r.total),
        ),
      )
      .limit(20);
    if (cands.length) {
      const lines = await lineTotalsOf(userId, [r.id, ...cands.map((c) => c.id)]);
      found = findDuplicate(toDup(r, lines.get(r.id) ?? []), cands.map((c) => toDup(c, lines.get(c.id) ?? [])))?.id ?? null;
    }
  }
  if (found === r.duplicateOf) return found;
  await db
    .update(receipts)
    .set({
      duplicateOf: found,
      ...(found && r.transactionId && r.matchStatus === "auto" ? { transactionId: null, matchStatus: "unmatched" as const, matchedAt: null } : {}),
      updatedAt: new Date(),
    })
    .where(and(eq(receipts.id, r.id), eq(receipts.userId, userId)));
  if (found) ingestLog.info({ receiptId: r.id, duplicateOf: found }, "receipt flagged as likely duplicate");
  return found;
}

/**
 * Re-check receipts after the receipt they were flagged against changed or was
 * deleted (`ids` = its former duplicates): oldest first, so the first one can
 * become the new original for the rest. Unflagged ones are then auto-matched.
 */
export async function recheckDuplicates(userId: string, ids: string[]): Promise<void> {
  if (!ids.length) return;
  const rows = await db
    .select({ id: receipts.id })
    .from(receipts)
    .where(and(eq(receipts.userId, userId), inArray(receipts.id, ids), eq(receipts.duplicateKept, false)))
    .orderBy(asc(receipts.createdAt), asc(receipts.id));
  if (!rows.length) return;
  await db
    .update(receipts)
    .set({ duplicateOf: null, updatedAt: new Date() })
    .where(and(eq(receipts.userId, userId), inArray(receipts.id, rows.map((r) => r.id))));
  for (const { id } of rows) {
    try {
      if (!(await checkDuplicate(userId, id))) await matchReceipt(userId, id);
    } catch (err) {
      ingestLog.warn({ receiptId: id, err: errKind(err) }, "receipt duplicate re-check failed");
    }
  }
}

/**
 * After a receipt's total/date/tax changed (extraction, re-extraction, manual edit):
 * flag/clear it, re-check the receipts flagged against it, and check its other
 * unflagged look-alikes too (photos of one receipt are read in any order, so a
 * newer one may have been read first). Returns what this receipt duplicates, or null.
 */
export async function refreshDuplicates(userId: string, receiptId: string): Promise<string | null> {
  const found = await checkDuplicate(userId, receiptId);
  await recheckDuplicates(userId, await duplicatesOf(userId, receiptId));
  const [r] = await db.select().from(receipts).where(and(eq(receipts.id, receiptId), eq(receipts.userId, userId))).limit(1);
  if (r && r.total !== null && r.purchasedOn) {
    const lookalikes = await db
      .select({ id: receipts.id })
      .from(receipts)
      .where(
        and(
          eq(receipts.userId, userId),
          ne(receipts.id, r.id),
          isNull(receipts.duplicateOf),
          eq(receipts.duplicateKept, false),
          eq(receipts.currency, r.currency),
          eq(receipts.purchasedOn, r.purchasedOn),
          eq(receipts.total, r.total),
        ),
      )
      .orderBy(asc(receipts.createdAt), asc(receipts.id))
      .limit(20);
    for (const x of lookalikes) await checkDuplicate(userId, x.id);
  }
  return found;
}

/** Ids of receipts currently flagged as duplicates of `originalId`. */
export async function duplicatesOf(userId: string, originalId: string): Promise<string[]> {
  const rows = await db
    .select({ id: receipts.id })
    .from(receipts)
    .where(and(eq(receipts.userId, userId), eq(receipts.duplicateOf, originalId)));
  return rows.map((r) => r.id);
}

// ---------------------------------------------------------------- dashboard splits

/** Item splits for matched transactions in [from, to] whose receipts add up. */
/** Matched, reconciled receipts' transactions (and items) posted in [from, to]. */
export async function loadItemizedTxns(userId: string, from: string, to: string): Promise<Map<string, ItemizedTxn & { postedOn: string; items: SplitItem[] }>> {
  const rows = await db
    .select({
      txnId: transactions.id,
      txnAmount: transactions.amount,
      txnCategory: transactions.category,
      postedOn: transactions.postedOn,
      category: receiptItems.category,
      lineTotal: receiptItems.lineTotal,
    })
    .from(receipts)
    .innerJoin(transactions, eq(transactions.id, receipts.transactionId))
    .innerJoin(receiptItems, eq(receiptItems.receiptId, receipts.id))
    .where(
      and(
        eq(receipts.userId, userId),
        eq(transactions.userId, userId),
        inArray(receipts.matchStatus, ["auto", "confirmed"] satisfies ReceiptMatchStatus[]),
        eq(receipts.itemsReconciled, true),
        isNull(receipts.duplicateOf),
        eq(transactions.categoryLocked, false),
        isNull(transactions.supersededBy),
        // A receipt may be linked to a pending charge (0012); its split only counts once the charge posts, like the charge itself.
        eq(transactions.pending, false),
        gte(transactions.postedOn, from),
        lte(transactions.postedOn, to),
      ),
    );
  const grouped = new Map<string, ItemizedTxn & { postedOn: string; items: SplitItem[] }>();
  for (const r of rows) {
    const g = grouped.get(r.txnId) ?? { amount: num(r.txnAmount), category: r.txnCategory, postedOn: r.postedOn, items: [] };
    g.items.push({ category: r.category, lineTotal: num(r.lineTotal) });
    grouped.set(r.txnId, g);
  }
  return grouped;
}

/** Category splits by transaction id, for GET /dashboard byCategory. */
export function receiptSplits(grouped: ReadonlyMap<string, ItemizedTxn>): Map<string, SplitPart[]> {
  const out = new Map<string, SplitPart[]>();
  for (const [id, g] of grouped) {
    const parts = allocateItems(g.amount, g.category, g.items);
    if (parts) out.set(id, parts);
  }
  return out;
}

/** Receipt counts for the dashboard prompts (all time). */
export async function receiptCounts(userId: string) {
  const rows = await db
    .select({ match: receipts.matchStatus, status: receipts.status, dup: sql<boolean>`(${receipts.duplicateOf} IS NOT NULL)`, n: sql<number>`count(*)::int` })
    .from(receipts)
    .where(eq(receipts.userId, userId))
    .groupBy(receipts.matchStatus, receipts.status, sql`(${receipts.duplicateOf} IS NOT NULL)`);
  let total = 0;
  let matched = 0;
  let pendingExtraction = 0;
  let duplicates = 0;
  for (const r of rows) {
    // Likely duplicates (0018) only count as `duplicates`.
    if (r.dup) {
      duplicates += r.n;
      continue;
    }
    total += r.n;
    if (r.match !== "unmatched") matched += r.n;
    if (r.status === "pending_extraction") pendingExtraction += r.n;
  }
  return { total, matched, unmatched: total - matched, pendingExtraction, duplicates };
}

// ---------------------------------------------------------------- views

type ReceiptDocFields = Pick<DocRow, "source" | "filename" | "mimeType" | "contentEnc">;

/** `Receipt.duplicateOf`: the older receipt this one looks like (0018). */
export type DuplicateOfView = { id: string; merchant: string | null; purchasedOn: string | null; total: number | null };

/** The `Receipt` shape from ROUTES.md. `duplicateOf` comes from `receiptDocColumns`. */
export function receiptView(
  r: ReceiptRow,
  d: Pick<ReceiptDocFields, "source" | "filename" | "mimeType"> & { hasOriginal: boolean; duplicateOf?: DuplicateOfView | null },
  itemCount: number,
) {
  return {
    id: r.id,
    documentId: r.documentId,
    status: r.status,
    merchant: r.merchant,
    purchasedOn: r.purchasedOn,
    total: toNum(r.total),
    tax: toNum(r.tax),
    currency: r.currency,
    itemCount,
    itemsReconciled: r.itemsReconciled,
    parser: r.parser,
    error: r.error,
    source: d.source,
    filename: d.filename,
    mimeType: d.mimeType,
    hasImage: d.hasOriginal,
    transactionId: r.transactionId,
    matchStatus: (r.transactionId ? r.matchStatus : "unmatched") as ReceiptMatchStatus,
    matchedAt: r.transactionId && r.matchedAt ? r.matchedAt.toISOString() : null,
    returnDays: r.returnDays,
    warrantyUntil: r.warrantyUntil,
    createdAt: r.createdAt.toISOString(),
    duplicateOf: r.duplicateOf && d.duplicateOf ? duplicateOfView(d.duplicateOf) : null,
  };
}

function duplicateOfView(x: DuplicateOfView): DuplicateOfView {
  return { id: x.id, merchant: x.merchant ?? null, purchasedOn: x.purchasedOn ?? null, total: x.total == null ? null : Number(x.total) };
}

/** The `ReceiptItem` shape from ROUTES.md. */
export function receiptItemView(i: ReceiptItemRow) {
  return {
    id: i.id,
    name: i.name,
    quantity: i.quantity === null ? null : Number(i.quantity),
    unitPrice: toNum(i.unitPrice),
    lineTotal: num(i.lineTotal),
    category: i.category,
    categoryLocked: i.categoryLocked,
    tags: i.tags ?? [],
  };
}

/** Rows for receiptView: doc fields without decrypting/loading the blob. */
export const receiptDocColumns = {
  source: documents.source,
  filename: documents.filename,
  mimeType: documents.mimeType,
  hasOriginal: sql<boolean>`${documents.contentEnc} IS NOT NULL`,
  createdAt: documents.createdAt,
  // 0018 Receipt.duplicateOf. Correlated columns qualified by hand (see receiptItemCount); same user only.
  duplicateOf: sql<DuplicateOfView | null>`(SELECT json_build_object('id', o.id, 'merchant', o.merchant, 'purchasedOn', o.purchased_on::text, 'total', o.total::float8)
    FROM receipts o WHERE o.id = "receipts"."duplicate_of" AND o.user_id = "receipts"."user_id")`,
};

// Qualified by hand: in a select list drizzle renders ${receipts.id} as a bare "id", which binds to i.id.
export const receiptItemCount = sql<number>`(SELECT count(*)::int FROM receipt_items i WHERE i.receipt_id = "receipts"."id")`;
