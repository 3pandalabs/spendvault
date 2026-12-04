// Content duplicates of receipts (0018, api/ROUTES.md "Receipts"). Two photos of
// the same paper receipt hash differently, so the sha256 upload dedupe misses
// them, and the AI may read the shop name differently each time ("Cafe Curry" vs
// "Cafe Kurry Secaucus Supermarket"). So the merchant is NOT compared: same
// currency + purchase date + total (to the cent) + tax (when both have one), and
// the items must not be clearly different (other count and no line in common). Pure: no env/db imports.

export type DupReceipt = {
  id: string;
  currency: string;
  purchasedOn: string | null;
  total: number | null;
  tax: number | null;
  /** Line totals of the receipt's items (may be empty). */
  lineTotals: number[];
  createdAt: Date;
};

const cents = (n: number) => Math.round(n * 100);

/** Line totals both receipts share (multiset, to the cent). */
export function sharedLines(a: readonly number[], b: readonly number[]): number {
  const pool = new Map<number, number>();
  for (const x of a) pool.set(cents(x), (pool.get(cents(x)) ?? 0) + 1);
  let n = 0;
  for (const y of b) {
    const c = pool.get(cents(y)) ?? 0;
    if (c > 0) {
      n++;
      pool.set(cents(y), c - 1);
    }
  }
  return n;
}

/** Does `older` look like the same purchase as `r`? */
export function looksLikeSamePurchase(r: DupReceipt, older: DupReceipt): boolean {
  if (r.id === older.id) return false;
  if (r.total === null || older.total === null || !r.purchasedOn || !older.purchasedOn) return false;
  if (r.total <= 0) return false;
  if (r.currency !== older.currency || r.purchasedOn !== older.purchasedOn) return false;
  if (cents(r.total) !== cents(older.total)) return false;
  if (r.tax !== null && older.tax !== null && cents(r.tax) !== cents(older.tax)) return false;
  // Clearly different items (a different item count AND no line total in common): a
  // coincidence of totals, not the same receipt. Same count with misread lines still counts.
  if (
    r.lineTotals.length &&
    older.lineTotals.length &&
    r.lineTotals.length !== older.lineTotals.length &&
    sharedLines(r.lineTotals, older.lineTotals) === 0
  )
    return false;
  return true;
}

/** Created before (ties broken by id, so exactly one of two receipts is "older"). */
export const isOlder = (a: DupReceipt, b: DupReceipt) =>
  a.createdAt.getTime() < b.createdAt.getTime() || (a.createdAt.getTime() === b.createdAt.getTime() && a.id < b.id);

/**
 * The older receipt `r` most likely duplicates, or null. Candidates should be the
 * user's other receipts that are not themselves flagged; only ones created before
 * `r` count (the first upload stays the original, so flags never form a cycle).
 * Best = most shared item lines, then same item count, then the oldest.
 */
export function findDuplicate(r: DupReceipt, candidates: readonly DupReceipt[]): DupReceipt | null {
  const older = candidates.filter((c) => isOlder(c, r) && looksLikeSamePurchase(r, c));
  if (!older.length) return null;
  const score = (c: DupReceipt) => [sharedLines(r.lineTotals, c.lineTotals), c.lineTotals.length === r.lineTotals.length ? 1 : 0, -c.createdAt.getTime()];
  return older.reduce((best, c) => {
    const [a, b] = [score(c), score(best)];
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] > b[i] ? c : best;
    return best;
  });
}
