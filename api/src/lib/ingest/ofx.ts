// OFX / QFX (Quicken, Money, most US banks' "download for Quicken") and QIF
// imports. Deterministic, no LLM. Pure module (no env/db).
//
// OFX 1.x is SGML (closing tags optional on leaf elements), 2.x is XML. Both
// are read with the same tolerant tag scanner: every <STMTTRN> block gives one
// transaction, leaf values run to the next "<". TRNAMT is signed from the
// account holder's side (negative = money out) for bank AND card accounts.
import { findLast4, parseDate } from "./text.js";
import type { AccountKind, DateOrder, ParsedTxn, ParseResult } from "./types.js";

const decodeEntities = (s: string) =>
  s
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/&amp;/gi, "&");

/** Leaf value of the first <TAG> inside `block` (SGML or XML). */
function leaf(block: string, tag: string): string | null {
  const m = block.match(new RegExp(`<${tag}>([^<\\r\\n]*)`, "i"));
  if (!m) return null;
  const v = decodeEntities(m[1]).trim();
  return v || null;
}

/** OFX date "YYYYMMDD[HHMMSS[.XXX]][[+-]TZ:NAME]" → YYYY-MM-DD (the date as printed; no TZ shift). */
export function ofxDate(raw: string | null): string | null {
  const m = raw?.match(/^(\d{4})(\d{2})(\d{2})/);
  if (!m) return null;
  return parseDate(`${m[1]}-${m[2]}-${m[3]}`);
}

function ofxAmount(raw: string | null): number | null {
  if (!raw) return null;
  // Some European exports use a decimal comma.
  const s = raw.replace(/\s+/g, "").replace(/,(\d{1,2})$/, ".$1").replace(/,/g, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** Is this buffer an OFX/QFX file (by content, whatever its name)? */
export function looksLikeOfx(text: string): boolean {
  const head = text.slice(0, 4000);
  return /OFXHEADER\s*[:=]/i.test(head) || /<OFX>/i.test(head);
}

export function parseOfxBuffer(buf: Buffer): ParseResult {
  const text = buf.toString("utf8").replace(/^﻿/, "");
  const result: ParseResult = { parser: "ofx", sourceKind: "csv", accountKind: "unknown", txns: [] };
  if (!looksLikeOfx(text)) return result;

  const isCard = /<CREDITCARDMSGSRSV1>|<CCSTMTRS>|<CCACCTFROM>/i.test(text);
  const isBank = /<BANKMSGSRSV1>|<BANKACCTFROM>/i.test(text);
  const accountKind: AccountKind = isCard ? "credit_card" : isBank ? "bank" : "unknown";
  const acctId = leaf(text, "ACCTID");
  const currency = leaf(text, "CURDEF")?.toUpperCase() ?? null;
  const org = leaf(text, "ORG");

  const txns: ParsedTxn[] = [];
  for (const m of text.matchAll(/<STMTTRN>([\s\S]*?)(?=<\/STMTTRN>|<STMTTRN>|<\/BANKTRANLIST>|$)/gi)) {
    const block = m[1];
    const postedOn = ofxDate(leaf(block, "DTPOSTED")) ?? ofxDate(leaf(block, "DTUSER"));
    const amount = ofxAmount(leaf(block, "TRNAMT"));
    if (!postedOn || amount === null || amount === 0) continue;
    const name = leaf(block, "NAME") ?? leaf(block, "PAYEE");
    const memo = leaf(block, "MEMO");
    const description = [name, memo && memo !== name ? memo : null].filter(Boolean).join(" ").replace(/\s+/g, " ").trim() || leaf(block, "TRNTYPE") || "Transaction";
    const fitid = leaf(block, "FITID");
    txns.push({
      postedOn,
      description: description.slice(0, 300),
      amount: Math.round(Math.abs(amount) * 100) / 100,
      direction: amount < 0 ? "debit" : "credit",
      externalId: fitid ? fitid.slice(0, 120) : null,
    });
  }

  const ledger = text.match(/<LEDGERBAL>([\s\S]*?)(?:<\/LEDGERBAL>|<AVAILBAL>|$)/i)?.[1];
  const balance = ledger ? ofxAmount(leaf(ledger, "BALAMT")) : null;
  const dates = txns.map((t) => t.postedOn).sort();
  return {
    ...result,
    institutionName: org,
    accountKind,
    last4: acctId ? (acctId.replace(/\D/g, "").slice(-4) || null) : null,
    currency,
    periodStart: ofxDate(leaf(text, "DTSTART")) ?? dates[0] ?? null,
    periodEnd: ofxDate(leaf(text, "DTEND")) ?? dates[dates.length - 1] ?? null,
    // Card balances are negative when you owe; store what's owed as positive.
    closingBalance: balance === null ? null : accountKind === "credit_card" ? Math.abs(balance) : balance,
    txns,
  };
}

// ---------------------------------------------------------------- QIF

/** QIF dates: "11/20/2026", "11/20'26", "11/20/26", " 1/ 5'26", "2026-11-20", "20.11.2026". */
export function qifDate(raw: string, order: DateOrder): string | null {
  const s = raw.trim().replace(/\s+/g, "").replace(/'/g, "/");
  return parseDate(s, order);
}

export function looksLikeQif(text: string): boolean {
  return /^\s*!(Type|Account|Option)\b/im.test(text.slice(0, 2000));
}

const QIF_SKIP_TYPES = /^(invst|memorized|cat|class|prices)/i;

export function parseQifBuffer(buf: Buffer, opts: { homeCountry?: "IN" | "US" } = {}): ParseResult {
  const text = buf.toString("utf8").replace(/^﻿/, "").replace(/\r/g, "");
  const result: ParseResult = { parser: "qif", sourceKind: "csv", accountKind: "unknown", txns: [] };
  if (!looksLikeQif(text)) return result;

  type Rec = { D?: string; T?: string; U?: string; P?: string; M?: string; L?: string; N?: string };
  const recs: Rec[] = [];
  let type = "";
  let cur: Rec = {};
  let accountName: string | null = null;
  let inAccountBlock = false;
  for (const lineRaw of text.split("\n")) {
    const line = lineRaw.trimEnd();
    if (!line) continue;
    if (line.startsWith("!")) {
      const header = line.slice(1);
      if (/^Account/i.test(header)) inAccountBlock = true;
      else if (/^Type:/i.test(header)) {
        type = header.slice(5).trim();
        inAccountBlock = false;
      }
      cur = {};
      continue;
    }
    if (line.startsWith("^")) {
      if (!inAccountBlock && !QIF_SKIP_TYPES.test(type)) recs.push(cur);
      cur = {};
      continue;
    }
    const code = line[0] as keyof Rec;
    const value = line.slice(1).trim();
    if (inAccountBlock) {
      if (code === ("N" as keyof Rec)) accountName = value;
      continue;
    }
    // Split lines (S/E/$) are ignored: the T line is the total.
    if ("DTUPMLN".includes(code) && cur[code] === undefined) cur[code] = value;
  }

  // Date order: a day > 12 in either position settles it; else by market (QIF is mostly US).
  let order: DateOrder = opts.homeCountry === "IN" ? "DMY" : "MDY";
  for (const r of recs) {
    const m = r.D?.replace(/\s+/g, "").match(/^(\d{1,2})[/.'-](\d{1,2})/);
    if (!m) continue;
    if (+m[1] > 12) {
      order = "DMY";
      break;
    }
    if (+m[2] > 12) {
      order = "MDY";
      break;
    }
  }

  const txns: ParsedTxn[] = [];
  for (const r of recs) {
    const postedOn = r.D ? qifDate(r.D, order) : null;
    const amount = ofxAmount((r.T ?? r.U ?? "").replace(/[$₹]/g, ""));
    if (!postedOn || amount === null || amount === 0) continue;
    const description = [r.P, r.M && r.M !== r.P ? r.M : null].filter(Boolean).join(" ").replace(/\s+/g, " ").trim() || "Transaction";
    // "[Account name]" in L is a transfer between accounts in Quicken.
    const hint = r.L ? (/^\[.*\]$/.test(r.L) ? "Transfer" : r.L.split(/[:/]/)[0].trim()) : null;
    txns.push({
      postedOn,
      description: description.slice(0, 300),
      amount: Math.round(Math.abs(amount) * 100) / 100,
      direction: amount < 0 ? "debit" : "credit",
      categoryHint: hint || null,
    });
  }
  const accountKind: AccountKind = /^(ccard|credit)/i.test(type) ? "credit_card" : /^(bank|cash)/i.test(type) ? "bank" : "unknown";
  const dates = txns.map((t) => t.postedOn).sort();
  return {
    ...result,
    accountKind,
    last4: accountName ? (findLast4(accountName) ?? accountName.match(/(\d{4})\s*$/)?.[1] ?? null) : null,
    currency: opts.homeCountry === "IN" ? "INR" : "USD",
    periodStart: dates[0] ?? null,
    periodEnd: dates[dates.length - 1] ?? null,
    txns,
  };
}
