// Indian statement formats (2026-12-30), all on SYNTHETIC fixtures
// (test/fixtures/indiaStatements.ts, encryptedPdf.ts): no real customer statement.
// Card PDFs: HDFC + ICICI (statement.test.ts), SBI Card, Axis, Kotak. Bank PDFs:
// SBI (statement.test.ts), HDFC, ICICI, Axis, Kotak. XLS-as-HTML: SBI, ICICI bank.
// Plus DD/MM dates, Cr/Dr + SBI Card C/D markers, Indian digit grouping, and
// password-protected PDFs (needs_password → works with the right password).
import { describe, expect, it } from "vitest";
import { extractPdfText } from "../../src/lib/ingest/pdf.js";
import { parseStatementText } from "../../src/lib/ingest/statement.js";
import { parseCsvBuffer, parseXlsBuffer } from "../../src/lib/ingest/tabular.js";
import { findAmounts, findLast4 } from "../../src/lib/ingest/text.js";
import { institutionFromText } from "../../src/lib/institutions.js";
import type { ParseResult } from "../../src/lib/ingest/types.js";
import { makeEncryptedPdf, sbiCardRuns } from "../fixtures/encryptedPdf.js";
import * as F from "../fixtures/indiaStatements.js";

/** Parse the way process.ts does: institution from the first page, its country + kinds. */
function parse(text: string): ParseResult & { inst: string | undefined } {
  const inst = institutionFromText(text.slice(0, 3000));
  return { ...parseStatementText(text, { country: inst?.country ?? null, kinds: inst?.kinds, homeCountry: "IN" }), inst: inst?.key };
}
const rows = (r: ParseResult) => r.txns.map((t) => [t.postedOn, t.amount, t.direction]);
const sum = (r: ParseResult, dir: "debit" | "credit") => Math.round(r.txns.filter((t) => t.direction === dir).reduce((a, t) => a + t.amount, 0) * 100) / 100;

describe("Indian card statements (PDF text)", () => {
  it("SBI Card: dd Mon yy dates, C/D markers, summary, limit with Indian grouping", () => {
    const r = parse(F.SBI_CARD);
    expect(r.inst).toBe("sbicard");
    expect(r.accountKind).toBe("credit_card");
    expect(r.currency).toBe("INR");
    expect(r.last4).toBe("9012");
    expect(rows(r)).toEqual([
      ["2026-10-18", 4500, "credit"],
      ["2026-10-20", 2150, "debit"],
      ["2026-10-25", 1830, "debit"],
      ["2026-11-02", 800, "debit"],
      ["2026-11-09", 2000, "debit"],
      ["2026-11-11", 300, "credit"], // only the " C" marker says credit
    ]);
    expect(r.txns[1].description).toBe("BIG BAZAAR MUMBAI IN");
    expect(r).toMatchObject({ periodStart: "2026-10-16", periodEnd: "2026-11-15", previousBalance: 4500, totalDue: 6480, minimumDue: 340, creditLimit: 150000, dueDate: "2026-12-05" });
    // Reconciles: previous + debits − credits = total due.
    expect(4500 + sum(r, "debit") - sum(r, "credit")).toBe(6480);
  });

  it("Axis card: Dr/Cr on every amount, header row with mixed values (amounts + a date)", () => {
    const r = parse(F.AXIS_CARD);
    expect(r.inst).toBe("axis");
    expect(r.accountKind).toBe("credit_card");
    expect(r.last4).toBe("3456");
    expect(rows(r)).toEqual([
      ["2026-10-03", 1200, "credit"],
      ["2026-10-07", 1349, "debit"],
      ["2026-10-14", 2000, "debit"],
      ["2026-10-19", 499, "debit"],
      ["2026-10-22", 499, "credit"],
      ["2026-10-28", 170, "debit"],
    ]);
    expect(r).toMatchObject({ totalDue: 3519, minimumDue: 180, previousBalance: 1200, creditLimit: 200000, dueDate: "2026-11-20" });
    expect(1200 + sum(r, "debit") - sum(r, "credit")).toBe(3519);
  });

  it("Kotak card: 'Cr' only on credits, 'Previous Amount Due', rows continue after a page footer", () => {
    const r = parse(F.KOTAK_CARD);
    expect(r.inst).toBe("kotak");
    expect(r.accountKind).toBe("credit_card");
    expect(r.last4).toBe("7788");
    expect(rows(r)).toEqual([
      ["2026-10-14", 2000, "credit"],
      ["2026-10-16", 612.5, "debit"],
      ["2026-10-21", 1248, "debit"],
      ["2026-11-03", 749, "debit"],
      ["2026-11-08", 3001, "debit"],
    ]);
    expect(r).toMatchObject({ totalDue: 5610.5, minimumDue: 290, previousBalance: 2000, dueDate: "2026-12-02" });
  });
});

describe("Indian bank statements (PDF text)", () => {
  it("HDFC savings: dd/mm/yy, wrapped narration, ref column dropped, account number beats a masked debit card", () => {
    const r = parse(F.HDFC_BANK);
    expect(r.inst).toBe("hdfc");
    expect(r.accountKind).toBe("bank");
    expect(r.last4).toBe("4321");
    expect(rows(r)).toEqual([
      ["2026-10-01", 356, "debit"],
      ["2026-10-04", 75000, "credit"],
      ["2026-10-09", 2345.6, "debit"],
      ["2026-10-15", 5000, "debit"],
      ["2026-10-31", 212, "credit"],
    ]);
    expect(r.txns[0].description).toBe("UPI-ZOMATO-ZOMATO@HDFC-HDFC0000001-628800000001 -FOOD ORDER");
    expect(r.txns[2].description).toBe("POS 416021XXXXXX1234 RELIANCE SMART");
    expect(r).toMatchObject({ previousBalance: 20000, closingBalance: 87510.4 });
  });

  it("ICICI savings: rows start with a serial number; 0.00 in the unused column", () => {
    const r = parse(F.ICICI_BANK);
    expect(r.inst).toBe("icici");
    expect(r.accountKind).toBe("bank");
    expect(rows(r)).toEqual([
      ["2026-10-02", 425, "debit"],
      ["2026-10-05", 60000, "credit"],
      ["2026-10-12", 18000, "debit"],
      ["2026-10-20", 3000, "debit"],
    ]);
    expect(r.closingBalance).toBe(48575);
  });

  it("Axis savings: dd-mm-yyyy, opening balance row, branch code after the balance", () => {
    const r = parse(F.AXIS_BANK);
    expect(r.inst).toBe("axis");
    expect(r.last4).toBe("2345");
    expect(rows(r)).toEqual([
      ["2026-10-03", 512, "debit"],
      ["2026-10-10", 80000, "credit"],
      ["2026-10-18", 2400, "debit"],
    ]);
    expect(r).toMatchObject({ previousBalance: 15000, closingBalance: 92088 });
  });

  it("Kotak savings: balances printed as 12,345.00(Cr); direction from the balance", () => {
    const r = parse(F.KOTAK_BANK);
    expect(r.inst).toBe("kotak");
    expect(r.accountKind).toBe("bank");
    expect(rows(r)).toEqual([
      ["2026-10-01", 350, "credit"],
      ["2026-10-06", 12000, "credit"],
      ["2026-10-11", 1799, "debit"],
    ]);
    expect(r).toMatchObject({ previousBalance: 5000, closingBalance: 15551 });
  });
});

describe("XLS downloads that are really HTML tables", () => {
  it("SBI: 'd Mon yyyy' dates, &nbsp; empty cells, lakh grouping, account number with a leading _", () => {
    const r = parseXlsBuffer(Buffer.from(F.SBI_BANK_XLS_HTML), { country: "IN" });
    expect(r.accountKind).toBe("bank");
    expect(r.last4).toBe("2109");
    expect(rows(r)).toEqual([
      ["2026-10-02", 1245, "debit"],
      ["2026-10-07", 110000, "credit"],
      ["2026-10-18", 5000, "debit"],
    ]);
  });

  it("ICICI: serial column, '(INR )' headers, 0.00 in the unused column", () => {
    const r = parseCsvBuffer(Buffer.from(F.ICICI_BANK_XLS_HTML), { country: "IN" });
    expect(r.accountKind).toBe("bank");
    expect(r.last4).toBe("0099");
    expect(rows(r)).toEqual([
      ["2026-10-02", 425, "debit"],
      ["2026-10-13", 60000, "credit"],
      ["2026-10-20", 1234.5, "debit"],
    ]);
  });
});

describe("amount and number helpers", () => {
  it("reads Indian grouping and every Cr/Dr form", () => {
    expect(findAmounts("1,35,000.00").map((a) => a.value)).toEqual([135000]);
    expect(findAmounts("₹ 1,23,45,678.90")[0].value).toBe(12345678.9);
    expect(findAmounts("4,500.00 C")[0].marker).toBe("cr");
    expect(findAmounts("2,150.00 D")[0].marker).toBe("dr");
    expect(findAmounts("1,200.00 Cr")[0].marker).toBe("cr");
    expect(findAmounts("Rs. 499.00 Dr")[0].marker).toBe("dr");
    // A capital letter that starts a word is not a marker.
    expect(findAmounts("Rs 500.00 Debited")[0].marker).toBeNull();
    expect(findAmounts("500.00 D-Mart")[0].marker).toBeNull();
  });

  it("last 4: masked card first on cards; bank account number when it comes first", () => {
    expect(findLast4("Card No : 4893 77XX XXXX 1234")).toBe("1234");
    expect(findLast4("Account No :50100000004321\n POS 416021XXXXXX9999")).toBe("4321");
  });
});

describe("password-protected PDFs", () => {
  const PW = "TEST0101"; // synthetic
  const pdf = () => makeEncryptedPdf(sbiCardRuns(), PW);

  it("no password / wrong password → needs_password (nothing guessed)", async () => {
    expect(await extractPdfText(pdf(), [])).toEqual({ ok: false, reason: "needs_password" });
    expect(await extractPdfText(pdf(), ["wrong", "TEST0102"])).toEqual({ ok: false, reason: "needs_password" });
  });

  it("the right password (any position in the list) opens it and the rows parse", async () => {
    const r = await extractPdfText(pdf(), ["wrong", PW]);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.passwordIndex).toBe(1);
    const parsed = parseStatementText(r.pages.join("\n"), { country: "IN", kinds: ["credit_card"] });
    expect(rows(parsed)).toEqual([
      ["2026-10-18", 4500, "credit"],
      ["2026-10-20", 2150, "debit"],
      ["2026-10-25", 1830, "debit"],
    ]);
    expect(parsed.last4).toBe("9012");
  });
});
