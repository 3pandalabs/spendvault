// Business exports (0006): QuickBooks Online bank upload, Xero bank statement
// and an accountant CSV. Pure module (no env/db). File exports only: no OAuth.

import { toCsv } from "../csv.js";
import { businessAmount, businessPct, categoryLabelOf, lineLabel, type BizUse, type ScheduleCLine } from "./scheduleC.js";

export type ExportRow = {
  id: string;
  postedOn: string; // YYYY-MM-DD
  merchant: string;
  descriptionRaw: string;
  amount: number; // positive
  direction: "debit" | "credit";
  category: string;
  use: BizUse | null;
  pct: number | null;
  line: ScheduleCLine | null;
  receiptId: string | null;
  note: string | null;
  tags: readonly string[];
};

/** YYYY-MM-DD → MM/DD/YYYY (QuickBooks Online / US Xero). */
export function usDate(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) throw new Error("bad date");
  return `${m[2]}/${m[3]}/${m[1]}`;
}

/**
 * The amount a bookkeeping row carries: money out negative, money in positive.
 * `businessOnly` exports carry the business portion of a split (that is what
 * goes in the books); a full export carries the bank amount.
 */
export function signedAmount(r: ExportRow, businessOnly: boolean): number {
  const base = businessOnly ? businessAmount(r.amount, businessPct(r.use, r.pct)) : r.amount;
  return r.direction === "debit" ? -base : base;
}

/** Rows a `businessOnly` export keeps: business or split (> 0%). */
export const isBusinessRow = (r: Pick<ExportRow, "use" | "pct">) => (businessPct(r.use, r.pct) ?? 0) > 0;

const oneLine = (s: string) => s.replace(/[\r\n\t]+/g, " ").replace(/\s+/g, " ").trim();

/**
 * QuickBooks Online "Upload from file" 3-column CSV: Date, Description, Amount
 * (MM/DD/YYYY, negative = money out). No BOM: QBO's importer reads the header row literally.
 */
export function quickbooksCsv(rows: readonly ExportRow[], businessOnly: boolean): string {
  const kept = businessOnly ? rows.filter(isBusinessRow) : rows;
  return toCsv(
    ["Date", "Description", "Amount"],
    kept.map((r) => [usDate(r.postedOn), oneLine(r.merchant === r.descriptionRaw ? r.merchant : `${r.merchant} - ${r.descriptionRaw}`).slice(0, 200), signedAmount(r, businessOnly)]),
    { bom: false },
  );
}

/** Xero bank statement CSV: Date, Amount, Payee, Description, Reference (MM/DD/YYYY for a US org). */
export function xeroCsv(rows: readonly ExportRow[], businessOnly: boolean): string {
  const kept = businessOnly ? rows.filter(isBusinessRow) : rows;
  return toCsv(
    ["Date", "Amount", "Payee", "Description", "Reference"],
    kept.map((r) => [usDate(r.postedOn), signedAmount(r, businessOnly), oneLine(r.merchant).slice(0, 100), oneLine(r.descriptionRaw).slice(0, 200), r.id.slice(0, 8)]),
    { bom: false },
  );
}

export const ACCOUNTANT_HEADERS = [
  "date",
  "merchant",
  "amount",
  "business_pct",
  "business_amount",
  "schedule_c_line",
  "category",
  "receipt",
  "receipt_link",
  "notes",
  "tags",
] as const;

/**
 * Accountant CSV: one row per transaction, expenses positive and refunds
 * negative (like the tax CSV). `receiptLink(id)` builds the sign-in-required web link.
 */
export function accountantCsv(rows: readonly ExportRow[], businessOnly: boolean, receiptLink: (receiptId: string) => string): string {
  const kept = businessOnly ? rows.filter(isBusinessRow) : rows;
  return toCsv(
    ACCOUNTANT_HEADERS,
    kept.map((r) => {
      const sign = r.direction === "debit" ? 1 : -1;
      const pct = businessPct(r.use, r.pct);
      return [
        r.postedOn,
        r.merchant,
        sign * r.amount,
        pct ?? "",
        pct === null ? "" : sign * businessAmount(r.amount, pct),
        lineLabel(r.line),
        categoryLabelOf(r.category),
        r.receiptId ? "yes" : "no",
        r.receiptId ? receiptLink(r.receiptId) : "",
        r.note ?? "",
        r.tags.join(" "),
      ];
    }),
  );
}
