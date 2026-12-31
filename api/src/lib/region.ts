// Market rules per user. Pure module (no env/db).
//
// India users = baseCurrency "INR" (sign-up sets it for browsers on India time).
// Two rules live here so routes and /me agree:
//   1. No Stripe for India: India users are never sent to Stripe Checkout or the
//      Customer Portal and never see Stripe prices. Paid plans for India will go
//      through Google Play billing later (org rule: no direct INR collection).
//   2. US-only features stay hidden for India users: bank linking (Stripe Financial
//      Connections is US only), Better deals (US offers), the card catalog
//      (US cards), weather saving rules (NWS, US only) and savings offers (US).
//      Card tools that work on the user's OWN cards (due dates, utilization,
//      interest, fees, rewards on rates the user typed in) stay.

export const isIndiaUser = (baseCurrency: string | null | undefined): boolean => baseCurrency === "INR";

/** Stripe Checkout / Portal / prices are allowed for this user. */
export const stripeBillingAllowed = (baseCurrency: string | null | undefined): boolean => !isIndiaUser(baseCurrency);

/** Currencies the public price list shows (Stripe prices). INR is never listed. */
export const STRIPE_PRICE_CURRENCIES = ["USD"] as const;

export type RegionFeatures = {
  bankLinking: boolean;
  deals: boolean;
  cardCatalog: boolean;
  weatherRules: boolean;
  savingsOffers: boolean;
};

/** Which market-bound features this user's market supports (ANDed with the env flags). */
export function regionFeatures(baseCurrency: string | null | undefined): RegionFeatures {
  const us = !isIndiaUser(baseCurrency);
  return { bankLinking: us, deals: us, cardCatalog: us, weatherRules: us, savingsOffers: us };
}

/** 409 body for a Stripe billing call from an India user. */
export const billingNotInRegion = () => ({ error: "billing_not_in_region", code: "CONFLICT" });
