// Env → bank-linking config and provider. DB-free but env-bound (not pure).
import { env } from "../../env.js";
import { bankLinkingAllowed, bankMode, parseAllowlist, type BankMode } from "./gate.js";
import { createTellerProvider } from "./teller.js";
import { httpsTransport, pemFromEnv } from "./transport.js";
import type { BankProvider } from "./types.js";

export const bankModeNow = (): BankMode => bankMode(env.BANK_LINKING);
const allowlist = parseAllowlist(env.BANK_PILOT_USERS);

export const bankAllowedFor = (user: { id: string; email: string | null }) => bankLinkingAllowed(bankModeNow(), allowlist, user);

/** Teller has an app id and, outside sandbox, the mTLS certificate + key. */
export function tellerConfigured(): boolean {
  if (!env.TELLER_APP_ID) return false;
  return env.TELLER_ENV === "sandbox" || Boolean(env.TELLER_CERT && env.TELLER_KEY);
}

let provider: BankProvider | null = null;

/** The configured provider, or null (routes answer 503 bank_unavailable). */
export function bankProvider(): BankProvider | null {
  if (!tellerConfigured()) return null;
  provider ??= createTellerProvider({
    applicationId: env.TELLER_APP_ID,
    environment: env.TELLER_ENV,
    webhookSecrets: env.TELLER_WEBHOOK_SECRET.split(",").map((s) => s.trim()).filter(Boolean),
    signingKey: env.TELLER_SIGNING_KEY || null,
    transport: httpsTransport({ cert: pemFromEnv(env.TELLER_CERT), key: pemFromEnv(env.TELLER_KEY) }),
  });
  return provider;
}

/** What the web needs to open Teller Connect (public values only). */
export const connectConfig = () => ({ provider: "teller" as const, applicationId: env.TELLER_APP_ID, environment: env.TELLER_ENV, products: ["transactions"] });
