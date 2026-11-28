// CSV exports from other budgeting apps (Mint, YNAB, Monarch, Copilot, Rocket
// Money), detected by their header row, plus mapping their categories onto
// ours as hints. Pure module (no env/db).
//
// Column layouts follow each app's documented export. Sign conventions differ
// per app, so each preset says how to read the amount; the source category
// rides along as `categoryHint` (our own merchant rules still win, user rules
// win over both).
import type { Category } from "../categories.js";
import { inferDateOrder, parseDate, parseLooseAmount } from "./text.js";
import type { DateOrder, ParsedTxn, ParseResult } from "./types.js";

export type PresetKey = "mint" | "ynab" | "monarch" | "copilot" | "rocketmoney";

type Row = Record<string, string>;
type Preset = {
  key: PresetKey;
  name: string;
  /** Every one of these headers must be present (lowercased, trimmed). */
  requires: string[];
  /** One transaction from a row, or null to skip it. `amount` > 0 always. */
  read: (r: Row, num: (v: string | undefined) => number | null) => { date: string; description: string; amount: number; direction: "debit" | "credit"; hint: string | null } | null;
};

const signed = (n: number, negativeIsDebit: boolean) => ({ amount: Math.abs(n), direction: (n < 0) === negativeIsDebit ? ("debit" as const) : ("credit" as const) });
const pick = (...v: Array<string | undefined>) => v.map((x) => x?.trim()).find((x) => x) ?? "";

export const PRESETS: Preset[] = [
  {
    key: "mint",
    name: "Mint",
    requires: ["date", "description", "original description", "amount", "transaction type", "category"],
    read: (r, num) => {
      const n = num(r["amount"]);
      if (!n) return null;
      return {
        date: r["date"],
        description: pick(r["description"], r["original description"]),
        amount: Math.abs(n),
        direction: /credit/i.test(r["transaction type"] ?? "") ? "credit" : "debit",
        hint: r["category"] || null,
      };
    },
  },
  {
    key: "ynab",
    name: "YNAB",
    requires: ["account", "date", "payee", "outflow", "inflow"],
    read: (r, num) => {
      const out = num(r["outflow"]) ?? 0;
      const inn = num(r["inflow"]) ?? 0;
      const hint = r["category"] || (r["category group/category"] ?? "").split(":").pop()?.trim() || null;
      const desc = pick(r["payee"], r["memo"]);
      if (Math.abs(out) > 0) return { date: r["date"], description: desc, amount: Math.abs(out), direction: "debit", hint };
      if (Math.abs(inn) > 0) return { date: r["date"], description: desc, amount: Math.abs(inn), direction: "credit", hint: /ready to assign|inflow/i.test(hint ?? "") ? "Income" : hint };
      return null;
    },
  },
  {
    key: "monarch",
    name: "Monarch",
    requires: ["date", "merchant", "category", "account", "original statement", "amount"],
    // Expenses are negative.
    read: (r, num) => {
      const n = num(r["amount"]);
      if (!n) return null;
      return { date: r["date"], description: pick(r["merchant"], r["original statement"]), ...signed(n, true), hint: r["category"] || null };
    },
  },
  {
    key: "copilot",
    name: "Copilot",
    requires: ["date", "name", "amount", "status", "category", "type"],
    // Expenses are positive; income and refunds negative. type: regular | income | internal transfer.
    read: (r, num) => {
      const n = num(r["amount"]);
      if (!n) return null;
      const type = (r["type"] ?? "").toLowerCase();
      const hint = type.includes("transfer") ? "Transfer" : r["category"] || r["parent category"] || null;
      const s = signed(n, false);
      return { date: r["date"], description: r["name"], amount: s.amount, direction: type === "income" ? "credit" : s.direction, hint };
    },
  },
  {
    key: "rocketmoney",
    name: "Rocket Money",
    requires: ["date", "original date", "account type", "account name", "name", "amount", "category"],
    // Expenses are positive, income negative.
    read: (r, num) => {
      const n = num(r["amount"]);
      if (!n) return null;
      return { date: r["original date"] || r["date"], description: pick(r["custom name"], r["name"], r["description"]), ...signed(n, false), hint: r["category"] || null };
    },
  },
];

const normHeader = (h: string) => h.replace(/^﻿/, "").trim().toLowerCase().replace(/\s+/g, " ");

/** The app a CSV header row came from, or null. */
export function detectPreset(header: string[]): Preset | null {
  const set = new Set(header.map(normHeader));
  return PRESETS.find((p) => p.requires.every((h) => set.has(h))) ?? null;
}

/** Parse rows (header first) with a detected preset. */
export function parsePresetRows(rows: string[][], opts: { homeCountry?: "IN" | "US" } = {}): ParseResult | null {
  if (!rows.length) return null;
  const preset = detectPreset(rows[0]);
  if (!preset) return null;
  const header = rows[0].map(normHeader);
  const objects: Row[] = rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, String(r[i] ?? "").trim()])));
  const num = (v: string | undefined) => {
    const a = parseLooseAmount(v ?? "");
    if (!a || !a.value) return a ? 0 : null;
    return a.negative || a.marker === "dr" ? -a.value : a.value;
  };
  const read = objects.map((o) => preset.read(o, num)).filter((x): x is NonNullable<typeof x> => !!x && !!x.date);
  const fallback: DateOrder = opts.homeCountry === "IN" ? "DMY" : "MDY";
  const order = inferDateOrder(read.map((x) => x.date), fallback);
  const txns: ParsedTxn[] = [];
  for (const x of read) {
    const postedOn = parseDate(x.date.split(/[ T](?=\d{1,2}:\d{2})/)[0], order);
    if (!postedOn || !(x.amount > 0)) continue;
    txns.push({
      postedOn,
      description: (x.description || "Transaction").replace(/\s+/g, " ").slice(0, 300),
      amount: Math.round(x.amount * 100) / 100,
      direction: x.direction,
      categoryHint: x.hint ? x.hint.slice(0, 80) : null,
    });
  }
  const dates = txns.map((t) => t.postedOn).sort();
  return {
    parser: `csv:${preset.key}`,
    sourceKind: "csv",
    accountKind: "unknown",
    currency: opts.homeCountry === "IN" ? "INR" : "USD",
    periodStart: dates[0] ?? null,
    periodEnd: dates[dates.length - 1] ?? null,
    txns,
  };
}

// ---------------------------------------------------------------- category hints

// First match wins, so the specific phrases sit above the generic ones
// ("Credit Card Payment" before "Payment", "Gas & Electric" before "Gas").
const HINTS: Array<[RegExp, Category]> = [
  [/credit\s*card\s*payment|card\s*payment|^payment$|balance\s*payment/i, "card_payment"],
  [/transfer|venmo|zelle|cash\s*app/i, "transfers"],
  [/paycheck|salary|wages|income|interest\s*(earned|income)|dividend|refund|reimburse|deposit|rewards?|cash\s*back/i, "income"],
  [/invest|brokerage|retirement|401k|\bira\b|crypto/i, "investments"],
  [/gas\s*&\s*electric|electric|utilit|water|sewer|trash|heating/i, "utilities"],
  [/food\s*delivery|delivery/i, "food_delivery"],
  [/grocer|supermarket/i, "groceries"],
  [/restaurant|dining|fast\s*food|coffee|cafe|\bbars?\b|alcohol|food/i, "dining"],
  [/\bgas\b|fuel|petrol|ev\s*charging/i, "fuel"],
  [/ride\s*share|taxi|uber|lyft|parking|toll|public\s*trans|transit|auto\s*&\s*transport|transportation|\bcar\b|\bauto\b/i, "transport"],
  [/travel|hotel|lodging|air\s*travel|airline|flight|vacation|rental\s*car/i, "travel"],
  [/phone|mobile|internet|cable|wireless|telecom/i, "telecom"],
  [/subscription|streaming|software|membership/i, "subscriptions"],
  [/entertain|movie|music|game|hobbies|events?|sports/i, "entertainment"],
  [/health|medical|doctor|dentist|pharma|fitness|gym|wellness|personal\s*care/i, "health"],
  [/education|tuition|school|books|student/i, "education"],
  [/mortgage|rent|housing|home\s*(improvement|maintenance)?/i, "rent"],
  [/insurance/i, "insurance"],
  [/loan|emi|financing/i, "emi_loans"],
  [/fee|interest|charge|penalt|finance\s*charge|service\s*charge|atm\s*fee/i, "fees_charges"],
  [/cash|atm|withdraw/i, "cash"],
  [/shopping|clothing|electronics|merchandise|amazon|gifts?|household|pets?|kids|furnish/i, "shopping"],
];

/** Our category for another app's category name, or null when it says nothing useful. */
export function categoryFromHint(hint: string | null | undefined): Category | null {
  const h = hint?.trim();
  if (!h || /^(uncategori[sz]ed|other|misc|miscellaneous|none|n\/a)$/i.test(h)) return null;
  for (const [re, cat] of HINTS) if (re.test(h)) return cat;
  return null;
}
