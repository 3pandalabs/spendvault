// Android app: payments on the website only (org decision 2026-11-26, US-only
// Play launch; same rule as AdVault web/src/lib/appPayments.ts). See CLAUDE.md
// "Android app: no payments in the app".
//
// TODO(play-billing): Google Play's US rules make in-app Stripe payments, or a
// link out to a payment page, need Google's alternative / external-offers
// program and a ~10% fee. Until we decide on that, the Android app (a
// Bubblewrap TWA wrapping this site, android/) shows NO way to pay and NO link
// to one: no Plus checkout, no Stripe Customer Portal, no prices. Bank linking
// (Stripe Financial Connections) is data only, not a payment, and stays.
//
// Pure helpers take their inputs so vitest can test them without a browser;
// the browser wrappers read window/document.

import { useSyncExternalStore } from "react";

export const ANDROID_APP_PACKAGE = "com.threepandalabs.spendvault";
const REFERRER_PREFIX = `android-app://${ANDROID_APP_PACKAGE}`;
const STORAGE_KEY = "spendvault.inAndroidApp";

/**
 * Shown wherever a payment button or price would be, inside the Android app.
 * Plain text on purpose: no link, no button, no web address (pointing people
 * to a payment page counts as "steering" under Play's rules too).
 */
export const APP_PAYMENTS_MESSAGE = "Payments aren't available in the app.";

/** Error code for a payment call refused in the app before any request. */
export const APP_PAYMENTS_ERROR = "payments_unavailable_in_app";

export type AppSignals = {
  referrer?: string | null;
  search?: string | null;
  standalone?: boolean;
  userAgent?: string | null;
  /** What this session already decided ("1" = in the app). */
  remembered?: string | null;
};

/**
 * Is this page running inside the SpendVault Android app?
 *  1. a previous page in this session already said so
 *  2. document.referrer starts with android-app://com.threepandalabs.spendvault
 *     (what a TWA sends on launch; lost on in-app navigation, hence 1.)
 *  3. ?source=twa (the TWA startUrl, android/twa-manifest.json)
 *  4. fallback: display-mode standalone AND an Android user agent
 */
export function detectAndroidApp(s: AppSignals): boolean {
  if (s.remembered === "1") return true;
  if ((s.referrer ?? "").startsWith(REFERRER_PREFIX)) return true;
  try {
    if (new URLSearchParams(s.search ?? "").get("source") === "twa") return true;
  } catch {
    // malformed query: not a signal
  }
  return Boolean(s.standalone) && /android/i.test(s.userAgent ?? "");
}

/** API calls that START a payment or open the Stripe Customer Portal. */
const PAYMENT_ROUTES: RegExp[] = [/^\/billing\/checkout$/, /^\/billing\/portal$/];

export function isPaymentRequest(method: string | undefined, path: string): boolean {
  if ((method ?? "GET").toUpperCase() !== "POST") return false;
  const bare = path.split("?")[0];
  return PAYMENT_ROUTES.some((r) => r.test(bare));
}

// --- browser ---------------------------------------------------------------

function readRemembered(): string | null {
  try {
    return window.sessionStorage.getItem(STORAGE_KEY);
  } catch {
    return null;
  }
}

/** Reads the signals and remembers a "yes" for the rest of the session. */
export function isInAndroidApp(): boolean {
  if (typeof window === "undefined") return false;
  let standalone = false;
  try {
    standalone = window.matchMedia?.("(display-mode: standalone)").matches ?? false;
  } catch {
    // no matchMedia
  }
  const inApp = detectAndroidApp({
    referrer: typeof document !== "undefined" ? document.referrer : null,
    search: window.location.search,
    standalone,
    userAgent: window.navigator?.userAgent ?? null,
    remembered: readRemembered(),
  });
  if (inApp) {
    try {
      window.sessionStorage.setItem(STORAGE_KEY, "1");
    } catch {
      // private mode / blocked storage: detection still works per page
    }
  }
  return inApp;
}

const noSubscribe = () => () => undefined;

/** React hook: true inside the Android app. Always false on the server. */
export function useInAndroidApp(): boolean {
  return useSyncExternalStore(noSubscribe, isInAndroidApp, () => false);
}
