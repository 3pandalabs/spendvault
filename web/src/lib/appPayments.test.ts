import { describe, expect, it } from "vitest";
import { detectAndroidApp, isPaymentRequest } from "./appPayments";

describe("detectAndroidApp", () => {
  it("detects the TWA start URL", () => {
    expect(detectAndroidApp({ search: "?source=twa" })).toBe(true);
  });
  it("detects the TWA launch referrer for our package only", () => {
    expect(detectAndroidApp({ referrer: "android-app://com.threepandalabs.spendvault/" })).toBe(true);
    expect(detectAndroidApp({ referrer: "android-app://com.threepandalabs.advault/" })).toBe(false);
  });
  it("remembers the session decision", () => {
    expect(detectAndroidApp({ remembered: "1", search: "" })).toBe(true);
  });
  it("uses standalone + Android as a fallback only", () => {
    expect(detectAndroidApp({ standalone: true, userAgent: "Mozilla/5.0 (Linux; Android 14)" })).toBe(true);
    expect(detectAndroidApp({ standalone: true, userAgent: "Mozilla/5.0 (iPhone)" })).toBe(false);
    expect(detectAndroidApp({ standalone: false, userAgent: "Mozilla/5.0 (Linux; Android 14)" })).toBe(false);
  });
  it("is false for a plain browser visit", () => {
    expect(detectAndroidApp({ referrer: "https://www.google.com/", search: "?utm_source=x" })).toBe(false);
  });
});

describe("isPaymentRequest", () => {
  it("covers Plus checkout and the Customer Portal", () => {
    expect(isPaymentRequest("POST", "/billing/checkout")).toBe(true);
    expect(isPaymentRequest("post", "/billing/portal?x=1")).toBe(true);
  });
  it("leaves plan info and bank linking (data only) alone", () => {
    expect(isPaymentRequest("GET", "/billing/plans")).toBe(false);
    expect(isPaymentRequest("POST", "/bank/connect")).toBe(false);
  });
});
