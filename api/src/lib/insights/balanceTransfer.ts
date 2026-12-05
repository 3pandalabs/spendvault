// Card batch 2 (0026): balance-transfer calculator (POST /cards/balance-transfer). Pure.
// No offers, no links, no card names: the user types in the terms they were offered.
//
// Model: monthly compounding at APR / 12 on the balance at the start of the month,
// then the payment. Staying = the current APR all along. Transferring = the fee is
// added to the balance on day one, the promo APR for `promoMonths`, then
// `postPromoApr` (default: the current APR) until paid off. An estimate: real cards
// use daily balances, and the transfer offer's terms decide.

import { round2 } from "./util.js";

export const BT_MAX_MONTHS = 600;

export type BalanceTransferInput = {
  balance: number;
  currentApr: number;
  transferFeePct: number;
  promoApr: number;
  promoMonths: number;
  monthlyPayment: number;
  postPromoApr?: number;
};

export type PayoffRun = { months: number | null; totalInterest: number | null };

export type BalanceTransferResult = {
  stay: PayoffRun;
  transfer: PayoffRun & { fee: number; balanceAtPromoEnd: number };
  interestSaved: number | null;
  netSaved: number | null;
  note: string;
};

/** Months to pay off and total interest; null/null when it isn't paid off within BT_MAX_MONTHS. */
export function payoff(balance: number, payment: number, aprForMonth: (m: number) => number): PayoffRun & { balanceAfter: (m: number) => number } {
  let bal = balance;
  let interest = 0;
  const trail: number[] = [bal];
  for (let m = 1; m <= BT_MAX_MONTHS; m++) {
    const i = (bal * aprForMonth(m)) / 1200;
    interest += i;
    bal = bal + i - payment;
    if (bal <= 0.005) {
      trail.push(0);
      return { months: m, totalInterest: round2(interest), balanceAfter: (k) => round2(trail[Math.min(k, trail.length - 1)]) };
    }
    trail.push(bal);
  }
  return { months: null, totalInterest: null, balanceAfter: (k) => round2(trail[Math.min(k, trail.length - 1)]) };
}

export function balanceTransfer(inp: BalanceTransferInput): BalanceTransferResult {
  const post = inp.postPromoApr ?? inp.currentApr;
  const fee = round2((inp.balance * inp.transferFeePct) / 100);
  const stay = payoff(inp.balance, inp.monthlyPayment, () => inp.currentApr);
  const transfer = payoff(inp.balance + fee, inp.monthlyPayment, (m) => (m <= inp.promoMonths ? inp.promoApr : post));
  const interestSaved = stay.totalInterest !== null && transfer.totalInterest !== null ? round2(stay.totalInterest - transfer.totalInterest) : null;
  return {
    stay: { months: stay.months, totalInterest: stay.totalInterest },
    transfer: { months: transfer.months, totalInterest: transfer.totalInterest, fee, balanceAtPromoEnd: transfer.balanceAfter(inp.promoMonths) },
    interestSaved,
    netSaved: interestSaved === null ? null : round2(interestSaved - fee),
    note: "An estimate with monthly compounding. Your card's actual interest, fees and promo terms decide; check the offer's terms. Not financial advice.",
  };
}
