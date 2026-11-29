import { describe, expect, it } from "vitest";
import { pickAlertMatch } from "../../src/lib/ingest/alertMatch.js";
import { bankFingerprint, BANK_KIND, inheritEdits, pickBankSupersedes } from "../../src/lib/bank/dedupe.js";
import { BANK_COVERED_KINDS, COVERING_KINDS, SUPERSEDABLE_KINDS } from "../../src/lib/manualTxn.js";

const bank = { postedOn: "2026-11-20", description: "STARBUCKS STORE 01234", merchant: "Starbucks", last4: "4242" };

describe("bank dedupe: the bank row wins", () => {
  it("supersedes the matching statement row (±2 days, same card, similar merchant)", () => {
    const hits = pickBankSupersedes(bank, [{ id: "stmt1", kind: "statement", postedOn: "2026-11-21", description: "STARBUCKS #01234 SEATTLE WA", merchant: "Starbucks", last4: "4242" }]);
    expect(hits).toEqual(["stmt1"]);
  });

  it("does not match a different merchant, another card, or 3+ days away", () => {
    expect(pickBankSupersedes(bank, [{ id: "a", kind: "statement", postedOn: "2026-11-20", description: "PEET'S COFFEE", merchant: "Peets Coffee", last4: "4242" }])).toEqual([]);
    expect(pickBankSupersedes(bank, [{ id: "b", kind: "statement", postedOn: "2026-11-20", description: "STARBUCKS", merchant: "Starbucks", last4: "9999" }])).toEqual([]);
    expect(pickBankSupersedes(bank, [{ id: "c", kind: "statement", postedOn: "2026-11-23", description: "STARBUCKS", merchant: "Starbucks", last4: "4242" }])).toEqual([]);
  });

  it("3-way overlap: one swipe seen as alert + statement + bank → bank supersedes one of each", () => {
    const hits = pickBankSupersedes(bank, [
      { id: "alert1", kind: "alert", postedOn: "2026-11-20", description: "Card transaction at STARBUCKS", merchant: "Starbucks", last4: "4242" },
      { id: "stmt1", kind: "statement", postedOn: "2026-11-21", description: "STARBUCKS STORE 01234", merchant: "Starbucks", last4: "4242" },
      { id: "stmt2", kind: "statement", postedOn: "2026-11-22", description: "STARBUCKS STORE 01234", merchant: "Starbucks", last4: "4242" },
    ]);
    expect(hits).toEqual(["stmt1", "alert1"]);
  });

  it("never touches manual rows", () => {
    expect(BANK_COVERED_KINDS).not.toContain("manual");
    expect(SUPERSEDABLE_KINDS).not.toContain("manual");
    expect(COVERING_KINDS).not.toContain("manual");
    expect(pickBankSupersedes(bank, [{ id: "cash1", kind: "manual", postedOn: "2026-11-20", description: "Starbucks", merchant: "Starbucks", last4: null }])).toEqual([]);
  });

  it("an alert arriving after the bank row can be covered by it (COVERING_KINDS has bank)", () => {
    expect(COVERING_KINDS).toContain(BANK_KIND);
    expect(pickAlertMatch({ postedOn: "2026-11-20", description: "Card transaction at STARBUCKS", merchant: "Starbucks", last4: "4242" }, [{ id: "bank1", ...bank }])).toBe("bank1");
  });

  it("fingerprints are stable per provider id", () => {
    expect(bankFingerprint("teller", "txn_1")).toBe("bank:teller:txn_1");
    expect(bankFingerprint("teller", "txn_1")).toBe(bankFingerprint("teller", "txn_1"));
  });

  it("the bank row inherits a locked category, tags, note and business markers", () => {
    const base = { category: "dining", categoryLocked: false, tags: [], note: null, bizUse: null, bizPct: null, scheduleCLine: null };
    const merged = inheritEdits(base, [
      { category: "business_meals", categoryLocked: true, tags: ["tax:deductible"], note: "client lunch", bizUse: "split", bizPct: 60, scheduleCLine: "meals" },
      { category: "dining", categoryLocked: false, tags: ["tax:deductible", "trip"], note: null, bizUse: null, bizPct: null, scheduleCLine: null },
    ]);
    expect(merged).toEqual({ category: "business_meals", categoryLocked: true, tags: ["tax:deductible", "trip"], note: "client lunch", bizUse: "split", bizPct: 60, scheduleCLine: "meals" });
    expect(inheritEdits(base, [{ ...base, category: "travel" }]).category).toBe("dining"); // unlocked guesses don't override
  });
});
