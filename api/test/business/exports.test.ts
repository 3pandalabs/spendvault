import { describe, expect, it } from "vitest";
import { ACCOUNTANT_HEADERS, accountantCsv, quickbooksCsv, signedAmount, usDate, xeroCsv, type ExportRow } from "../../src/lib/business/exports.js";

const row = (p: Partial<ExportRow>): ExportRow => ({
  id: "0f8fad5b-d9cb-469f-a165-70867728950e",
  postedOn: "2026-03-07",
  merchant: "Home Depot",
  descriptionRaw: "HOME DEPOT #123",
  amount: 84.5,
  direction: "debit",
  category: "shopping",
  use: "business",
  pct: 100,
  line: "supplies",
  receiptId: null,
  note: null,
  tags: [],
  ...p,
});

const lines = (csv: string) => csv.split("\r\n").filter(Boolean);

const rows = [
  row({}),
  row({ id: "1f8fad5b-d9cb-469f-a165-70867728950e", postedOn: "2026-03-09", merchant: "Shell", descriptionRaw: "Shell", category: "fuel", amount: 60, use: "split", pct: 25, line: "car_truck" }),
  row({ id: "2f8fad5b-d9cb-469f-a165-70867728950e", postedOn: "2026-03-10", merchant: "Kroger", descriptionRaw: "Kroger", amount: 40, use: "personal", pct: 0 }),
  row({ id: "3f8fad5b-d9cb-469f-a165-70867728950e", postedOn: "2026-03-11", merchant: "Square deposit", descriptionRaw: "Square deposit", amount: 1200, direction: "credit", category: "income", line: null }),
  row({ id: "4f8fad5b-d9cb-469f-a165-70867728950e", postedOn: "2026-03-12", merchant: "Target", descriptionRaw: "Target", amount: 15, use: null, pct: null }),
];

describe("dates and amounts", () => {
  it("MM/DD/YYYY", () => {
    expect(usDate("2026-03-07")).toBe("03/07/2026");
    expect(usDate("2026-12-31")).toBe("12/31/2026");
    expect(() => usDate("03/07/2026")).toThrow();
  });
  it("money out is negative; business-only carries the business portion", () => {
    expect(signedAmount(rows[0], true)).toBe(-84.5);
    expect(signedAmount(rows[1], true)).toBe(-15);
    expect(signedAmount(rows[1], false)).toBe(-60);
    expect(signedAmount(rows[3], true)).toBe(1200);
  });
});

describe("QuickBooks Online 3-column", () => {
  it("has exactly Date, Description, Amount, no BOM, business rows only", () => {
    const csv = quickbooksCsv(rows, true);
    expect(csv.charCodeAt(0)).not.toBe(0xfeff);
    const l = lines(csv);
    expect(l[0]).toBe("Date,Description,Amount");
    expect(l.slice(1)).toEqual(["03/07/2026,Home Depot - HOME DEPOT #123,-84.5", "03/09/2026,Shell,-15", "03/11/2026,Square deposit,1200"]);
    for (const x of l) expect(x.split(",")).toHaveLength(3);
  });
  it("full export keeps every row at the bank amount", () => {
    const l = lines(quickbooksCsv(rows, false));
    expect(l).toHaveLength(6);
    expect(l[2]).toBe("03/09/2026,Shell,-60");
    expect(l[5]).toBe("03/12/2026,Target,-15");
  });
  it("quotes commas and neutralizes formulas", () => {
    const l = lines(quickbooksCsv([row({ merchant: "=HYPERLINK(1)", descriptionRaw: "=HYPERLINK(1)" }), row({ merchant: "Joe's, Inc", descriptionRaw: "Joe's, Inc" })], true));
    expect(l[1]).toBe("03/07/2026,'=HYPERLINK(1),-84.5");
    expect(l[2]).toBe('03/07/2026,"Joe\'s, Inc",-84.5');
  });
});

describe("Xero bank statement", () => {
  it("Date, Amount, Payee, Description, Reference", () => {
    const l = lines(xeroCsv(rows, true));
    expect(l[0]).toBe("Date,Amount,Payee,Description,Reference");
    expect(l[1]).toBe("03/07/2026,-84.5,Home Depot,HOME DEPOT #123,0f8fad5b");
    expect(l[2]).toBe("03/09/2026,-15,Shell,Shell,1f8fad5b");
    expect(l).toHaveLength(4);
    expect(xeroCsv(rows, true).charCodeAt(0)).not.toBe(0xfeff);
  });
});

describe("accountant CSV", () => {
  it("has the agreed columns and business math", () => {
    const csv = accountantCsv(
      [row({ receiptId: "r1", note: "drywall", tags: ["job-12", "business"] }), rows[1], rows[2], row({ direction: "credit", amount: 10, merchant: "Home Depot refund" })],
      true,
      (id) => `https://example.test/r/${id}`,
    );
    const l = lines(csv.replace(/^﻿/, ""));
    expect(l[0]).toBe(ACCOUNTANT_HEADERS.join(","));
    expect(l[0]).toBe("date,merchant,amount,business_pct,business_amount,schedule_c_line,category,receipt,receipt_link,notes,tags");
    expect(l[1]).toBe("2026-03-07,Home Depot,84.5,100,84.5,Line 22 Supplies,Shopping,yes,https://example.test/r/r1,drywall,job-12 business");
    expect(l[2]).toBe("2026-03-09,Shell,60,25,15,Line 9 Car and truck expenses,Gas & fuel,no,,,");
    expect(l[3]).toBe("2026-03-07,Home Depot refund,-10,100,-10,Line 22 Supplies,Shopping,no,,,");
    expect(l).toHaveLength(4); // the personal row is dropped
  });
  it("full export includes unmarked rows with blank business columns", () => {
    const l = lines(accountantCsv([rows[4]], false, () => ""));
    expect(l[1]).toBe("2026-03-12,Target,15,,,Line 22 Supplies,Shopping,no,,,");
  });
});
