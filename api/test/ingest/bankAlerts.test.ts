import { describe, expect, it } from "vitest";
import { looksLikeAlert, parseAlertText } from "../../src/lib/ingest/alert.js";
import { looksLikeStatementReady } from "../../src/lib/ingest/classify.js";
import { institutionFromSender } from "../../src/lib/institutions.js";

// Fabricated alert bodies in each bank's usual wording (subject + body, as
// alertTextOf stores them). Amounts, merchants and card digits are made up.
type Want = { amount: number; direction: "debit" | "credit"; postedOn: string; last4: string | null; merchant: RegExp };
type Case = { bank: string; from: string; text: string; want: Want };

const US: Case[] = [
  {
    bank: "Chase",
    from: "no.reply.alerts@chase.com",
    text: "Your $23.45 transaction with STARBUCKS STORE 0123\n\nAccount Chase Sapphire Preferred (...4321)\nDate Nov 20, 2026 at 3:45 PM ET\nMerchant STARBUCKS STORE 0123\nAmount $23.45\n\n[email-date: 2026-11-20]",
    want: { amount: 23.45, direction: "debit", postedOn: "2026-11-20", last4: "4321", merchant: /STARBUCKS/ },
  },
  {
    bank: "American Express",
    from: "americanexpress@welcome.americanexpress.com",
    text: "Large Purchase Approved\n\nWe approved a charge of $120.00 at AMAZON.COM on your Card ending in 51004 on November 20, 2026.\n\n[email-date: 2026-11-20]",
    want: { amount: 120, direction: "debit", postedOn: "2026-11-20", last4: "1004", merchant: /^AMAZON/ },
  },
  {
    bank: "Capital One",
    from: "capitalone@notification.capitalone.com",
    text: "A new transaction was charged to your account\n\nAs requested, we are notifying you that on November 20, 2026, at SHELL OIL 12345, a pending authorization or purchase in the amount of $45.67 was placed or charged on your Capital One Venture account ending in 1234.\n\n[email-date: 2026-11-20]",
    want: { amount: 45.67, direction: "debit", postedOn: "2026-11-20", last4: "1234", merchant: /SHELL OIL/ },
  },
  {
    bank: "Citi",
    from: "alerts@info.citibank.com",
    text: "A $50.00 transaction was made on your Citi card\n\nA $50.00 transaction was made at TARGET 00012 on card ending in 1234.\nDate: 11/20/2026\n\n[email-date: 2026-11-20]",
    want: { amount: 50, direction: "debit", postedOn: "2026-11-20", last4: "1234", merchant: /TARGET/ },
  },
  {
    bank: "Discover",
    from: "discover@service.discover.com",
    text: "Transaction Alert\n\nA transaction of $12.34 at WALGREENS #1234 was made on November 20, 2026 with your Discover card ending 9876.\n\n[email-date: 2026-11-20]",
    want: { amount: 12.34, direction: "debit", postedOn: "2026-11-20", last4: "9876", merchant: /WALGREENS/ },
  },
  {
    bank: "Bank of America",
    from: "onlinebanking@ealerts.bankofamerica.com",
    text: "Credit card transaction exceeds alert limit you set\n\nAmount: $25.00\nCard ending in: 1234\nWhere: AMAZON MKTPLACE PMTS\nDate: November 20, 2026\n\n[email-date: 2026-11-20]",
    want: { amount: 25, direction: "debit", postedOn: "2026-11-20", last4: "1234", merchant: /AMAZON MKTPLACE/ },
  },
  {
    bank: "Wells Fargo",
    from: "alerts@notify.wellsfargo.com",
    text: "Purchase made with your card\n\nCard ending in 1234\nMerchant detail: COSTCO WHSE #0123\nAmount: $89.99\nDate: 11/20/2026\n\n[email-date: 2026-11-20]",
    want: { amount: 89.99, direction: "debit", postedOn: "2026-11-20", last4: "1234", merchant: /COSTCO WHSE/ },
  },
];

const IN: Case[] = [
  {
    bank: "HDFC",
    from: "alerts@hdfcbank.net",
    text: "Alert : Update on your HDFC Bank Credit Card\n\nDear Card Member, Rs.450.00 is debited from your HDFC Bank Credit Card ending 1234 towards SWIGGY on 20 Nov, 2026 at 13:45:12.\n\n[email-date: 2026-11-20]",
    want: { amount: 450, direction: "debit", postedOn: "2026-11-20", last4: "1234", merchant: /^SWIGGY$/ },
  },
  {
    bank: "ICICI",
    from: "credit_cards@icicibank.com",
    text: "Transaction alert for your ICICI Bank Credit Card\n\nINR 1,250.00 spent using ICICI Bank Card XX1234 on 20-Nov-26 on AMAZON. Avl Limit: INR 50,000.00.\n\n[email-date: 2026-11-20]",
    want: { amount: 1250, direction: "debit", postedOn: "2026-11-20", last4: "1234", merchant: /^AMAZON$/ },
  },
  {
    bank: "SBI Card",
    from: "onlinesbicard@sbicard.com",
    text: "Transaction Alert from SBI Card\n\nRs.799.00 spent on your SBI Credit Card ending 1234 at NETFLIX on 20/11/26. Trxn. not done by you? Report at sbicard.com\n\n[email-date: 2026-11-20]",
    want: { amount: 799, direction: "debit", postedOn: "2026-11-20", last4: "1234", merchant: /^NETFLIX$/ },
  },
  {
    bank: "Axis",
    from: "alerts@axisbank.com",
    text: "Transaction alert on Axis Bank Credit Card\n\nTransaction Amount: INR 560\nMerchant Name: ZOMATO\nAxis Bank Credit Card No. XX1234\nDate & Time: 20-11-2026, 14:22:11 IST\n\n[email-date: 2026-11-20]",
    want: { amount: 560, direction: "debit", postedOn: "2026-11-20", last4: "1234", merchant: /^ZOMATO$/ },
  },
  {
    bank: "Kotak",
    from: "creditcardalerts@kotak.com",
    text: "Kotak Credit Card Transaction Alert\n\nRs.300.00 spent on Kotak Credit Card x1234 on 20/11/2026 at UBER INDIA. Avl limit Rs.1,00,000.00\n\n[email-date: 2026-11-20]",
    want: { amount: 300, direction: "debit", postedOn: "2026-11-20", last4: "1234", merchant: /^UBER INDIA$/ },
  },
  {
    bank: "SBI (UPI)",
    from: "donotreply.sbiatm@alerts.sbi.co.in",
    text: "Transaction alert\n\nDear Customer, your A/c X4567 debited by Rs.150.00 on 20Nov26 transfer to CHAI POINT Ref No 628812345678.\n\n[email-date: 2026-11-20]",
    want: { amount: 150, direction: "debit", postedOn: "2026-11-20", last4: "4567", merchant: /CHAI POINT/ },
  },
];

describe("per-purchase bank alerts", () => {
  for (const c of [...US, ...IN]) {
    it(c.bank, () => {
      expect(institutionFromSender(c.from)).toBeTruthy();
      expect(looksLikeAlert(c.text)).toBe(true);
      const isUs = US.includes(c);
      const r = parseAlertText(c.text, { order: isUs ? "MDY" : undefined, fallbackDate: "2026-01-01" });
      expect(r.txns).toHaveLength(1);
      const t = r.txns[0];
      expect([t.amount, t.direction, t.postedOn]).toEqual([c.want.amount, c.want.direction, c.want.postedOn]);
      expect(r.last4).toBe(c.want.last4);
      expect(t.description).toMatch(c.want.merchant);
      expect(r.currency).toBe(isUs ? "USD" : "INR");
      expect(looksLikeStatementReady(c.text.split("\n")[0], c.text)).toBe(false);
    });
  }
});

describe("statement-ready notices", () => {
  const ready: Array<[string, string]> = [
    ["Your statement is ready", "Your Chase Freedom statement for the period ending 11/20/2026 is now available. Sign in to view it."],
    ["Your Capital One statement is available", "Your monthly statement is now available online."],
    ["Statement Notification", "Your Discover card statement has been posted to your account."],
    ["Your e-statement is ready to view", "Log in to Citi Online to view your latest statement."],
    ["Your American Express statement", "Your latest statement is now available. View your statement."],
  ];
  for (const [subject, body] of ready) it(subject, () => expect(looksLikeStatementReady(subject, body)).toBe(true));

  it("is not triggered by alerts, payments or promos", () => {
    expect(looksLikeStatementReady("Payment received", "We received your payment of $300.00. Thank you.")).toBe(false);
    expect(looksLikeStatementReady("Earn 5% back", "Shop now and earn cash back on every purchase.")).toBe(false);
    expect(looksLikeStatementReady("Your $5.00 transaction with SHOP", "Merchant SHOP Amount $5.00")).toBe(false);
  });
});
