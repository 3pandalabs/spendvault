// Card batch 2 (0026) shapes from api/ROUTES.md "Cards → Card batch 2".

export type CardOverview = {
  accountId: string;
  label: string;
  currency: string;
  dueDate: string | null;
  daysUntilDue: number | null;
  closing: {
    lastClosingDate: string | null;
    nextClosingDate: string | null;
    daysUntilClosing: number | null;
    cycleDays: number | null;
    estimated: boolean;
    payByDate: string | null;
    currentBalance: number | null;
    currentBalanceSource: "linked" | "estimate" | null;
  };
  utilization: {
    balance: number | null;
    limit: number | null;
    ratio: number | null;
    source: "linked" | "statement" | null;
    asOf: string | null;
    overThreshold: boolean;
    statementsOver: number;
    limitIncreaseHint: boolean;
  };
  interest: {
    apr: number | null;
    aprSource: "user" | "statement" | null;
    statementApr: number | null;
    statementBalance: number | null;
    carriedBalance: number | null;
    estMonthlyInterest: number | null;
    fullPayAvoidsMonthly: number | null;
  };
};

export type CardsOverview = {
  currency: string;
  threshold: number | null;
  overall: { currency: string; balance: number; limit: number; ratio: number | null; overThreshold: boolean; cards: number };
  items: CardOverview[];
};

export type CardFees = {
  currency: string;
  from: string;
  to: string;
  items: Array<{ accountId: string; label: string; total: number; byType: Array<{ type: string; label: string; amount: number; count: number }>; notes: string[] }>;
};

export type BalanceTransferInput = {
  balance: number;
  currentApr: number;
  transferFeePct: number;
  promoApr: number;
  promoMonths: number;
  monthlyPayment: number;
  postPromoApr?: number;
};

export type BalanceTransferResult = {
  stay: { months: number | null; totalInterest: number | null };
  transfer: { months: number | null; totalInterest: number | null; fee: number; balanceAtPromoEnd: number };
  interestSaved: number | null;
  netSaved: number | null;
  note: string;
};

export type CardBonus = {
  id: string;
  accountId: string;
  label: string;
  currency: string;
  description: string;
  spendTarget: number;
  startDate: string;
  deadline: string;
  spent: number;
  remaining: number;
  percent: number;
  daysLeft: number;
  status: "reached" | "on_track" | "behind" | "missed";
  perDayNeeded: number | null;
};

export type CardBonusInput = { description: string; spendTarget: number; startDate: string; deadline: string };
