import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { fileTypeOf } from "../../src/lib/ingest/classify.js";
import { looksLikeOfx, parseOfxBuffer, parseQifBuffer, qifDate } from "../../src/lib/ingest/ofx.js";
import { categoryFromHint, detectPreset } from "../../src/lib/ingest/presets.js";
import { fingerprints } from "../../src/lib/ingest/reconcile.js";
import { parseCsvBuffer } from "../../src/lib/ingest/tabular.js";

// All fixtures are fabricated rows (no real data).
const fx = (name: string) => readFileSync(fileURLToPath(new URL(`../fixtures/imports/${name}`, import.meta.url)));

describe("OFX / QFX", () => {
  it("is recognised by extension, mime and content", () => {
    expect(fileTypeOf(null, "Download.QFX")).toBe("ofx");
    expect(fileTypeOf("application/x-ofx", "activity")).toBe("ofx");
    expect(fileTypeOf(null, "export.qif")).toBe("qif");
    expect(looksLikeOfx(fx("checking.ofx").toString("utf8"))).toBe(true);
    expect(looksLikeOfx("Date,Description,Amount")).toBe(false);
  });

  it("parses an OFX 1.x (SGML) bank download", () => {
    const r = parseOfxBuffer(fx("checking.ofx"));
    expect(r.parser).toBe("ofx");
    expect(r.accountKind).toBe("bank");
    expect(r.last4).toBe("5678");
    expect(r.currency).toBe("USD");
    expect(r.periodStart).toBe("2026-11-01");
    expect(r.periodEnd).toBe("2026-11-20");
    expect(r.closingBalance).toBe(3120.44);
    expect(r.txns).toHaveLength(4);
    expect(r.txns[0]).toMatchObject({ postedOn: "2026-11-03", amount: 42.17, direction: "debit", externalId: "2026110300001" });
    expect(r.txns[0].description).toBe("TRADER JOES #000 POS PURCHASE");
    expect(r.txns[2]).toMatchObject({ amount: 2500, direction: "credit" });
    expect(r.txns[3].description).toBe("BLUE BOTTLE COFFEE & CO");
  });

  it("parses an OFX 2.x (XML) credit card QFX", () => {
    const r = parseOfxBuffer(fx("card.qfx"));
    expect(r.accountKind).toBe("credit_card");
    expect(r.institutionName).toBe("Chase");
    expect(r.last4).toBe("4321");
    expect(r.closingBalance).toBe(512.33);
    expect(r.txns.map((t) => [t.postedOn, t.amount, t.direction, t.externalId])).toEqual([
      ["2026-11-02", 64.2, "debit", "FIT-0001"],
      ["2026-11-20", 300, "credit", "FIT-0002"],
    ]);
  });

  it("dedupes by FITID: same id = same fingerprint even if the description changes", () => {
    const base = { postedOn: "2026-11-02", amount: 64.2, direction: "debit" as const, externalId: "FIT-0001" };
    const [a] = fingerprints("acct", [{ ...base, description: "AMAZON MKTPL*AB12CD" }]);
    const [b] = fingerprints("acct", [{ ...base, description: "Amazon Marketplace" }]);
    const [c] = fingerprints("acct", [{ ...base, externalId: "FIT-0002", description: "AMAZON MKTPL*AB12CD" }]);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    // Without a FITID: amount + date + description.
    const [d] = fingerprints("acct", [{ ...base, externalId: null, description: "AMAZON" }]);
    const [e] = fingerprints("acct", [{ ...base, externalId: null, description: "AMAZON" }]);
    expect(d).toBe(e);
    expect(d).not.toBe(a);
  });

  it("returns nothing for a non-OFX file", () => {
    expect(parseOfxBuffer(Buffer.from("hello")).txns).toHaveLength(0);
  });
});

describe("QIF", () => {
  it("reads dates in every Quicken style", () => {
    expect(qifDate("11/05'26", "MDY")).toBe("2026-11-05");
    expect(qifDate(" 1/ 5'26", "MDY")).toBe("2026-01-05");
    expect(qifDate("11/20/2026", "MDY")).toBe("2026-11-20");
    expect(qifDate("20/11/2026", "DMY")).toBe("2026-11-20");
  });

  it("parses a bank QIF with category hints and transfers", () => {
    const r = parseQifBuffer(fx("checking.qif"));
    expect(r.parser).toBe("qif");
    expect(r.accountKind).toBe("bank");
    expect(r.last4).toBe("9876");
    expect(r.txns.map((t) => [t.postedOn, t.amount, t.direction, t.categoryHint])).toEqual([
      ["2026-11-03", 42.17, "debit", "Groceries"],
      ["2026-11-05", 120, "debit", "Utilities"],
      ["2026-11-15", 2500, "credit", "Salary"],
      ["2026-11-16", 300, "debit", "Transfer"],
    ]);
  });
});

describe("competitor CSV presets", () => {
  const cases: Array<{ file: string; key: string; n: number; first: { postedOn: string; amount: number; direction: string; hint: string }; credit: number }> = [
    { file: "mint.csv", key: "mint", n: 5, first: { postedOn: "2026-11-03", amount: 42.17, direction: "debit", hint: "Groceries" }, credit: 1 },
    { file: "ynab.csv", key: "ynab", n: 3, first: { postedOn: "2026-11-03", amount: 42.17, direction: "debit", hint: "Groceries" }, credit: 1 },
    { file: "monarch.csv", key: "monarch", n: 3, first: { postedOn: "2026-11-03", amount: 42.17, direction: "debit", hint: "Groceries" }, credit: 1 },
    { file: "copilot.csv", key: "copilot", n: 3, first: { postedOn: "2026-11-03", amount: 42.17, direction: "debit", hint: "Groceries" }, credit: 1 },
    { file: "rocketmoney.csv", key: "rocketmoney", n: 3, first: { postedOn: "2026-11-03", amount: 42.17, direction: "debit", hint: "Groceries" }, credit: 1 },
  ];
  for (const c of cases) {
    it(`detects and maps ${c.key}`, () => {
      const r = parseCsvBuffer(fx(c.file), { homeCountry: "US" });
      expect(r.parser).toBe(`csv:${c.key}`);
      expect(r.sourceKind).toBe("csv");
      expect(r.txns).toHaveLength(c.n);
      const t = r.txns[0];
      expect([t.postedOn, t.amount, t.direction, t.categoryHint]).toEqual([c.first.postedOn, c.first.amount, c.first.direction, c.first.hint]);
      expect(r.txns.filter((x) => x.direction === "credit")).toHaveLength(c.credit);
      expect(r.txns.find((x) => x.direction === "credit")?.amount).toBe(2500);
    });
  }

  it("leaves ordinary bank CSVs to the generic parser", () => {
    expect(detectPreset(["Transaction Date", "Post Date", "Description", "Category", "Type", "Amount", "Memo"])).toBeNull();
    const r = parseCsvBuffer(Buffer.from("Date,Description,Amount\n11/03/2026,TRADER JOES,-42.17\n11/04/2026,SHELL,-30.00\n"), { homeCountry: "US" });
    expect(r.parser).toBe("csv");
    expect(r.txns).toHaveLength(2);
  });

  it("maps source categories onto ours", () => {
    expect(categoryFromHint("Credit Card Payment")).toBe("card_payment");
    expect(categoryFromHint("Restaurants & Bars")).toBe("dining");
    expect(categoryFromHint("Dining Out")).toBe("dining");
    expect(categoryFromHint("Gas & Electric")).toBe("utilities");
    expect(categoryFromHint("Gas")).toBe("fuel");
    expect(categoryFromHint("Paycheck")).toBe("income");
    expect(categoryFromHint("Movies & DVDs")).toBe("entertainment");
    expect(categoryFromHint("Transfer")).toBe("transfers");
    expect(categoryFromHint("Uncategorized")).toBeNull();
    expect(categoryFromHint("Zzz")).toBeNull();
  });
});
