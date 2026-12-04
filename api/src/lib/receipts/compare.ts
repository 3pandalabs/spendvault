// "Could this be cheaper?" for one receipt, from the user's OWN receipts only
// (api/ROUTES.md GET /receipts/:id/compare). Pure module (no env/db).
//
// History lines are filtered here (window, currency, other store, own receipt),
// so the DB loader can stay a plain query. Items match only on an identical,
// certain item key (itemKey.ts). Facts only: the caller words them as estimates.

import { round2 } from "../money.js";
import { addDays } from "../insights/util.js";
import { itemKey, unitBase, type ItemKey } from "./itemKey.js";
import { merchantSimilarity } from "./match.js";

export const COMPARE_WINDOW_DAYS = 90;
/** Same store when the merchant names are at least this similar (match.ts). */
export const SAME_STORE_SIMILARITY = 0.9;
/** A pair whose unit prices differ more than this is skipped (other size or misread). */
export const MAX_PRICE_RATIO = 3;
/** "Cheaper" = at least 1 cent AND 1% less for the same amount. */
export const MIN_SAVING = 0.01;
export const MIN_SAVING_PCT = 0.01;
/** The basket line needs at least this many compared items. */
export const MIN_BASKET_ITEMS = 2;

export type CompareLine = {
  itemId: string;
  name: string;
  quantity: number | null;
  lineTotal: number;
  canonicalName?: string | null;
  sizeValue?: number | null;
  sizeUnit?: string | null;
};

export type HistoryLine = CompareLine & { receiptId: string; merchant: string | null; purchasedOn: string | null; currency: string };

export type CompareInput = {
  receipt: { id: string; merchant: string | null; currency: string; duplicate: boolean; items: readonly CompareLine[] };
  history: readonly HistoryLine[];
  today: string;
  windowDays?: number;
};

export type CheaperAt = {
  store: string;
  date: string;
  receiptId: string;
  /** What the same amount cost there. */
  price: number;
  /** Per measureUnit (or per one when unsized). */
  unitPricePaid: number;
  unitPriceThere: number;
  saving: number;
};

export type CompareItem = { itemId: string; name: string; paid: number; measureUnit: string | null; cheaper: CheaperAt };

export type CompareBasket = { store: string; itemsCompared: number; itemsTotal: number; paidHere: number; priceThere: number; saving: number; oldestDate: string; newestDate: string };

export type CompareSplit = {
  saving: number;
  groups: Array<{ store: string; items: Array<{ itemId: string; name: string }> }>;
  restStore: string | null;
  oldestDate: string;
  newestDate: string;
};

export type CompareResult = {
  status: "ok" | "no_history" | "duplicate" | "no_items";
  windowDays: number;
  windowFrom: string;
  itemsTotal: number;
  comparedItems: number;
  items: CompareItem[];
  basket: CompareBasket | null;
  split: CompareSplit | null;
};

type Keyed = { line: CompareLine; key: ItemKey; measure: number; per: number };

function keyed(line: CompareLine): Keyed | null {
  if (!(line.lineTotal > 0)) return null; // discount / zero lines
  const key = itemKey(line);
  if (!key || !key.certain) return null;
  const qty = line.quantity !== null && line.quantity > 0 ? line.quantity : 1;
  const measure = key.size ? qty * key.size.base : qty;
  if (!(measure > 0)) return null;
  return { line, key, measure, per: line.lineTotal / measure };
}

/** Same item, comparable amounts: identical key words and (both sized in one dimension, or both unsized). */
export function comparable(a: ItemKey, b: ItemKey): boolean {
  if (!a.certain || !b.certain || a.name !== b.name) return false;
  if (a.size && b.size) return a.size.dim === b.size.dim;
  return !a.size && !b.size;
}

const saneRatio = (x: number, y: number) => Math.max(x, y) / Math.min(x, y) <= MAX_PRICE_RATIO;

export const isCheaper = (paid: number, price: number) => {
  const s = round2(paid - price);
  return s >= MIN_SAVING && s >= paid * MIN_SAVING_PCT;
};

type Point = { per: number; date: string; receiptId: string; key: ItemKey };
type Store = { name: string; rep: string; points: Point[] };

/** Cluster other stores by merchant similarity; drop this receipt's store, other currencies, the window's outside. */
function storesFrom(input: CompareInput, windowFrom: string): Store[] {
  const here = input.receipt.merchant;
  const lines = input.history
    .filter(
      (h) =>
        h.receiptId !== input.receipt.id &&
        h.currency === input.receipt.currency &&
        h.merchant &&
        h.merchant.trim() &&
        h.purchasedOn &&
        h.purchasedOn >= windowFrom &&
        h.purchasedOn <= input.today &&
        !(here && merchantSimilarity(here, h.merchant) >= SAME_STORE_SIMILARITY),
    )
    .sort((a, b) => b.purchasedOn!.localeCompare(a.purchasedOn!) || a.receiptId.localeCompare(b.receiptId));
  const stores: Store[] = [];
  for (const h of lines) {
    const k = keyed(h);
    if (!k) continue;
    let s = stores.find((x) => merchantSimilarity(x.rep, h.merchant!) >= SAME_STORE_SIMILARITY);
    if (!s) {
      // Newest first, so the display name is the newest spelling.
      s = { name: h.merchant!.trim(), rep: h.merchant!, points: [] };
      stores.push(s);
    }
    s.points.push({ per: k.per, date: h.purchasedOn!, receiptId: h.receiptId, key: k.key });
  }
  return stores;
}

/** Lowest comparable unit price at one store (tie → newest), or null. */
function bestAt(store: Store, k: Keyed): Point | null {
  let best: Point | null = null;
  for (const p of store.points) {
    if (!comparable(k.key, p.key) || !saneRatio(k.per, p.per)) continue;
    if (!best || p.per < best.per || (p.per === best.per && p.date > best.date)) best = p;
  }
  return best;
}

export function compareReceipt(input: CompareInput): CompareResult {
  const windowDays = input.windowDays ?? COMPARE_WINDOW_DAYS;
  const windowFrom = addDays(input.today, -windowDays);
  const positive = input.receipt.items.filter((i) => i.lineTotal > 0);
  const base: CompareResult = { status: "ok", windowDays, windowFrom, itemsTotal: positive.length, comparedItems: 0, items: [], basket: null, split: null };
  if (input.receipt.duplicate) return { ...base, status: "duplicate" };
  const here = positive.map(keyed).filter((k): k is Keyed => k !== null);
  if (!here.length) return { ...base, status: "no_items" };
  const stores = storesFrom(input, windowFrom).sort((a, b) => a.name.localeCompare(b.name));

  // Per line: the comparable price at each store, as "the same amount there".
  type Offer = { store: Store; point: Point; price: number };
  const offers = here.map((k) =>
    stores.flatMap((s): Offer[] => {
      const p = bestAt(s, k);
      return p ? [{ store: s, point: p, price: round2(p.per * k.measure) }] : [];
    }),
  );
  const comparedItems = offers.filter((o) => o.length > 0).length;
  if (!comparedItems) return { ...base, status: "no_history" };

  // (a) per item: the cheapest other store (tie → newest price, then store name).
  const items: CompareItem[] = [];
  here.forEach((k, i) => {
    const best = [...offers[i]].sort((a, b) => a.price - b.price || b.point.date.localeCompare(a.point.date) || a.store.name.localeCompare(b.store.name))[0];
    if (!best || !isCheaper(k.line.lineTotal, best.price)) return;
    const unit = k.key.size ? unitBase(k.key.size.unit) : 1;
    items.push({
      itemId: k.line.itemId,
      name: k.line.name,
      paid: round2(k.line.lineTotal),
      measureUnit: k.key.size ? k.key.size.unit.replace("_", " ") : null,
      cheaper: {
        store: best.store.name,
        date: best.point.date,
        receiptId: best.point.receiptId,
        price: best.price,
        unitPricePaid: round2(k.per * unit),
        unitPriceThere: round2(best.point.per * unit),
        saving: round2(k.line.lineTotal - best.price),
      },
    });
  });

  // (b) whole basket: per store, only the items with a known price there.
  let basket: CompareBasket | null = null;
  for (const s of stores) {
    let n = 0, paid = 0, there = 0;
    const dates: string[] = [];
    here.forEach((k, i) => {
      const o = offers[i].find((x) => x.store === s);
      if (!o) return;
      n += 1;
      paid += k.line.lineTotal;
      there += o.price;
      dates.push(o.point.date);
    });
    if (n < MIN_BASKET_ITEMS) continue;
    const cand: CompareBasket = {
      store: s.name,
      itemsCompared: n,
      itemsTotal: positive.length,
      paidHere: round2(paid),
      priceThere: round2(there),
      saving: round2(paid - there),
      oldestDate: dates.reduce((a, b) => (a < b ? a : b)),
      newestDate: dates.reduce((a, b) => (a > b ? a : b)),
    };
    if (!isCheaper(cand.paidHere, cand.priceThere)) continue;
    if (!basket || cand.saving > basket.saving || (cand.saving === basket.saving && cand.itemsCompared > basket.itemsCompared)) basket = cand;
    // Equal saving and items: stores are in name order, so the first one stays.
  }

  // (c) cheapest split, greedy per item. Tie-break: keep it at this receipt's
  // store; between other stores, the alphabetically first (stores are sorted).
  const moved = new Map<Store, Array<{ itemId: string; name: string }>>();
  let splitSaving = 0;
  const splitDates: string[] = [];
  here.forEach((k, i) => {
    let best: Offer | null = null;
    for (const o of offers[i]) if (!best || o.price < best.price) best = o;
    if (!best || !isCheaper(k.line.lineTotal, best.price)) return;
    moved.set(best.store, [...(moved.get(best.store) ?? []), { itemId: k.line.itemId, name: k.line.name }]);
    splitSaving += k.line.lineTotal - best.price;
    splitDates.push(best.point.date);
  });
  let split: CompareSplit | null = null;
  if (moved.size) {
    const groups = [...moved.entries()].map(([s, its]) => ({ store: s.name, items: its })).sort((a, b) => b.items.length - a.items.length || a.store.localeCompare(b.store));
    const saving = round2(splitSaving);
    const sameAsBasket = groups.length === 1 && basket !== null && basket.store === groups[0].store && basket.saving === saving;
    if (!sameAsBasket) {
      split = {
        saving,
        groups,
        restStore: input.receipt.merchant?.trim() || null,
        oldestDate: splitDates.reduce((a, b) => (a < b ? a : b)),
        newestDate: splitDates.reduce((a, b) => (a > b ? a : b)),
      };
    }
  }

  return { ...base, comparedItems, items, basket, split };
}
