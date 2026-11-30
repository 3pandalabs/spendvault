// Simple net worth (GET /net-worth, Overview card). Pure.
//
//   net worth = manual assets + bank/investment balances − manual liabilities − card balances
//
// Each account has up to two balances:
// - statement: the latest parsed statement's closing balance
//   (documents.closing_balance: card = new balance / total due, bank = closing
//   balance), dated by the statement period end;
// - linked (0009): the bank-linking provider's balance (accounts.balance), in the
//   PROVIDER's sign (Stripe FC: > 0 = money owed to the holder, < 0 = owed by
//   them, so card debt is negative), dated by balance_as_of.
// The NEWER one wins (same day → linked: it is a point-in-time balance at or after
// the statement's period end). Linked card balances flip sign into "owed".
// Only accounts in the user's base currency, with includeInNetWorth on, count.
// A bank overdraft (negative balance) reduces assets; a card in credit (negative
// owed) reduces liabilities. Investment accounts (linked only) are assets.

import { round2 } from "./util.js";

export type BalanceSource = "statement" | "linked";

export type NetWorthAccountInput = {
  accountId: string;
  label: string;
  kind: string; // credit_card | bank | investment | cash | unknown
  currency: string;
  includeInNetWorth: boolean;
  /** Statement side, net-worth sign (card: amount owed). */
  balance: number | null;
  asOf: string | null; // statement period end (or processed date), YYYY-MM-DD
  /** Linked side, provider sign (see header). */
  linkedBalance?: number | null;
  linkedAsOf?: string | null; // ISO timestamp
};

export type NetWorthItemInput = { id: string; kind: "asset" | "liability"; type: string; name: string; amount: number; updatedAt: string };

export type NetWorthAccount = Omit<NetWorthAccountInput, "linkedBalance" | "linkedAsOf"> & {
  side: "asset" | "liability" | null;
  counted: boolean;
  /** Which balance `balance` / `asOf` came from. */
  source: BalanceSource | null;
  /** Linked balance time (ISO) when source = linked. */
  balanceAt: string | null;
};

export type NetWorthData = {
  currency: string;
  netWorth: number;
  assets: number;
  liabilities: number;
  hasData: boolean;
  asOf: string | null; // oldest balance date used (how stale the number can be)
  accounts: NetWorthAccount[];
  items: NetWorthItemInput[];
};

export function sideOf(kind: string): "asset" | "liability" | null {
  return kind === "bank" || kind === "investment" ? "asset" : kind === "credit_card" ? "liability" : null;
}

/** Provider-sign linked balance → net-worth sign for this side (card debt → positive owed). */
export function linkedToNetWorthSign(side: "asset" | "liability", providerBalance: number): number {
  const v = side === "liability" ? -providerBalance : providerBalance;
  return v === 0 ? 0 : v; // no -0
}

/** The merge rule: whichever balance is newer; ties go to linked. */
export function pickBalance(
  side: "asset" | "liability" | null,
  statement: { balance: number | null; asOf: string | null },
  linked: { balance: number | null | undefined; asOf: string | null | undefined },
): { balance: number | null; asOf: string | null; source: BalanceSource | null; balanceAt: string | null } {
  const hasStmt = statement.balance !== null;
  const hasLinked = side !== null && linked.balance !== null && linked.balance !== undefined && Number.isFinite(linked.balance) && Boolean(linked.asOf);
  const linkedDay = hasLinked ? linked.asOf!.slice(0, 10) : null;
  const useLinked = hasLinked && (!hasStmt || !statement.asOf || linkedDay! >= statement.asOf);
  if (useLinked) return { balance: linkedToNetWorthSign(side!, linked.balance!), asOf: linkedDay, source: "linked", balanceAt: linked.asOf! };
  if (hasStmt) return { balance: statement.balance, asOf: statement.asOf, source: "statement", balanceAt: null };
  return { balance: null, asOf: null, source: null, balanceAt: null };
}

export function computeNetWorth(opts: { currency: string; accounts: readonly NetWorthAccountInput[]; items: readonly NetWorthItemInput[] }): NetWorthData {
  let assets = 0;
  let liabilities = 0;
  let asOf: string | null = null;
  const accounts = opts.accounts.map(({ linkedBalance, linkedAsOf, ...a }) => {
    const side = sideOf(a.kind);
    const picked = pickBalance(side, { balance: a.balance, asOf: a.asOf }, { balance: linkedBalance, asOf: linkedAsOf });
    const counted = side !== null && a.includeInNetWorth && picked.balance !== null && a.currency === opts.currency;
    if (counted) {
      if (side === "asset") assets += picked.balance!;
      else liabilities += picked.balance!;
      if (picked.asOf && (asOf === null || picked.asOf < asOf)) asOf = picked.asOf;
    }
    return { ...a, balance: picked.balance, asOf: picked.asOf, side, counted, source: picked.source, balanceAt: picked.balanceAt };
  });
  for (const i of opts.items) {
    if (i.kind === "asset") assets += i.amount;
    else liabilities += i.amount;
  }
  return {
    currency: opts.currency,
    netWorth: round2(assets - liabilities),
    assets: round2(assets),
    liabilities: round2(liabilities),
    hasData: opts.items.length > 0 || accounts.some((a) => a.counted),
    asOf,
    accounts,
    items: [...opts.items],
  };
}
