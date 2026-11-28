// Which purchase-alert row does a statement line replace? Pure module.
//
// The SQL side narrows candidates to the same user, same amount + direction,
// a compatible account (same card last-4 when both sides know it) and
// posted within ALERT_MATCH_DAYS of each other. This picks among them by
// merchant similarity: alert mails and statements spell merchants
// differently ("AMAZON.COM" vs "AMZN Mktp US*2K3"), so it's token overlap with
// a few aliases, not equality. Two different same-amount purchases on one card
// a day apart (two $5 coffees at different shops) must not collapse into one.

export const ALERT_MATCH_DAYS = 2;
export const MIN_MERCHANT_SIMILARITY = 0.3;

const NOISE = new Set([
  "pos", "purchase", "debit", "credit", "card", "visa", "mastercard", "www", "com", "inc", "llc", "ltd", "pvt", "the", "payment",
  "online", "recurring", "upi", "imps", "neft", "ach", "txn", "ref", "transaction", "store", "sq", "tst", "pp", "mktp", "marketplace",
  "usa", "india", "ind", "us", "co", "corp", "and", "via", "account", "towards", "spent", "info",
]);
const ALIASES: Record<string, string> = { amzn: "amazon", wm: "walmart", wal: "walmart", wmt: "walmart", mcdonald: "mcdonalds", starbuck: "starbucks", ubr: "uber" };
// Placeholder descriptions the alert parser uses when it couldn't find a merchant.
const PLACEHOLDER = /^(card\/account transaction|credit|transaction|card transaction)$/i;

export function merchantTokens(s: string | null | undefined): string[] {
  if (!s || PLACEHOLDER.test(s.trim())) return [];
  const words = s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .filter((w) => w.length >= 3 && !/^\d+$/.test(w) && !/\d{3,}/.test(w))
    .map((w) => ALIASES[w] ?? w)
    .filter((w) => !NOISE.has(w));
  return [...new Set(words)];
}

/** 0..1 overlap of merchant tokens; null when either side has no usable merchant. */
export function merchantSimilarity(a: string | null | undefined, b: string | null | undefined): number | null {
  const ta = merchantTokens(a);
  const tb = merchantTokens(b);
  if (!ta.length || !tb.length) return null;
  const same = (x: string, y: string) => x === y || (x.length >= 4 && y.length >= 4 && (x.startsWith(y) || y.startsWith(x)));
  const hits = ta.filter((x) => tb.some((y) => same(x, y))).length;
  return hits / Math.min(ta.length, tb.length);
}

export type MatchSide = { postedOn: string; description: string; merchant?: string | null; last4?: string | null };
export type MatchCandidate = MatchSide & { id: string };

const dayDiff = (a: string, b: string) => Math.abs(Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000;

/**
 * The candidate `target` should be matched with, or null. Candidates already
 * share amount + direction. Rules: within ALERT_MATCH_DAYS; card last-4 equal
 * when both sides know it; merchant similar (≥ MIN_MERCHANT_SIMILARITY) unless
 * one side has no merchant to compare. Best = most similar, then closest date.
 */
export function pickAlertMatch(target: MatchSide, candidates: MatchCandidate[]): string | null {
  let best: { id: string; sim: number; days: number } | null = null;
  for (const c of candidates) {
    const days = dayDiff(target.postedOn, c.postedOn);
    if (!(days <= ALERT_MATCH_DAYS)) continue;
    if (target.last4 && c.last4 && target.last4 !== c.last4) continue;
    const sims = [merchantSimilarity(target.description, c.description), merchantSimilarity(target.merchant, c.merchant), merchantSimilarity(target.description, c.merchant), merchantSimilarity(target.merchant, c.description)].filter(
      (x): x is number => x !== null,
    );
    const sim = sims.length ? Math.max(...sims) : null;
    if (sim !== null && sim < MIN_MERCHANT_SIMILARITY) continue;
    const score = sim ?? 0.5; // unknown merchant ranks below a real match
    if (!best || score > best.sim || (score === best.sim && days < best.days)) best = { id: c.id, sim: score, days };
  }
  return best?.id ?? null;
}
