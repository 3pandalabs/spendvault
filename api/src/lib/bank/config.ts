// Env → bank-linking config and providers. DB-free but env-bound (not pure).
import { env } from "../../env.js";
import { bankLinkingAllowed, bankMode, chooseProvider, parseAllowlist, type BankMode } from "./gate.js";
import { createStripeFcProvider, fcKeysAllowed, STRIPE_JS, type StripeFcProvider } from "./stripeFc.js";
import { createTellerProvider } from "./teller.js";
import { fetchTransport, httpsTransport, pemFromEnv } from "./transport.js";
import type { BankProvider, BankProviderName } from "./types.js";

export const bankModeNow = (): BankMode => bankMode(env.BANK_LINKING);
const allowlist = parseAllowlist(env.BANK_PILOT_USERS);

export const bankAllowedFor = (user: { id: string; email: string | null }) => bankLinkingAllowed(bankModeNow(), allowlist, user);

/** Teller has an app id and, outside sandbox, the mTLS certificate + key. */
export function tellerConfigured(): boolean {
  if (!env.TELLER_APP_ID) return false;
  return env.TELLER_ENV === "sandbox" || Boolean(env.TELLER_CERT && env.TELLER_KEY);
}

/** Stripe FC has a usable secret + publishable key pair (TEST unless STRIPE_ALLOW_LIVE=true). */
export function stripeFcConfigured(): boolean {
  return Boolean(env.STRIPE_FC_SECRET_KEY && env.STRIPE_FC_PUBLISHABLE_KEY && fcKeysAllowed(env.STRIPE_FC_SECRET_KEY, env.STRIPE_FC_PUBLISHABLE_KEY, env.STRIPE_ALLOW_LIVE));
}

let teller: BankProvider | null = null;
let stripe: StripeFcProvider | null = null;

function tellerProvider(): BankProvider | null {
  if (!tellerConfigured()) return null;
  teller ??= createTellerProvider({
    applicationId: env.TELLER_APP_ID,
    environment: env.TELLER_ENV,
    webhookSecrets: env.TELLER_WEBHOOK_SECRET.split(",").map((s) => s.trim()).filter(Boolean),
    signingKey: env.TELLER_SIGNING_KEY || null,
    transport: httpsTransport({ cert: pemFromEnv(env.TELLER_CERT), key: pemFromEnv(env.TELLER_KEY) }),
  });
  return teller;
}

export function stripeFcProvider(): StripeFcProvider | null {
  if (!stripeFcConfigured()) return null;
  stripe ??= createStripeFcProvider({ secretKey: env.STRIPE_FC_SECRET_KEY, webhookSecret: env.STRIPE_FC_WEBHOOK_SECRET, transport: fetchTransport() });
  return stripe;
}

/** The provider a stored connection belongs to (sync, disconnect, webhooks). */
export function providerByName(name: string): BankProvider | null {
  if (name === "teller") return tellerProvider();
  if (name === "stripe") return stripeFcProvider();
  return null;
}

/** The provider NEW links use (BANK_PROVIDER), or null (routes answer 503 bank_unavailable). */
export function bankProvider(): BankProvider | null {
  const c = chooseProvider(env.BANK_PROVIDER, { stripe: stripeFcConfigured(), teller: tellerConfigured() });
  return c ? providerByName(c) : null;
}

/** What the web needs to open the active provider's window (public values only). */
export function connectConfig(p: BankProvider): Record<string, unknown> {
  if (p.name === "stripe") return { provider: "stripe", publishableKey: env.STRIPE_FC_PUBLISHABLE_KEY, connectJs: STRIPE_JS };
  return { provider: "teller", applicationId: env.TELLER_APP_ID, environment: env.TELLER_ENV, products: ["transactions"], connectJs: "https://cdn.teller.io/connect/connect.js" };
}

export type { BankProviderName };
