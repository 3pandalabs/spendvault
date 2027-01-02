// LOCAL ONLY: fabricated demo data (USD) for store screenshots. Not real people or accounts.
import { eq } from "drizzle-orm";
import { db } from "../src/db/index.js";
import {
  accounts,
  cardRewardProfiles,
  documents,
  goalContributions,
  receiptItems,
  receipts,
  savingRules,
  savingsGoals,
  transactions,
  users,
} from "../src/db/schema.js";

const addDays = (d: string, n: number) => {
  const t = new Date(`${d}T12:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};

export async function seed(userId: string, today: string) {
  await db
    .update(users)
    .set({ timezone: "America/New_York", monthlyBudget: "5200", baseCurrency: "USD" })
    .where(eq(users.id, userId));

  const [chase, amex, checking] = await db
    .insert(accounts)
    .values([
      { userId, institution: "chase", kind: "credit_card", last4: "4821", label: "Freedom Unlimited", currency: "USD" },
      { userId, institution: "amex_us", kind: "credit_card", last4: "1007", label: "Blue Cash Everyday", currency: "USD" },
      { userId, institution: "bofa", kind: "bank", last4: "3390", label: "Checking", currency: "USD", subtype: "checking" },
    ])
    .returning();

  // Statements: 3 per card so the closing date can be predicted.
  let sha = 0;
  const stmt = (accountId: string, institution: string, start: string, end: string, bal: number, limit: number, due: string, min: number) => ({
    userId,
    source: "email" as const,
    kind: "statement",
    status: "parsed" as const,
    filename: `statement-${end}.pdf`,
    mimeType: "application/pdf",
    sha256: `seed-${++sha}`,
    sizeBytes: 120000,
    institution,
    accountId,
    periodStart: start,
    periodEnd: end,
    statementTotal: String(bal),
    closingBalance: String(bal),
    dueDate: due,
    minimumDue: String(min),
    creditLimit: String(limit),
    parser: "rules:statement",
    txnCount: 20,
    reconciled: true,
    processedAt: new Date(`${end}T15:00:00Z`),
  });
  await db.insert(documents).values([
    stmt(chase.id, "chase", "2026-09-15", "2026-10-14", 1684.22, 12000, "2026-11-08", 40),
    stmt(chase.id, "chase", "2026-10-15", "2026-11-14", 1912.57, 12000, "2026-12-08", 40),
    stmt(chase.id, "chase", "2026-11-15", "2026-12-14", 2087.35, 12000, "2027-01-08", 41),
    stmt(amex.id, "amex_us", "2026-09-23", "2026-10-22", 1718.4, 5000, "2026-11-16", 35),
    stmt(amex.id, "amex_us", "2026-10-23", "2026-11-22", 1965.12, 5000, "2026-12-16", 39),
    stmt(amex.id, "amex_us", "2026-11-23", "2026-12-22", 2243.86, 5000, "2027-01-16", 45),
  ]);
  await db.insert(documents).values({ ...stmt(checking.id, "bofa", "2026-11-17", "2026-12-16", 8420.35, 0, "2026-12-16", 0), dueDate: null, minimumDue: null, creditLimit: null });

  type Row = { a: string; d: string; m: string; raw?: string; c: string; amt: number; dir?: "debit" | "credit"; tags?: string[] };
  const rows: Row[] = [];
  const months = ["2026-09", "2026-10", "2026-11", "2026-12"];
  const C = chase.id, A = amex.id, K = checking.id;
  for (const [mi, mo] of months.entries()) {
    const d = (day: number) => `${mo}-${String(day).padStart(2, "0")}`;
    // Income + bills on checking
    rows.push({ a: K, d: d(1), m: "Harborview Apartments", raw: "HARBORVIEW APTS RENT", c: "rent", amt: 2100 });
    rows.push({ a: K, d: d(2), m: "Northwind Labs Payroll", raw: "NORTHWIND LABS PAYROLL DIR DEP", c: "income", amt: 3150, dir: "credit" });
    rows.push({ a: K, d: d(16), m: "Northwind Labs Payroll", raw: "NORTHWIND LABS PAYROLL DIR DEP", c: "income", amt: 3150, dir: "credit" });
    rows.push({ a: K, d: d(12), m: "Con Edison", raw: "CON ED BILL PAY", c: "utilities", amt: [81.2, 88.4, 96.15, 112.7][mi] });
    rows.push({ a: K, d: d(18), m: "Verizon", raw: "VERIZON WIRELESS", c: "telecom", amt: 85 });
    rows.push({ a: K, d: d(10), m: "Chase card payment", raw: "CHASE CREDIT CRD AUTOPAY", c: "card_payment", amt: [1490, 1520, 1684.22, 1912.57][mi] });
    rows.push({ a: K, d: d(14), m: "Amex card payment", raw: "AMEX EPAYMENT ACH PMT", c: "card_payment", amt: [1402.5, 1490, 1718.4, 1965.12][mi] });
    rows.push({ a: C, d: d(10), m: "Payment - thank you", raw: "AUTOMATIC PAYMENT - THANK YOU", c: "card_payment", amt: [1490, 1520, 1684.22, 1912.57][mi], dir: "credit" });
    rows.push({ a: A, d: d(14), m: "Payment - thank you", raw: "ONLINE PAYMENT - THANK YOU", c: "card_payment", amt: [1402.5, 1490, 1718.4, 1965.12][mi], dir: "credit" });
    // Subscriptions
    rows.push({ a: C, d: d(5), m: "Netflix", raw: "NETFLIX.COM", c: "subscriptions", amt: mi < 3 ? 15.49 : 17.99 });
    rows.push({ a: C, d: d(8), m: "Spotify", raw: "SPOTIFY USA", c: "subscriptions", amt: 11.99 });
    rows.push({ a: C, d: d(3), m: "Planet Fitness", raw: "PLANET FITNESS CLUB FEES", c: "health", amt: 24.99 });
    rows.push({ a: A, d: d(11), m: "Hulu", raw: "HULU 877-8244858", c: "subscriptions", amt: 9.99 });
    rows.push({ a: A, d: d(20), m: "Adobe", raw: "ADOBE CREATIVE CLOUD", c: "subscriptions", amt: 22.99 });
    rows.push({ a: C, d: d(22), m: "Apple.com/bill", raw: "APPLE.COM/BILL", c: "subscriptions", amt: 2.99 });
    // Everyday spending
    const groc = [[4, "Trader Joe's", 63.18], [11, "Whole Foods Market", 88.42], [18, "Trader Joe's", 54.9], [25, "Whole Foods Market", 71.36]] as const;
    for (const [day, m, amt] of groc) if (d(day) <= today) rows.push({ a: C, d: d(day), m, c: "groceries", amt: amt + mi * 3.17 });
    const more: Row[] = [
      { a: C, d: d(6), m: "Shell", raw: "SHELL OIL 57442", c: "fuel", amt: 46.8 + mi * 2.1 },
      { a: C, d: d(21), m: "Shell", raw: "SHELL OIL 57442", c: "fuel", amt: 41.25 + mi },
      { a: A, d: d(7), m: "Sweetgreen", c: "dining", amt: 16.45 },
      { a: A, d: d(15), m: "Joe's Pizza", c: "dining", amt: 27.8 + mi },
      { a: A, d: d(23), m: "Blue Bottle Coffee", c: "dining", amt: 9.75 },
      { a: A, d: d(9), m: "DoorDash", c: "food_delivery", amt: 32.4 },
      { a: A, d: d(17), m: "DoorDash", c: "food_delivery", amt: 28.15 + mi },
      { a: A, d: d(26), m: "Uber Eats", c: "food_delivery", amt: 24.6 },
      { a: C, d: d(mi === 3 ? 19 : 13), m: "Amazon", raw: "AMAZON MKTPL*ZX81K", c: "shopping", amt: [42.5, 54.99, 38.2, 129.99][mi], tags: mi === 3 ? ["gift"] : [] },
      { a: A, d: d(19), m: "Uber", raw: "UBER *TRIP", c: "transport", amt: 18.6 + mi },
      { a: C, d: d([9, 24, 2, 24][mi]), m: "AMC Theatres", c: "entertainment", amt: [18.75, 31.5, 44.2, 31.5][mi] },
      { a: A, d: d(27), m: "CVS Pharmacy", c: "health", amt: 14.29 },
    ];
    for (const r of more) if (r.d <= today) rows.push(r);
  }
  // December extras
  rows.push({ a: A, d: "2026-12-20", m: "Target", raw: "TARGET T-1432", c: "groceries", amt: 64.87 });
  rows.push({ a: C, d: "2026-12-28", m: "Trader Joe's", c: "groceries", amt: 47.12 });

  const inserted = await db
    .insert(transactions)
    .values(
      rows
        .filter((r) => r.d <= today)
        .map((r, i) => ({
          userId,
          accountId: r.a,
          postedOn: r.d,
          descriptionRaw: r.raw ?? r.m.toUpperCase(),
          merchant: r.m,
          category: r.c,
          amount: r.amt.toFixed(2),
          direction: r.dir ?? "debit",
          currency: "USD",
          sourceKind: "statement",
          fingerprint: `seed:${i}`,
          tags: r.tags ?? [],
        })),
    )
    .returning();

  // Grocery receipt matched to the Target charge.
  const target = inserted.find((t) => t.merchant === "Target")!;
  const [rdoc] = await db
    .insert(documents)
    .values({ userId, source: "upload", kind: "receipt", status: "parsed", filename: "target-receipt.jpg", mimeType: "image/jpeg", sha256: "seed-receipt-1", sizeBytes: 88000, parser: "llm:receipt", processedAt: new Date("2026-12-20T20:00:00Z") })
    .returning();
  const [rc] = await db
    .insert(receipts)
    .values({
      userId,
      documentId: rdoc.id,
      status: "extracted" as never,
      merchant: "Target",
      purchasedOn: "2026-12-20",
      total: "64.87",
      tax: "1.43",
      currency: "USD",
      itemsReconciled: true,
      parser: "llm:receipt",
      transactionId: target.id,
      matchStatus: "confirmed",
      matchedAt: new Date("2026-12-21T10:00:00Z"),
    })
    .returning();
  const items: Array<[string, number, number, string]> = [
    ["Organic Bananas", 1, 1.89, "groceries"],
    ["Greek Yogurt 32 oz", 2, 5.49, "groceries"],
    ["Sourdough Bread", 1, 4.29, "groceries"],
    ["Baby Spinach 5 oz", 1, 3.99, "groceries"],
    ["Chicken Breast 2 lb", 1, 11.98, "groceries"],
    ["Almond Milk Half Gallon", 2, 3.59, "groceries"],
    ["Paper Towels 6 Roll", 1, 12.99, "shopping"],
    ["Dish Soap", 1, 3.99, "shopping"],
  ];
  // totals: 1.89+10.98+4.29+3.99+11.98+7.18+12.99+3.99 = 57.29; +1.43 tax = 58.72 → adjust dish soap to hit 64.87
  const sum = items.reduce((s, [, q, p]) => s + q * p, 0);
  const gap = Math.round((64.87 - 1.43 - sum) * 100) / 100;
  items[6][2] = Math.round((items[6][2] + gap) * 100) / 100;
  await db.insert(receiptItems).values(
    items.map(([name, q, p, cat], i) => ({
      receiptId: rc.id,
      userId,
      position: i,
      name,
      quantity: String(q),
      unitPrice: p.toFixed(2),
      lineTotal: (q * p).toFixed(2),
      category: cat,
    })),
  );

  // Card rewards (own cards, catalog).
  await db.insert(cardRewardProfiles).values([
    { userId, accountId: chase.id, catalogKey: "chase_freedom_unlimited", rewardUnit: "points", baseRate: "1.5", categoryRates: { dining: 3, health: 3 }, pointValueCents: "1" },
    { userId, accountId: amex.id, catalogKey: "amex_blue_cash_everyday", rewardUnit: "cashback", baseRate: "1", categoryRates: { groceries: 3, fuel: 3 }, pointValueCents: "1" },
  ]);

  // Goals + saving rules.
  const [trip, fund] = await db
    .insert(savingsGoals)
    .values([
      { userId, name: "✈️ Japan trip", targetAmount: "3000", targetDate: "2027-09-01", currency: "USD", emoji: "✈️", createdAt: new Date("2026-10-01T12:00:00Z") },
      { userId, name: "🛟 Emergency fund", targetAmount: "6000", targetDate: "2027-12-31", currency: "USD", emoji: "🛟", createdAt: new Date("2026-10-01T12:00:00Z") },
    ])
    .returning();
  await db.insert(goalContributions).values([
    { goalId: trip.id, userId, amount: "400", contributedOn: "2026-10-03" },
    { goalId: trip.id, userId, amount: "350", contributedOn: "2026-11-03" },
    { goalId: trip.id, userId, amount: "300", contributedOn: "2026-12-03" },
    { goalId: fund.id, userId, amount: "1500", contributedOn: "2026-10-02" },
    { goalId: fund.id, userId, amount: "500", contributedOn: "2026-11-16" },
    { goalId: fund.id, userId, amount: "500", contributedOn: "2026-12-16" },
  ]);
  await db.insert(savingRules).values([
    { userId, goalId: trip.id, kind: "per_purchase", category: "food_delivery", amount: "3", startsOn: "2026-12-01" },
    { userId, goalId: fund.id, kind: "round_up", amount: "0", roundTo: 1, startsOn: "2026-12-15" },
  ]);
}
