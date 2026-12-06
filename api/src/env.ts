import "dotenv/config";
import { z } from "zod";
import { dealsFlag } from "./lib/deals/match.js";
import { billingFlag } from "./lib/plan.js";

// Validated once at import. Every process that touches the database (API,
// Temporal worker) loads this; pure modules (parsers, insights, categories)
// deliberately do not, so unit tests run without any environment.
const optional = z.string().optional().default("");

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  PORT: z.coerce.number().int().positive().default(8080),
  JWT_SECRET: z.string().min(16, "JWT_SECRET must be at least 16 chars (openssl rand -hex 32)"),

  // 32-byte hex key (openssl rand -hex 32). Encrypts stored PDF passwords and
  // raw documents at rest (AES-256-GCM, lib/crypto.ts). Losing it makes saved
  // passwords and unparsed documents unreadable; parsed transactions are fine.
  DATA_KEY: z.string().regex(/^[0-9a-f]{64}$/i, "DATA_KEY must be 64 hex chars (openssl rand -hex 32)"),

  WEB_ORIGIN: z.string().url().default("http://localhost:3000"),
  CORS_ORIGINS: optional,
  // Public URL of this API, for links in emails that hit the API directly
  // (the PennyVault nudge's turn-off link, 0013).
  API_ORIGIN: z.string().url().default("https://api.spendvault.3pandalabs.com"),

  // Forwarding addresses are `<INBOUND_MAILBOX>+<inbound_token>@<INBOUND_DOMAIN>` (lib/inbound.ts).
  INBOUND_MAILBOX: z.string().default("vault"),
  INBOUND_DOMAIN: z.string().default("in.spendvault.3pandalabs.com"),

  // Shared with the web Worker and the inbound-email Worker (X-Internal-Secret).
  // Required for /internal/* routes; unset → those routes answer 503.
  INTERNAL_SHARED_SECRET: optional,

  // Claude extraction/categorization. Optional: unset → rules-only parsing.
  ANTHROPIC_API_KEY: optional,
  ANTHROPIC_MODEL: z.string().default("claude-haiku-5-5"),

  // PennyVault web push (0015, lib/push). All three unset → push is off: the
  // /push routes 404 and nothing is sent. Public = base64url uncompressed P-256
  // point, private = base64url 32-byte scalar, subject = mailto: contact.
  VAPID_PUBLIC_KEY: optional,
  VAPID_PRIVATE_KEY: optional,
  VAPID_SUBJECT: optional,

  // WhatsApp Cloud API (Meta). All optional: unset → the webhook answers 503
  // and the settings page shows WhatsApp as "not available yet".
  WHATSAPP_TOKEN: optional,
  WHATSAPP_PHONE_NUMBER_ID: optional,
  WHATSAPP_APP_SECRET: optional,
  WHATSAPP_VERIFY_TOKEN: optional,
  WHATSAPP_DISPLAY_NUMBER: optional,
  WHATSAPP_API_URL: z.string().default("https://graph.facebook.com/v21.0"),

  // Process documents in the API process instead of via Temporal (local dev,
  // or a box without Temporal). Prod leaves this false.
  PROCESS_INLINE: z
    .string()
    .optional()
    .transform((v) => v === "true" || v === "1"),

  METRICS_TOKEN: optional,

  MAILER_URL: optional,
  MAILER_TOKEN: optional,
  SMTP_HOST: z.string().default("smtp.gmail.com"),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: optional,
  SMTP_PASS: optional,
  EMAIL_FROM_NAME: z.string().default("SpendVault"),

  // Shared households (couples). On unless set to "false"/"0"/"off".
  HOUSEHOLD_ENABLED: z
    .string()
    .optional()
    .transform((v) => !["false", "0", "off"].includes((v ?? "").trim().toLowerCase())),

  // SpendVault Plus (lib/plan.ts). "off" (default) → everyone is effectively on Plus.
  BILLING: z.string().optional().transform((v) => billingFlag(v)),
  // Stripe (TEST mode keys only unless STRIPE_ALLOW_LIVE=true). Billing needs the
  // secret key, the webhook secret and the price id for the user's currency/interval.
  STRIPE_SECRET_KEY: optional,
  STRIPE_WEBHOOK_SECRET: optional,
  STRIPE_ALLOW_LIVE: z.string().optional().transform((v) => v === "true"),
  STRIPE_PRICE_USD_MONTH: optional,
  STRIPE_PRICE_USD_YEAR: optional,
  STRIPE_PRICE_INR_MONTH: optional,
  STRIPE_PRICE_INR_YEAR: optional,

  // Better deals (0007, lib/deals). Off unless "on"/"true"/"1": the user routes
  // 404 and GET /me says features.deals=false. Set identically on api and worker.
  DEALS_ENABLED: z.string().optional().transform((v) => dealsFlag(v)),
  // Show an offer only when it saves at least this much a month.
  DEALS_MIN_MONTHLY_SAVINGS: z.coerce.number().min(0).default(5),
  // Bearer token for the ops catalog (GET/PUT /ops/deals/offers). Unset → 503.
  DEALS_ADMIN_TOKEN: optional,
  // Savings offers (0028, lib/savingsOffers). Off unless "on"/"true"/"1": GET /savings-offers
  // 404s and GET /me says features.savingsOffers=false. Ops routes use DEALS_ADMIN_TOKEN.
  SAVINGS_OFFERS_ENABLED: z.string().optional().transform((v) => dealsFlag(v)),
  // Bank linking (0008, lib/bank). Shipped dark: BANK_LINKING off (default) → /bank/* and
  // /webhooks/teller are 404 and the web shows nothing. pilot → only BANK_PILOT_USERS
  // (user ids or emails, comma-separated). on → every Plus user. Set identically on api + worker.
  BANK_LINKING: optional,
  BANK_PILOT_USERS: optional,
  // Teller (teller.io). TELLER_CERT / TELLER_KEY = the mTLS client certificate + private key
  // (PEM with real or escaped newlines, or base64), required outside sandbox. TELLER_WEBHOOK_SECRET may hold
  // several comma-separated secrets during rotation. TELLER_SIGNING_KEY (optional) = the
  // token signing public key; when set, enrollments must carry a valid Connect signature.
  TELLER_APP_ID: optional,
  TELLER_ENV: z.enum(["sandbox", "development", "production"]).default("sandbox"),
  TELLER_CERT: optional,
  TELLER_KEY: optional,
  TELLER_WEBHOOK_SECRET: optional,
  TELLER_SIGNING_KEY: optional,
  // Which provider NEW links use: stripe_fc | teller. Unset → stripe_fc when its keys are set, else teller.
  BANK_PROVIDER: optional,
  // Stripe Financial Connections (data only). A restricted TEST key (rk_test_/sk_test_) with
  // Financial Connections + Customers write, its pk_test_ publishable key, and the signing
  // secret of the /webhooks/stripe-fc endpoint. Live keys are refused unless STRIPE_ALLOW_LIVE=true.
  STRIPE_FC_SECRET_KEY: optional,
  STRIPE_FC_PUBLISHABLE_KEY: optional,
  STRIPE_FC_WEBHOOK_SECRET: optional,

  GIT_COMMIT: optional,
  SOURCE_COMMIT: optional,
});

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  const issues = parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ");
  throw new Error(`Invalid environment: ${issues}`);
}

const e = parsed.data;

export const env = {
  ...e,
  CORS_ORIGINS: [e.WEB_ORIGIN, ...e.CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean)],
  GIT_COMMIT: e.SOURCE_COMMIT || e.GIT_COMMIT || "unknown",
};
