// "Could this be cheaper?" pure logic: item keys, unit-price math, 90-day window,
// basket + split (receipts/itemKey.ts, receipts/compare.ts).
import { describe, expect, it } from "vitest";
import { compareReceipt, comparable, isCheaper, type CompareInput, type HistoryLine } from "../../src/lib/receipts/compare.js";
import { itemKey, singular } from "../../src/lib/receipts/itemKey.js";
import { validateReceiptInput } from "../../src/lib/receipts/llm.js";

const TODAY = "2026-12-04";

let n = 0;
function h(merchant: string | null, purchasedOn: string, name: string, lineTotal: number, extra: Partial<HistoryLine> = {}): HistoryLine {
  n += 1;
  return { itemId: `h${n}`, receiptId: extra.receiptId ?? `r-${merchant}-${purchasedOn}`, merchant, purchasedOn, currency: "USD", name, quantity: null, lineTotal, ...extra };
}

function input(items: CompareInput["receipt"]["items"], history: HistoryLine[], merchant: string | null = "Walmart"): CompareInput {
  return { receipt: { id: "here", merchant, currency: "USD", duplicate: false, items }, history, today: TODAY };
}

describe("itemKey", () => {
  it("expands receipt abbreviations, folds plurals and sorts words", () => {
    const k = itemKey({ name: "ORG BNNA 2LB" })!;
    expect(k).toMatchObject({ name: "banana organic", certain: true, source: "normalizer" });
    expect(k.size).toMatchObject({ value: 2, unit: "lb", dim: "mass" });
    expect(k.size!.base).toBeCloseTo(907.18, 1);
  });

  it("an AI canonical name and the normalizer agree on the same product", () => {
    const ai = itemKey({ name: "BANANAS ORGANIC", canonicalName: "bananas, organic", sizeValue: 2, sizeUnit: "lb" })!;
    const old = itemKey({ name: "ORG BNNA 2LB" })!;
    expect(ai.source).toBe("ai");
    expect(comparable(ai, old)).toBe(true);
  });

  it("marks unknown vowel-less abbreviations as uncertain", () => {
    expect(itemKey({ name: "CHZ PZZ 12IN" })!.certain).toBe(false);
    expect(itemKey({ name: "KX" })?.certain ?? false).toBe(false);
  });

  it("keeps words that change the product (2% milk is not whole milk)", () => {
    const a = itemKey({ name: "MILK 2% GAL" })!;
    const b = itemKey({ name: "WHL MLK GAL" })!;
    expect(a.name).not.toBe(b.name);
    expect(comparable(a, b)).toBe(false);
  });

  it("singular forms", () => {
    expect(["berries", "tomatoes", "boxes", "eggs", "glass", "hummus"].map(singular)).toEqual(["berry", "tomato", "box", "egg", "glass", "hummus"]);
  });

  it("compares sized with sized in one dimension, unsized with unsized, never mixed", () => {
    const lb = itemKey({ name: "APPLES 3 LB" })!;
    const oz = itemKey({ name: "APPLES 48 OZ" })!;
    const ml = itemKey({ name: "APPLES 500 ML" })!;
    const bare = itemKey({ name: "APPLES" })!;
    expect(comparable(lb, oz)).toBe(true);
    expect(comparable(lb, ml)).toBe(false);
    expect(comparable(lb, bare)).toBe(false);
    expect(comparable(bare, itemKey({ name: "Apple" })!)).toBe(true);
  });

  it("the LLM validator keeps a canonical name + size only when the unit is known", () => {
    const ex = validateReceiptInput({
      isReceipt: true,
      currency: "USD",
      total: 5,
      items: [
        { name: "ORG BNNA", lineTotal: 2, category: "groceries", canonicalName: "Bananas,  Organic", sizeValue: 2, sizeUnit: "lb" },
        { name: "THING", lineTotal: 3, category: "groceries", canonicalName: null, sizeValue: 3, sizeUnit: "bushel" },
      ],
    });
    expect(ex.items[0]).toMatchObject({ canonicalName: "bananas, organic", sizeValue: 2, sizeUnit: "lb" });
    expect(ex.items[1].canonicalName).toBeUndefined();
    expect(ex.items[1].sizeUnit).toBeUndefined();
  });
});

describe("compareReceipt: per item + unit price", () => {
  it("unit price across sizes: 2 lb for $3.98 here vs 3 lb for $3.87 elsewhere = $2.58 for the same 2 lb", () => {
    const r = compareReceipt(input([{ itemId: "i1", name: "ORG BNNA 2LB", quantity: 1, lineTotal: 3.98 }], [h("Aldi", "2026-11-20", "Organic Bananas 3 lb", 3.87)]));
    expect(r.status).toBe("ok");
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ paid: 3.98, measureUnit: "lb" });
    expect(r.items[0].cheaper).toMatchObject({ store: "Aldi", date: "2026-11-20", price: 2.58, unitPricePaid: 1.99, unitPriceThere: 1.29, saving: 1.4 });
  });

  it("quantity counts: 2 × 12 ct for $8 vs one 12 ct for $3 = $6 for the same amount", () => {
    const r = compareReceipt(input([{ itemId: "i1", name: "Large Eggs 12 ct", quantity: 2, lineTotal: 8 }], [h("Target", "2026-11-30", "LG EGGS 12CT", 3)]));
    expect(r.items[0].cheaper).toMatchObject({ price: 6, saving: 2, unitPricePaid: 0.33, unitPriceThere: 0.25 });
  });

  it("picks the cheapest store, and the lowest price per store (tie → newest date)", () => {
    const r = compareReceipt(
      input(
        [{ itemId: "i1", name: "Whole Milk 1 gal", quantity: null, lineTotal: 4.5 }],
        [h("Target", "2026-11-01", "WHL MLK 1 GAL", 3.6), h("Target", "2026-11-15", "WHL MLK 1 GAL", 3.6), h("Aldi", "2026-11-10", "Whole milk gal", 3.9)],
      ),
    );
    expect(r.items[0].cheaper).toMatchObject({ store: "Target", date: "2026-11-15", price: 3.6 });
  });

  it("not cheaper, the same store, another currency, an uncertain key or a > 3x gap → nothing", () => {
    const items = [{ itemId: "i1", name: "Bananas", quantity: null, lineTotal: 1 }];
    expect(compareReceipt(input(items, [h("Aldi", "2026-11-20", "Bananas", 1.2)])).items).toEqual([]);
    expect(compareReceipt(input(items, [h("WALMART SUPERCENTER #1234", "2026-11-20", "Bananas", 0.5)])).status).toBe("no_history");
    expect(compareReceipt(input(items, [h("Aldi", "2026-11-20", "Bananas", 0.5, { currency: "INR" })])).status).toBe("no_history");
    expect(compareReceipt(input(items, [h("Aldi", "2026-11-20", "Bananas", 0.2)])).status).toBe("no_history");
    expect(compareReceipt(input([{ itemId: "i1", name: "BNNZ", quantity: null, lineTotal: 1 }], [h("Aldi", "2026-11-20", "BNNZ", 0.5)])).status).toBe("no_items");
  });

  it("ignores discount lines and history from this receipt", () => {
    const r = compareReceipt(
      input(
        [
          { itemId: "i1", name: "Bananas", quantity: null, lineTotal: 1 },
          { itemId: "d", name: "Bananas coupon", quantity: null, lineTotal: -0.5 },
        ],
        [h("Aldi", "2026-11-20", "Bananas", 0.5, { receiptId: "here" })],
      ),
    );
    expect(r.itemsTotal).toBe(1);
    expect(r.status).toBe("no_history");
  });

  it("is a 1¢ + 1% threshold", () => {
    expect(isCheaper(100, 99.5)).toBe(false);
    expect(isCheaper(100, 99)).toBe(true);
    expect(isCheaper(0.5, 0.5)).toBe(false);
  });

  it("a duplicate receipt gets nothing", () => {
    const i = input([{ itemId: "i1", name: "Bananas", quantity: null, lineTotal: 1 }], [h("Aldi", "2026-11-20", "Bananas", 0.5)]);
    expect(compareReceipt({ ...i, receipt: { ...i.receipt, duplicate: true } })).toMatchObject({ status: "duplicate", items: [], basket: null, split: null });
  });
});

describe("compareReceipt: 90-day window", () => {
  const items = [{ itemId: "i1", name: "Bananas", quantity: null, lineTotal: 1 }];
  it("uses prices from today − 90 days through today only", () => {
    expect(compareReceipt(input(items, [h("Aldi", "2026-09-05", "Bananas", 0.5)])).items).toHaveLength(1); // exactly 90 days
    expect(compareReceipt(input(items, [h("Aldi", "2026-09-04", "Bananas", 0.5)])).status).toBe("no_history"); // 91 days
    expect(compareReceipt(input(items, [h("Aldi", "2026-12-05", "Bananas", 0.5)])).status).toBe("no_history"); // future
    expect(compareReceipt(input(items, [h("Aldi", null as unknown as string, "Bananas", 0.5)])).status).toBe("no_history");
    expect(compareReceipt(input(items, [])).windowFrom).toBe("2026-09-05");
  });
});

describe("compareReceipt: basket + split", () => {
  const items = [
    { itemId: "a", name: "Bananas", quantity: null, lineTotal: 2 },
    { itemId: "b", name: "Whole milk gal", quantity: null, lineTotal: 4 },
    { itemId: "c", name: "Bread", quantity: null, lineTotal: 3 },
    { itemId: "d", name: "Coffee beans", quantity: null, lineTotal: 10 },
    { itemId: "e", name: "Paper towels", quantity: null, lineTotal: 6 },
    { itemId: "f", name: "Kettle", quantity: null, lineTotal: 25 },
  ];
  const history = [
    // Aldi knows 4 items: cheaper on a, b, c; dearer on d.
    h("Aldi", "2026-11-10", "Bananas", 1.5),
    h("Aldi", "2026-11-10", "Whole milk gal", 3.5),
    h("Aldi", "2026-11-12", "Bread", 2.5),
    h("Aldi", "2026-11-12", "Coffee beans", 11),
    // Target knows 2: cheaper on d, same price on e.
    h("Target", "2026-11-20", "Coffee beans", 8),
    h("Target", "2026-11-20", "Paper towels", 6),
  ];

  it("basket: the store with the biggest net saving, over the items it has a price for", () => {
    const r = compareReceipt(input(items, history));
    expect(r.basket).toEqual({ store: "Target", itemsCompared: 2, itemsTotal: 6, paidHere: 16, priceThere: 14, saving: 2, oldestDate: "2026-11-20", newestDate: "2026-11-20" });
    // Aldi: 19 here vs 18.5 there = 0.5, smaller.
    expect(r.comparedItems).toBe(5);
  });

  it("split: greedy per item; a tie keeps this store; the rest stays here", () => {
    const r = compareReceipt(input(items, history));
    expect(r.split).toEqual({
      saving: 3.5, // 0.5 + 0.5 + 0.5 + 2; paper towels (same price) stay here
      groups: [
        { store: "Aldi", items: [{ itemId: "a", name: "Bananas" }, { itemId: "b", name: "Whole milk gal" }, { itemId: "c", name: "Bread" }] },
        { store: "Target", items: [{ itemId: "d", name: "Coffee beans" }] },
      ],
      restStore: "Walmart",
      oldestDate: "2026-11-10",
      newestDate: "2026-11-20",
    });
    expect(r.items.map((i) => i.itemId)).toEqual(["a", "b", "c", "d"]);
  });

  it("split tie between two other stores → the alphabetically first", () => {
    const r = compareReceipt(input(items.slice(0, 1), [h("Zeta Mart", "2026-11-20", "Bananas", 1), h("Aldi", "2026-11-01", "Bananas", 1)]));
    expect(r.split?.groups.map((g) => g.store)).toEqual(["Aldi"]);
  });

  it("a basket needs ≥ 2 compared items; a split that equals the basket is not repeated", () => {
    const one = compareReceipt(input(items.slice(0, 1), [h("Aldi", "2026-11-10", "Bananas", 1.5)]));
    expect(one.basket).toBeNull();
    expect(one.split?.saving).toBe(0.5);
    const two = compareReceipt(input(items.slice(0, 2), history.slice(0, 2)));
    expect(two.basket).toMatchObject({ store: "Aldi", saving: 1 });
    expect(two.split).toBeNull();
  });

  it("clusters spellings of one store and shows the newest spelling", () => {
    const r = compareReceipt(input(items.slice(0, 2), [h("ALDI #123", "2026-11-01", "Bananas", 1.5), h("Aldi", "2026-11-20", "Whole milk gal", 3.5)]));
    expect(r.basket).toMatchObject({ store: "Aldi", itemsCompared: 2 });
  });
});
