// Shared shapes for the ingest pipeline. Pure module (no env/db).

export type Direction = "debit" | "credit";
export type AccountKind = "credit_card" | "bank" | "unknown";
export type SourceKind = "statement" | "alert" | "csv";
export type DateOrder = "DMY" | "MDY";

export type ParsedTxn = {
  postedOn: string; // YYYY-MM-DD
  description: string;
  amount: number; // > 0, major units
  direction: Direction;
  /** Bank-issued id (OFX FITID): the dedupe key when present. */
  externalId?: string | null;
  /** Category from the source app (Mint, YNAB, QIF "L" line...), mapped by `categoryFromHint`. */
  categoryHint?: string | null;
};

export type ParseResult = {
  parser: string; // "rules:statement" | "rules:alert" | "csv" | "llm"
  sourceKind: SourceKind;
  institutionKey?: string | null;
  institutionName?: string | null; // free text from the LLM, mapped to a key later
  accountKind: AccountKind;
  last4?: string | null;
  currency?: string | null;
  periodStart?: string | null;
  periodEnd?: string | null;
  previousBalance?: number | null;
  totalDue?: number | null;
  closingBalance?: number | null;
  /** Credit cards (0003): payment due date, minimum payment due, credit limit. */
  dueDate?: string | null;
  minimumDue?: number | null;
  creditLimit?: number | null;
  /** 0026: purchase APR in percent from a US card statement (rules parser only). */
  purchaseApr?: number | null;
  txns: ParsedTxn[];
};

export const emptyResult = (parser: string, sourceKind: SourceKind): ParseResult => ({
  parser,
  sourceKind,
  accountKind: "unknown",
  txns: [],
});
