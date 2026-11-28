import { describe, expect, it } from "vitest";
import { merchantSimilarity, pickAlertMatch } from "../../src/lib/ingest/alertMatch.js";
import { gmailFilterQuery, GMAIL_FILTER_MAX } from "../../src/lib/institutions.js";
import { gmailFilterXml } from "../../src/lib/mailFilters.js";

describe("alert ↔ statement matching", () => {
  it("scores merchant spellings across alert and statement", () => {
    expect(merchantSimilarity("AMAZON.COM", "AMZN Mktp US*2K3AB")).toBeGreaterThanOrEqual(0.3);
    expect(merchantSimilarity("BLUE BOTTLE COFFEE", "SQ *BLUE BOTTLE")).toBe(1);
    expect(merchantSimilarity("STARBUCKS STORE 0123", "STARBUCKS #0123 NEW YORK")).toBeGreaterThan(0.3);
    expect(merchantSimilarity("UPI/628812345678/SWIGGY", "UPI-SWIGGY-628812345678@ybl")).toBe(1);
    expect(merchantSimilarity("SHELL OIL", "TRADER JOES")).toBe(0);
    expect(merchantSimilarity("Card/account transaction", "TRADER JOES")).toBeNull();
  });

  const stmt = { postedOn: "2026-11-21", description: "AMZN Mktp US*2K3AB", merchant: "Amazon", last4: "4321" };
  it("matches same amount within ±2 days on the same card with a similar merchant", () => {
    expect(pickAlertMatch(stmt, [{ id: "a", postedOn: "2026-11-20", description: "AMAZON.COM", merchant: "Amazon", last4: "4321" }])).toBe("a");
  });

  it("does not match outside ±2 days, on another card, or a different merchant", () => {
    expect(pickAlertMatch(stmt, [{ id: "a", postedOn: "2026-11-17", description: "AMAZON.COM", last4: "4321" }])).toBeNull();
    expect(pickAlertMatch(stmt, [{ id: "a", postedOn: "2026-11-20", description: "AMAZON.COM", last4: "9999" }])).toBeNull();
    expect(pickAlertMatch(stmt, [{ id: "a", postedOn: "2026-11-20", description: "SHELL OIL 12345", merchant: "Shell", last4: "4321" }])).toBeNull();
  });

  it("matches an alert with no merchant on amount + date + card", () => {
    expect(pickAlertMatch(stmt, [{ id: "a", postedOn: "2026-11-21", description: "Card/account transaction", merchant: "Card/account transaction", last4: "4321" }])).toBe("a");
  });

  it("prefers the most similar, then the closest date", () => {
    const pick = pickAlertMatch(stmt, [
      { id: "far", postedOn: "2026-11-19", description: "AMAZON.COM", last4: "4321" },
      { id: "near", postedOn: "2026-11-21", description: "AMAZON.COM", last4: "4321" },
      { id: "none", postedOn: "2026-11-21", description: "Card/account transaction", last4: "4321" },
    ]);
    expect(pick).toBe("near");
  });
});

describe("Gmail filter file", () => {
  const xml = gmailFilterXml("vault+abc123@in.spendvault.3pandalabs.com", new Date("2026-11-28T00:00:00Z"));
  it("is Gmail's import format with the user's address and every sender", () => {
    expect(xml).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>/);
    expect(xml).toContain('xmlns:apps="http://schemas.google.com/apps/2006"');
    expect(xml).toContain('<apps:property name="forwardTo" value="vault+abc123@in.spendvault.3pandalabs.com"/>');
    for (const d of ["chase.com", "americanexpress.com", "capitalone.com", "citi.com", "discover.com", "bankofamerica.com", "wellsfargo.com", "hdfcbank.net", "icicibank.com", "sbicard.com", "axisbank.com", "kotak.com"]) {
      expect(xml).toContain(d);
    }
    // Quotes in the search words are escaped, so the XML stays well formed.
    expect(xml).toContain("&quot;e-statement&quot;");
    expect(xml).not.toMatch(/value="[^"]*"[^/ ]/);
  });

  it("keeps the search under Gmail's limit and catches alert + statement-ready words", () => {
    const q = gmailFilterQuery();
    expect(q.length).toBeLessThan(GMAIL_FILTER_MAX);
    for (const w of ["statement", "transaction", "approved", "alert", "debited"]) expect(q).toContain(w);
  });
});
