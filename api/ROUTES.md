# SpendVault API contract

Change this file FIRST, then the code. JSON everywhere. Auth = `Authorization: Bearer <accessToken>`.
Errors: `{ "error": string, "code"?: string }`. Anything outside the caller's data → **404** (never 403). The one exception is accountant access (Business mode): a request carrying `X-SpendVault-Client` that is a write or hits a route outside the accountant allow-list → **403**.
Money values are **numbers in major units** (₹123.45 → `123.45`), rounded to 2 dp. Dates are `YYYY-MM-DD`; timestamps ISO-8601.
Spend totals always exclude `superseded_by IS NOT NULL` rows and NON_SPEND categories (`card_payment`, `income`, `transfers`, `investments`; see `src/lib/categories.ts`).

## Health / ops
- `GET /health` → `{ ok: true, commit, startedAt }`
- `GET /metrics` (Bearer METRICS_TOKEN; 503 if unset) → org envelope; `counts`: `users, documents, documentsLast24h, documentsNeedingPassword, documentsFailed, transactions, alertsLast7d, whatsappLinkedUsers, activeSessions, receipts`

## Auth (same scheme as BorrowVault)
- `POST /auth/signup` `{ email, password (>=10), displayName, baseCurrency? ("USD"|"INR"), source? ("spendvault"|"pennyvault") }` → 201 `AuthResponse`; 409 `registration_failed` (`baseCurrency` defaults to `"USD"`; the web client sends `"INR"` for browsers on India time. A 201 also fires the fire-and-forget "SpendVault New user" email to `NEW_USER_ALERT_EMAIL`; `source` = the companion app the sign-up came from, shown as "Signed up from" in that email and not stored)
- `POST /auth/login` `{ email, password }` → `AuthResponse`; 401 `invalid_credentials`
- `POST /auth/refresh` `{ refreshToken }` → `AuthResponse` (rotates)
- `POST /auth/logout` (auth) `{ refreshToken }` → 204
- `POST /auth/password-reset/request` `{ email }` → 204 (always)
- `POST /auth/password-reset/confirm` `{ token, password }` → 204; 400 `invalid_or_expired_token`

`AuthResponse = { accessToken, refreshToken, user: User }`
`User = { id, email, displayName, baseCurrency, alertEmails, deleteOriginals, monthlyBudget: number|null, timezone: string|null, digestWeekly: boolean, digestMonthly: boolean, pennyvaultNudge: boolean, pennyvaultPush: boolean, businessMode: boolean, businessName: string|null, createdAt }`
`timezone` = the browser's IANA zone (the web app sends it); it decides "today" for card dues, return windows, digests and month boundaries. null → by currency (INR → Asia/Kolkata, else America/New_York). `lib/userTime.ts`.

## Me / setup
- `GET /me` → `Me`
  ```
  Me = User & {
    forwardingAddress: string,            // vault+<inbound_token>@INBOUND_DOMAIN (plus tag = user)
    whatsapp: { available: boolean, linkedPhone: string|null, number: string|null },
    setup: { hasDocuments: boolean, hasPasswords: boolean, forwardingConfirmed: boolean },
    llmEnabled: boolean,
    features: { household: boolean, deals: boolean, push: boolean },  // HOUSEHOLD_ENABLED (on unless "false"); DEALS_ENABLED (off unless "on"); push = VAPID keys set (0015)
    household: { id, name, memberCount }|null,
    accountantClients: number,             // businesses that gave this user read-only accountant access (0006)
    plan: "free"|"plus",                   // effective plan: always "plus" while BILLING=off (0004)
    billing: { enabled: boolean, status: string|null, interval: "month"|"year"|null, renewsAt: string|null,
      cancelAtPeriodEnd: boolean, hasCustomer: boolean,
      features: Record<PlusFeature, boolean>, limits: { budgets: number|null, goals: number|null } }
  }
  ```
- `PATCH /me` `{ displayName?, alertEmails?, deleteOriginals?, baseCurrency? ("USD"|"INR"), monthlyBudget?: number|null, timezone?: string|null, digestWeekly?: boolean, digestMonthly?: boolean, pennyvaultNudge?: boolean, pennyvaultPush?: boolean, businessMode?: boolean, businessName?: string|null (≤ 80), dealsHidden?: boolean, dealsZip?: string|null (5 digits) }` → `Me` (`monthlyBudget` 0/null clears it; an unknown `timezone` → 400)
- `DELETE /me` `{ password }` → 204. Cancels any Stripe subscription (best effort), leaves any household, then deletes the user and ALL their data (cascade). 401 `invalid_credentials`.
- `GET /me/export` → `{ transactions: Transaction[], accounts: Account[], alerts: Alert[], receipts: Array<Receipt & { items: ReceiptItem[] }>, splits, refunds, goals, savingRules, habitLogs, detectedMoveDecisions, categoryRules, calculatorScenarios }` (0014 adds each goal's `account`, rules' `maxPerDay`, `habitLogs: Array<{ ruleId, date }>`, `detectedMoveDecisions: Array<{ moveId, goalId, decision, amount, transactionIds, createdAt }>`) (JSON download of everything parsed; always free)
- `GET /me/export/transactions.csv` → `text/csv` (UTF-8 BOM, CRLF): `date, merchant, description, category, amount, direction, signed_amount, currency, account, source, tags, note, receipt_id, transaction_id` (non-superseded, newest first). Text cells starting with `= + - @` get a leading `'` (no formula injection).
- `GET /me/export/tax.csv?year=YYYY&tag=` (**Plus**) → `text/csv`: `type (transaction|receipt_item), date, merchant, description, category, amount, currency, tax_tags, note, transaction_id, receipt_id` for the year's transactions and receipt items carrying a tax tag (`tax-deductible`, `business`, `hsa-fsa`; `tag` narrows to one, 400 `invalid_tag` otherwise). Credits are negative.
- `GET /me/export/receipt-items.csv` → `text/csv`: `purchase_date, merchant, item, quantity, unit_price, line_total, category, receipt_total, currency, receipt_id, transaction_id`
  (all four exports share one limiter: 10/hour)
- `GET /setup/forwarding` →
  ```
  { address, gmailFilterQuery: string, gmailSteps: string[], gmailImportSteps: string[],
    outlook: { steps: string[], senders: string[] },          // Outlook.com rule instructions + bank domains to paste
    confirmations: Array<{ id, provider, forwardFrom: string|null, code: string|null, confirmUrl: string|null, createdAt, expiresAt }> }
  ```
  `confirmations`: Gmail/Outlook "confirm forwarding" mails captured by the inbound pipeline, newest first, only the last **24 h** (`expiresAt` = createdAt + 24 h; older rows stay for `setup.forwardingConfirmed` but are never returned). A confirmation is stored only when the receiving server's verdict says the sender really is Google (or Microsoft): the TOPMOST `Authentication-Results` (else `ARC-Authentication-Results`) header with authserv-id `mx.cloudflare.net`, DMARC not failing, and DKIM `header.d` or SPF `smtp.mailfrom` passing for `google.com` (`lib/ingest/authResults.ts`). When that verdict is missing or empty (the Email Routing → Worker hop doesn't always carry it) and DMARC didn't fail, the API verifies the DKIM signature itself (`lib/ingest/dkim.ts`, mailauth): a passing, From-aligned `google.com` signature counts. Neither → dropped (`forwarding_confirmation_unverified`). `confirmUrl` is kept only when it is https on a Google (Microsoft) host. SpendVault never opens the link; the user does.
  `gmailFilterQuery` is a ready-to-paste Gmail search, e.g. `from:(chase.com OR americanexpress.com OR ... OR hdfcbank.net OR ...) (statement OR transaction OR purchase OR debited OR spent ...)`; it covers every known sender (US and India) and stays under Gmail's filter length limit. The words cover statements, "statement ready" notices and per-purchase alerts (`approved`, `alert`, `transaction`, `debited`...).
- `GET /setup/gmail-filter.xml` → `application/xml` attachment `mailFilters.xml`: Gmail's filter import format (Settings → Filters and Blocked Addresses → Import filters), one filter `from:(<every known sender>)` + the same words → `forwardTo` the caller's address. Gmail imports the forward action only after the address is a verified forwarding address.

## PDF passwords (secrets are write-only; never returned)
- `GET /pdf-passwords` → `{ items: Array<{ id, institution: string|null, label, lastUsedAt: string|null, createdAt }> }`
- `POST /pdf-passwords` `{ institution?: string|null, label, password }` → 201 item. Also re-queues this user's `needs_password` documents.
- `DELETE /pdf-passwords/:id` → 204
- `GET /institutions` → `{ items: Array<{ key, name, country: "IN"|"US", kinds: ("credit_card"|"bank")[], passwordHint: string|null }> }` (public, no auth)

## Documents
- `GET /documents?status=&limit=50&cursor=` → `{ items: Document[], nextCursor: string|null }` (newest first; cursor = opaque)
  ```
  Document = { id, source: "email"|"upload"|"share"|"whatsapp", kind: "statement"|"alert"|"receipt"|"unknown",
    status: "received"|"processing"|"parsed"|"needs_password"|"failed"|"ignored"|"pending_extraction",   // pending_extraction: receipts only
    filename: string|null, mimeType, sizeBytes, emailFrom: string|null, emailSubject: string|null,
    institution: string|null, institutionName: string|null, accountId: string|null,
    periodStart: string|null, periodEnd: string|null, statementTotal: number|null, extractedDebits: number|null,
    reconciled: boolean|null,
    openingBalance: number|null, closingBalance: number|null, extractedCredits: number|null,
    reconcileDifference: number|null,   // closing − (opening ± what we read); card: + = charges we didn't read
    dueDate: string|null, minimumDue: number|null, creditLimit: number|null,   // credit-card statements only (0003)
    txnCount, parser: string|null, error: string|null,
    hasOriginal: boolean, processedAt: string|null, createdAt }
  ```
  Reconciliation ("Reconciled ✓"): card `opening + debits − credits ≈ closing (new balance / total due)`, bank `opening − debits + credits ≈ closing`, tolerance max(1, 0.5% of closing). `reconciled` is null unless both ends were read (rules parser or Claude extraction). Documents parsed before 0002 have null opening/closing.
- `POST /documents` multipart: one or more `file` parts (PDF, CSV, XLSX, XLS, OFX, QFX, QBO, QIF, TXT, EML, JPG, PNG, WEBP; ≤10 MB each, ≤10 files), optional field `source` = `upload`|`share` (default upload), optional field `kind` = `receipt` (the "Add receipt" button; every file must then be an image, PDF or TXT), optional field `password` (tried first for these files, and saved if it works and `savePassword=true`) →
  201 `{ items: Document[] }`. Duplicate file (same sha256) → returns the existing document, not an error.
  Receipt vs statement: images are always receipts. PDFs are statements unless `kind=receipt`; a PDF/TXT "statement" that yields no transactions and reads like an invoice (`lib/receipts/detect.ts`) is rerouted to the receipt pipeline. Forwarded email: image attachments (≥20 KB, not inline) are receipts; a PDF from a non-bank sender with an order/invoice subject is a receipt; a body that reads like an e-receipt from a non-bank sender is a receipt. Bank senders always keep the statement/alert path.
  Imports (`lib/ingest/ofx.ts`, `lib/ingest/presets.ts`, deterministic, never the LLM): **OFX/QFX** (1.x SGML and 2.x XML; also sniffed in a .txt/.csv) → one row per `<STMTTRN>`, TRNAMT sign = direction, card vs bank from the message set, last-4 from ACCTID, `parser: "ofx"`; **QIF** (`!Type:Bank|CCard|Cash`, splits ignored, `L` category kept as a hint, `[Account]` = transfer) → `parser: "qif"`. Dedupe: rows with a FITID are keyed on `fitid|<account>|<FITID>`, others on account + date + amount + direction + description (`fingerprints()`), so re-importing an overlapping range adds nothing. **Competitor CSVs** are detected by header row: Mint (`Date, Description, Original Description, Amount, Transaction Type, Category, Account Name`), YNAB (`Account, Flag, Date, Payee, …, Outflow, Inflow`), Monarch (`Date, Merchant, Category, Account, Original Statement, Notes, Amount`; expenses negative), Copilot (`date, name, amount, status, category, …, type`; expenses positive), Rocket Money (`Date, Original Date, Account Type, Account Name, …, Name, Amount, Category`; expenses positive) → `parser: "csv:<mint|ynab|monarch|copilot|rocketmoney>"`. Their category becomes a hint (`categoryFromHint`): user rules > our merchant rules > the hint > the LLM/other. All rows go to one account per import (per-account splitting is not done). OFX/QFX/QIF/preset rows have `sourceKind: "csv"`, so they supersede matching purchase-alert rows like a statement.
- `GET /documents/:id` → `Document`
- `POST /documents/:id/retry` `{ password?: string, savePassword?: boolean }` → 202 `Document` (requires `hasOriginal`; 409 `original_deleted` otherwise)
- `DELETE /documents/:id?deleteTransactions=true|false` (default true) → 204

## SpendVault Plus (0004)
Billing is behind `BILLING` (default `off`). Off → every user is effectively Plus, nothing is gated, and the checkout/portal routes answer 409 `billing_off`. The free/Plus split is ONE map in `src/lib/plan.ts`:
`PlusFeature = "ask"|"household"|"digests"|"unlimited_budgets"|"unlimited_goals"|"tax_export"|"price_tracker"|"business"|"bank_sync"`. Free keeps forwarding, uploads, categories, the dashboard, alerts, receipts, manual cash spends, rollover, calculators and every export except the tax CSV; free caps: 3 category budgets, 1 goal.
A gated call answers **402** `{ error: "plus_required", code: "PLUS_REQUIRED", feature }`: `POST /ask`, `GET /receipts/prices`, `GET /me/export/tax.csv`, every `/business/*` route (an accountant's reads use the owner's plan), `POST /household/invites` (joining stays free), `scope=household` on `/dashboard` + `/transactions` (needs any Plus member in the household), a 4th `PUT /budgets/:category` (editing an existing one is fine), a 2nd `POST /goals`. Weekly/monthly digests are skipped for free users. `GET /ask/usage` adds `allowed: boolean`.
Plus = Stripe status `active`, `trialing` or `past_due` (and not > 3 days past `renewsAt`). Stripe TEST keys only (`sk_test_`/`rk_test_`) unless `STRIPE_ALLOW_LIVE=true`.
- `GET /billing/plans` (public) → `{ enabled, prices: { USD: { month: 3, year: 29 }, INR: { month: 79, year: 599 } }, features: Array<{ key, label, plan }>, freeCore: string[], freeLimits: { budgets, goals } }`
- `POST /billing/checkout` `{ interval: "month"|"year" }` → `{ url }` (Stripe Checkout, subscription mode, price `STRIPE_PRICE_<USD|INR>_<MONTH|YEAR>` by base currency; returns to `WEB_ORIGIN/plan?status=success|cancelled`). 409 `billing_off` / `already_plus`; 503 `billing_unavailable` (keys or price id missing); 502 `billing_failed`; 10/hour.
- `POST /billing/portal` → `{ url }` (Stripe Customer Portal: change plan, card, cancel). 409 `billing_off` / `no_subscription`; 503 `billing_unavailable`.
- `POST /webhooks/stripe` (raw body, `Stripe-Signature` HMAC with `STRIPE_WEBHOOK_SECRET`, 5-minute tolerance) → 400 `invalid_signature`; otherwise 200. Handles `checkout.session.completed`, `customer.subscription.created|updated|deleted` with `metadata.app = "spendvault"` (other apps' events on the shared account → 200 `{ ignored }`). Idempotent: the event id is claimed in `stripe_events` in the same transaction as its effect (a redelivery → `outcome: "duplicate"`); events older than the last applied one (`users.plan_event_at`) don't change the plan (`stale`). The user comes from `metadata.user_id`/`client_reference_id` (uuid only), else `stripe_customer_id`.

## Bank linking (0008, **Plus** `bank_sync`; shipped dark behind `BANK_LINKING`)
Optional read-only bank sync, provider-neutral (`src/lib/bank/types.ts` `BankProvider`: `exchangeEnrollment`, `listAccounts`, `syncTransactions(cursor)`, `verifyWebhook`, `revoke`). Two providers: **Stripe Financial Connections** (`lib/bank/stripeFc.ts`; `STRIPE_FC_SECRET_KEY` + `STRIPE_FC_PUBLISHABLE_KEY`, TEST only unless `STRIPE_ALLOW_LIVE=true`; `STRIPE_FC_WEBHOOK_SECRET`) and **Teller** (`lib/bank/teller.ts`, mTLS via `TELLER_CERT`/`TELLER_KEY`, `TELLER_APP_ID`, `TELLER_ENV=sandbox|development|production`, `TELLER_WEBHOOK_SECRET`, optional `TELLER_SIGNING_KEY`). `BANK_PROVIDER=stripe_fc|teller` picks the one NEW links use (unset → stripe_fc when its keys are set, else teller; an unknown value → none, 503). A stored connection always syncs, disconnects and takes webhooks through its own `provider`.
Gate (`lib/bank/gate.ts`): `BANK_LINKING` `off` (default) → **every route below is 404** (checked before auth and validation, so anonymous calls too), the webhook too, and `GET /me` `features.bankLinking` is false so the web shows nothing. `pilot` → only users whose id or email is in `BANK_PILOT_USERS` (comma-separated; others 404). `on` → everyone. Then Plus (402 `plus_required`, feature `bank_sync`; BILLING=off → everyone). No provider configured → 503 `bank_unavailable`. Every query is scoped to the caller: another user's connection → 404.
The access token is AES-256-GCM encrypted with `DATA_KEY` (`bank_connections.access_token_enc`, `key_version`), decrypted only inside `lib/bank/db.ts`, never returned or logged, and never put in Temporal history (workflows get the connection id).
`BankConnection = { id, provider: "teller"|"stripe", institutionName: string|null, status: "active"|"reauth"|"revoked"|"error", lastSyncedAt: string|null, error: "reconnect_needed"|"account_locked"|"sync_failed"|null, createdAt, accounts: Array<{ id, label, kind, last4 }> }` (no token, no provider ids, no cursor).
- `GET /bank/config` → Stripe: `{ provider: "stripe", publishableKey, connectJs: "https://js.stripe.com/v3", nonce }`; Teller: `{ provider: "teller", applicationId, environment, products: ["transactions"], connectJs: "https://cdn.teller.io/connect/connect.js", nonce }` (public values + a 30-minute nonce bound to the caller, HMAC with `JWT_SECRET`).
- `POST /bank/session` (Stripe only; Teller → 400 `wrong_provider`) → `{ clientSecret }` of a new Financial Connections session: `account_holder[type]=customer` with the caller's Stripe customer (`users.stripe_customer_id`, created with `metadata.app=spendvault` only when missing; never returned), `permissions[]=transactions,balances` (no payment_method, no ownership). 502 `bank_failed`; 20/hour. The web passes the secret to Stripe.js `collectFinancialConnectionsAccounts`.
- `POST /bank/enroll` `{ provider: "teller"|"stripe", nonce, enrollment }` → 201 `BankConnection`. `provider` must be the active one (else 400 `invalid_enrollment`). Stripe: `enrollment = { sessionId: "fcsess_…" }` (nothing else trusted from the browser); the server re-reads the session and requires its account holder to be the caller's customer (else 400 `invalid_enrollment`); cash + credit accounts are kept, investment accounts too since 0009 (kind `investment`, BALANCE ONLY: never subscribed to transactions, no spend rows), `other` dropped; stored as `fc:<account ids>` encrypted like a token, `provider_item_id` = the session id. Teller: `enrollment` = the Teller Connect onSuccess payload. 400 `invalid_nonce` (missing/expired/another user's) / `invalid_enrollment` (bad shape; with `TELLER_SIGNING_KEY` set, missing or wrong ED25519 signature over `nonce.accessToken.userId.enrollmentId.environment`); 502 `bank_failed` (the token doesn't work with our certificate); 409 `conflict` (that enrollment belongs to another user); 10/hour. Provider accounts map onto `accounts` by `provider_account_id` first (0009: a row linked before is updated in place), else by (institution, kind, last4), so a card already known from statements is reused (`accounts.bank_connection_id`, `provider_account_id`). Banks outside `lib/institutions.ts` get institution key `x_<slug of the provider's name>` (never a shared `unknown` row) and `accounts.institution_name` = the provider's name (0009; backfilled from `bank_connections.institution_name`). A balance the provider already has is stored for free (see Balances). Queues the first sync.
- `GET /bank/connections` → `{ connections: BankConnection[] }`
- `GET /bank/accounts` (0009) → `{ accounts: LinkedAccount[], manualRefreshHours: 6, weeklyRefresh: true, nextManualRefreshAt: string|null }`
  `LinkedAccount = { id, connectionId, connectionStatus, institutionName: string|null, label: string|null, kind: "bank"|"credit_card"|"investment", last4, currency, includeInNetWorth, balance: number|null, balanceAsOf: string|null (ISO, when the bank calculated it), refreshStatus: "pending"|"succeeded"|"failed"|null, lastRefreshRequestedAt: string|null, canRefresh: boolean }`. `balance` uses the PROVIDER sign: > 0 = your money, < 0 = owed (card debt is negative). No provider ids.
- `POST /bank/balances/refresh` (0009, "Refresh balances") → 202 `{ started, skipped, nextManualRefreshAt, manualRefreshHours }`. **Costs money** (Stripe bills ~$0.10 per balance refresh per account), so: each account at most once per **6 h** (atomic claim on `accounts.balance_requested_at`; a claimed account stays claimed even if Stripe refuses), and 10 calls/hour/user. When no account of the caller is due → 429 `{ error: "refresh_too_soon", nextManualRefreshAt, manualRefreshHours }` without calling Stripe. Stripe: free GET first, then `POST /v1/financial_connections/accounts/:id/refresh features[]=balance` only when the account is active, not already pending and past `balance_refresh.next_refresh_available_at`. Before claiming, accounts the original FC session linked that the token lacks (investment accounts dropped before 0009) are adopted (free `GET /sessions/:id`, same customer binding as enroll). Started → `bankBalanceWorkflow` re-reads the accounts (free) after 60 s, then 5 min, 30 min, 2 h while Stripe still says pending. Teller connections: not refreshed (`canRefresh: false`). Accounts with `includeInNetWorth = false` are never refreshed (manual or weekly) and report `canRefresh: false`: switching an account off in Net worth also stops its refresh cost. 502 `bank_failed`.
- `DELETE /bank/connections/:id` → `{ providerRevoked: boolean }`. Revokes at the connection's own provider (Teller `DELETE /accounts`; Stripe `POST /accounts/:id/unsubscribe features[]=transactions` then `/disconnect` for every account, which stops FC billing), best effort, and deletes the row, so our token is gone either way; synced transactions stay. `DELETE /me` does the same for every connection before deleting the user.
- `POST /webhooks/teller` (raw body, `Teller-Signature: t=<unix>,v1=<hmac>` HMAC-SHA256 of `"<t>.<body>"`, any of the comma-separated `TELLER_WEBHOOK_SECRET`s, 3-minute tolerance) → 400 `invalid_signature`; 404 when off; 503 without a secret; else 200 `{ ok, outcome: "sync"|"reauth"|"ignore"|"duplicate" }`. Event ids are claimed in `bank_events`. `transactions.processed` → sync that enrollment's connections; `enrollment.disconnected` → `status = reauth`.
- `POST /webhooks/stripe-fc` (raw body, `Stripe-Signature` HMAC like `/webhooks/stripe` but with `STRIPE_FC_WEBHOOK_SECRET`, 5-minute tolerance) → same answers (503 without the secret or FC keys). Events name the FC **account** (`data.object.id = fca_…`), matched through `accounts.provider_account_id`: `financial_connections.account.refreshed_transactions` / `.reactivated` → sync; `.disconnected` / `.deactivated` → `status = reauth`; `financial_connections.account.refreshed_balance` (0009) → `outcome: "balance"`, a free re-read of that connection's accounts now; everything else → `ignore`. `/webhooks/stripe` stays billing-only. (The re-read polling above works even before the Stripe webhook destination subscribes `refreshed_balance`.)
Sync (`bankSyncWorkflow`, id `bank-<connectionId>`; PROCESS_INLINE → in-process): on enroll, on webhook, and a worker sweep every 6 h for active connections not synced in 20 h (nothing runs when off). Stripe FC: the first sync subscribes each active account to `transactions` (that starts Stripe's first refresh, then daily ones; the `refreshed_transactions` webhook triggers the next sync), later syncs list `GET /v1/financial_connections/transactions?account=…&transaction_refresh[after]=<cursor>` (cursor = JSON `{ <fca id>: <last refresh id listed> }`, moved only after a full listing); Stripe returns up to 180 days; `void` rows are deleted like Teller removals; no account active any more → `status = reauth`. Teller: first sync 365 days back, later syncs re-read 10 days before the cursor (pending→posted can change the date). **Pending rows (0012)** are stored with `pending = true` (both providers) and never supersede anything nor make a later statement/CSV/alert line be born superseded; when the same provider id comes back posted the SAME row is updated in place (amount, date, description, unlocked category; `pending = false`; user edits kept) and only then the supersede rules below apply. A pending row that is voided (Stripe FC) or disappears from a complete window (Teller, which may re-issue the id when it posts; edits on the pending row are then not carried over) is deleted. Rows are `source_kind = 'bank'`, fingerprint `bank:<provider>:<txn id>`, `provider_txn_id` unique per user. A bank row missing from a window the provider returned completely is deleted (what it superseded comes back). Provider 404 `enrollment.disconnected*` / 403 → `status = reauth`.
**Balances (0009)** — `accounts.balance` (numeric, provider sign), `balance_as_of`, `balance_refresh_status`, `balance_requested_at`. Free reads: on enroll, every transaction sync (`listAccounts`), the `refreshed_balance` webhook and the post-refresh polls store the balance the provider already has, but only when its `as_of` is at least as new as the stored one. Paid refreshes: weekly from the worker sweep (every 6 h it starts `bankBalanceWorkflow` with `weekly: true` for active non-Teller connections with an account not asked for in 7 days − 6 h; the activity claims due accounts first and never retries) + the manual button above; both share `balance_requested_at`, so a manual refresh also pushes the weekly one back. Worst case cost per linked account ≈ 1 refresh/week + up to 4/day if the user presses the button every 6 h.
**Dedupe: the bank row wins** (`lib/bank/dedupe.ts`): same rule as alert↔statement (amount + direction, ±2 days, compatible card/account, merchant similarity). A new bank row supersedes the matching live alert, statement and CSV row (one of each) and inherits a locked category, tags, note and business markers; a statement/CSV/alert line arriving later that matches a bank row is born superseded. Manual rows are never touched. Statements still drive reconciliation.

## Accounts
- `GET /accounts` → `{ items: Account[] }`
  `Account = { id, institution, institutionName, kind: "credit_card"|"bank"|"cash"|"investment"|"unknown", last4, label: string|null, currency, includeInNetWorth: boolean, linkedBalance: number|null, linkedBalanceAsOf: string|null, txnCount, lastTxnOn: string|null }` (`institutionName` falls back to the linked provider's name; `linkedBalance` = provider sign, see Bank linking → Balances). Manual transactions can't use an `investment` account (404).
- `PATCH /accounts/:id` `{ label?: string|null, includeInNetWorth?: boolean }` → `Account`

## Transactions
- `GET /transactions?from=&to=&category=&accountId=&documentId=&q=&tag=&direction=&source=statement|alert|csv|manual&scope=me|household&member=all|<userId>&biz=business|personal|split|unmarked&limit=100&cursor=` (`q` matches merchant, description and note; `tag` = one tag; `biz` filters on the effective business marker, `business` = business + split) → `{ items: Transaction[], nextCursor: string|null }` (newest `postedOn` first; superseded rows excluded). `scope=household` reads every household member's rows (or `member`'s; 404 if not a member) and adds `ownerId` to each item; other members' rows stay read-only (PATCH/detail → 404).
  ```
  Transaction = { id, accountId: string|null, documentId: string|null, postedOn, descriptionRaw, merchant, category,
    amount: number, direction: "debit"|"credit", currency, sourceKind: "statement"|"alert"|"csv"|"manual"|"bank", categoryLocked: boolean,
    pending: boolean,                                                     // 0012: linked-bank row the bank still shows as pending (not counted yet)
    receiptId: string|null,                                               // the linked receipt, if any
    tags: string[], note: string|null, hasSplit: boolean,
    // 0006 business mode (effective: the row's own marker, else a business rule for its merchant, else null = unmarked)
    bizUse: "business"|"personal"|"split"|null, bizPct: number|null (100 / 0 / 1..99), bizByRule: boolean,
    scheduleCLine: ScheduleCLineKey|null,            // own override, else the rule's, else the category default (null = not on Schedule C)
    scheduleCLineOverride: ScheduleCLineKey|"none"|null }
  ```
- `GET /transactions/:id` → `Transaction & { receipt: ReceiptDetail|null, splits: SplitPart[], refund: RefundWatch|null }` (transaction detail view with the receipt's line items)
- `PATCH /transactions/:id` `{ category?, applyToMerchant?: boolean, tags?: string[], note?: string|null, postedOn?, amount?, merchant?, direction?, accountId?: string|null }` (at least one) → `Transaction`. `postedOn`/`amount`/`merchant`/`direction`/`accountId` edit manual rows only (409 `not_manual`; same validation as POST). `applyToMerchant` upserts a category rule and recategorizes all of this user's unlocked transactions with that merchant (past and future). Tags are normalized (lowercase, `a-z0-9-_`, ≤ 30 chars, ≤ 10); notes ≤ 500 chars, empty clears.
- `POST /transactions` `{ postedOn, amount > 0, merchant, direction? = "debit", category?, accountId?: string|null, note?, tags? }` → 201 `Transaction` with `sourceKind: "manual"` (0005, "Add cash spend"). `accountId` null/omitted → the caller's **Cash** account (`institution: "cash", kind: "cash", label: "Cash"`, created on first use, not in net worth); otherwise one of the caller's accounts (404 if not). No `category` → the user's merchant rule, else the built-in map, else `other` (credits `income`); a given category is locked. 400 `invalid_date` (not a real day, before 2000, or more than a day after the user's today) / `merchant_required`. Writes recompute alerts and re-run receipt matching in the background.
  Manual rows count everywhere spend counts (dashboard, budgets, alerts, safe to spend, exports with `source = manual`) but: statement superseding never targets or uses them (only `alert` rows get superseded, only `statement`/`csv` rows cover them), their `manual:<uuid>` fingerprint never collides with a statement line, deleting a statement never deletes them (no `documentId`), and the duplicate-charge detector skips them (`lib/manualTxn.ts`).
  Pending bank rows (0012, `pending: true`): listed by `GET /transactions` in date order with the rest (also in household scope), but left out of EVERY spend view until they post: dashboard totals/categories/accounts/trend, budgets, safe to spend (shown there as its own `pending` line), savings tips, subscriptions/recurring, alerts, saving rules + streaks, digests, business/Schedule C + its exports, Ask SpendVault, receipt matching, `transactions.csv` and the tax CSV. The JSON export (`GET /me/export`) includes them with `pending: true`. Like any bank row their amount/date are read-only (409 `not_manual`); category/tags/note/business markers can be edited and carry over when the row posts (the same row is updated in place). Splits are refused while pending (409 `pending`: the amount can still change).
- `DELETE /transactions/:id` → 204, manual rows only (409 `not_manual`: delete the statement instead)
- `PUT /transactions/:id/splits` `{ parts: SplitPart[] }` → `{ parts }` (409 `pending` on a pending bank row). `SplitPart = { category, amount }`; 2–10 parts in ≥ 2 categories, each > 0, summing to the amount (±$0.01); `[]` clears. 400 `split_must_add_up` / `split_needs_2_to_10_parts` / `split_needs_2_categories` / `invalid_category` / `split_debits_only`. Splits feed `GET /dashboard` category views (byCategory, trend) like receipt item splits, and win over them; budgets and alerts keep whole transactions.
- `DELETE /transactions/:id/splits` → 204
- `GET /tags` → `{ items: Array<{ tag, count }> }` (the caller's tags, most used first)
- `GET /category-rules` → `{ items: Array<{ id, merchant, category, createdAt }> }` (merchant = lowercase normalized name)
- `POST /category-rules` `{ merchant, category, applyToPast = true }` → 201 `{ rule, updated: number }` (upsert; `applyToPast` recategorizes unlocked past transactions; future statements always use it)
- `DELETE /category-rules/:id` → 204 (past transactions keep their category)
- `GET /categories` → `{ items: Array<{ key, label, essential: boolean, spend: boolean }> }` (public)

## Dashboard
- `GET /dashboard?month=YYYY-MM&scope=me|household&member=all|<userId>` (default: the current month in the user's time zone, even before anything has posted; `availableMonths` = months with data, newest first, plus the current month at the top when the user has any data but none yet this month; `scope=household` combines members' transactions in the caller's base currency, account labels get the partner's first name, `recentAlerts` is empty and the planning fields below are null) →
  ```
  { month, currency, availableMonths: string[],
    totals: { spend, previousMonthSpend, avg3MonthSpend, income, txnCount },
    byCategory: Array<{ category, label, amount, previous: number, avg3: number, share: number }>,   // share 0..1, desc by amount
    byAccount: Array<{ accountId, label, amount }>,
    topMerchants: Array<{ merchant, category, amount, count }>,          // top 10
    daily: Array<{ date, amount }>,                                        // every day of the month
    trend: Array<{ month, spend }>,                                        // last 12 months, oldest first
    recentAlerts: Alert[],                                                 // up to 5, not dismissed
    receipts: { total, matched, unmatched, pendingExtraction,              // all-time receipt counts (prompts)
      itemized: { txnCount, amount,                                        // this month's transactions with a matched receipt whose items add up
        byCategory: Array<{ category, label, amount }> } },                // their spend by item category, desc; sums to amount
    scope: "me"|"household", members: Array<{ userId, displayName, isMe }>,   // [] outside a household view
    safeToSpend: SafeToSpend|null,                                         // current month, own view only
    budgets: { count, over, near, top: BudgetLine[] }|null,                // top 3 by progress
    netWorth: { netWorth, assets, liabilities, asOf: string|null }|null,   // null when nothing counts
    upcomingDues: CardDue[],                                               // unpaid cards due within 14 days (or overdue); [] in household view
    pending: { count, amount }|null }                                      // 0012: pending bank spend debits dated in the CURRENT month (base currency, own view); null in household view
  SafeToSpend = { month, basis: "budget"|"category_budgets"|"income", base, spent, pending, upcoming,
    upcomingItems: Array<{ merchant, amount, expectedOn }>, amount, daysLeft, perDay }
  ```
  Safe to spend = base − spent this month − pending bank charges (0012, same rows as `pending.amount`) − active recurring charges (subscriptions and bills) still expected this month. Base = the monthly budget, else the sum of category budgets, else average income of the last 3 complete months (needs income in ≥ 2 of them); none → null. `lib/insights/safeToSpend.ts`.

## Alerts (spikes)
- `GET /alerts?includeDismissed=false&limit=50` → `{ items: Alert[] }`
  `Alert = { id, kind: "category_spike"|"daily_spike"|"large_new_merchant"|"price_hike"|"fee"|"duplicate"|"new_subscription"|"over_budget"|"card_due"|"return_window"|"warranty"|"refund_missing"|"trial_converted"|"statement_ready"|"annual_fee_due", title, body, category: string|null, merchant: string|null, amount: number|null, baseline: number|null, periodStart: string|null, createdAt, dismissedAt: string|null }`
  `new_subscription`: a subscription-like recurring charge whose first charge is ≤ 75 days old, or a first-ever `subscriptions` debit ≤ 35 days old, with ≥ 30 days of history before it (once per merchant). `over_budget`: a category (or the overall monthly budget) over budget in this or last month (once per category per month). `fee`: the month's fees by type (late, interest, foreign transaction, annual, cash advance, ATM, over-limit, overdraft/returned payment).
  `annual_fee_due` (`insights/spikes.ts` `annualFeeDueAlerts`): an annual/membership fee (≥ $25 / ₹1,000) charged on an account whose one-year mark is 7–45 days away, with no newer annual fee on that account; dedupe `annual_fee_due:<account>:<expected YYYY-MM>`.
  `duplicate`: same merchant + amount on the same account within 2 days, not a recurring merchant, not alert-vs-statement (existing).
  Reminders (0003, `insights/cards.ts`, `receipts/returns.ts`, `insights/refunds.ts`, `insights/trials.ts`; the worker re-checks every user with something pending every 6 h, in their time zone):
  `card_due`: an unpaid card statement due in 2–5 days (stage 5) and again the day before/of (stage 1); dedupe `card_due:<account>:<dueDate>:<stage>`. Paid = card-payment credits on that card since the statement closed ≥ the minimum due (or the balance).
  `return_window`: a receipt ≥ $25 / ₹1,000 with non-grocery items whose (typical or custom) return window closes within 3 days and that isn't marked returned. `warranty`: a receipt's warranty end within 30 days.
  `refund_missing`: a purchase marked returned with no matching credit after 14 days. `trial_converted`: a ≤ $1 charge, then 7–31 days later a ≥ 5× (≥ $3) charge from the same merchant (full charge in the last 45 days; `data.cancelUrl` when known).
  `statement_ready`: a mail from a known bank sender with no statement file whose subject/body says the statement is ready/available/posted (`looksLikeStatementReady`) and that isn't a purchase alert. Created at ingest (`ignored: "statement_ready"`), dedupe `statement_ready:<institution>:<YYYY-MM>` (one per bank per month), `data: { institution, href: "/documents" }`. The Inbox shows it as "upload the PDF"; the daily digest emails it once.
  Every alert email goes through the daily alert digest (≤ 1/day, `alertEmails`); a stage-1 card reminder doesn't wait for the 20-hour gap.
- `POST /alerts/:id/dismiss` → 204
- `POST /alerts/recompute` → `{ created: number }` (runs the detector for the caller now; rate limited)

## Savings
- `GET /savings` →
  ```
  { estimatedMonthlySavings: number,
    subscriptions: Array<{ merchant, category, monthlyAmount, cadence: "monthly"|"yearly"|"weekly", lastChargedOn, occurrences, annualCost, priceChanged: boolean }>,
    fees: { totalLast12Months, items: Array<{ type: "late_fee"|"interest"|"forex"|"annual_fee"|"cash_advance"|"atm_fee"|"overlimit"|"overdraft"|"gst_on_fees"|"other", label, amount, count }> },
    duplicates: Array<{ merchant, amount, dates: string[], transactionIds: string[] }>,
    tips: Array<{ id, kind: "subscription"|"fee"|"category"|"card"|"duplicate"|"idle_cash", title, body, monthlySaving: number }> }   // sorted by monthlySaving desc
  ```
  `idle_cash` (USD only, at most one): linked accounts with `subtype = "checking"` (0010), counted in net worth, balance ≤ 14 days old. Spare = total − max(2 × average monthly spend over the last ≤ 3 complete months, $2,000), rounded down to $100; shown from $1,000. `monthlySaving` = spare × `IDLE_CASH_APY` (3.5%, an ASSUMED example rate the copy labels as such) / 12. No linked checking balance → no tip.

## Subscriptions
- `GET /subscriptions` →
  ```
  { currency, monthlyTotal, yearlyTotal,
    items: Array<{ merchant, category, cadence: "weekly"|"monthly"|"yearly", amount, monthlyAmount, annualCost,
      firstChargedOn, lastChargedOn, nextExpectedOn, occurrences, priceChanged: boolean, previousAmount: number|null, isNew: boolean,
      cancel: { name, url, note? }|null }> }   // official account/help page (insights/cancelLinks.ts); we never cancel for the user
  ```
  Active recurring charges (same merchant, regular interval, similar amount; `lib/insights/recurring.ts`) in subscription-like categories, biggest monthly cost first. `nextExpectedOn` = last charge + one cadence step (monthly keeps the day of month). `isNew` = first charge ≤ 75 days ago.

## Better deals (0007; every user route **404 unless `DEALS_ENABLED=on`**, default off)
Free feature (`deals` is `plan: "free"` in `lib/plan.ts`: it earns from partner commissions, not the user). Bills come from `lib/deals/bills.ts` (merchant rules + amounts on recurring charges; metered energy/gas via a ≥2-month fallback), offers from `deal_offers`, matching in `lib/deals/match.ts`. Ranked by the user's monthly savings only (never commission). Insurance is detected but never matched in v1 (licensing; see the idea file).
- `GET /deals` →
  ```
  { currency, zip: string|null, minMonthlySavings, labels: Record<BillCategory,string>, hidden: boolean,
    bills: Array<{ category: "internet"|"mobile"|"energy"|"gas"|"insurance"|"streaming", provider, merchant, monthlyCost,
      confidence /*0..1*/, kind: "auto"|"home"|"renters"|null, lastChargedOn, occurrences, matchable: boolean,
      deals: Array<{ offerId, provider, plan, monthlyPrice, monthlySavings, yearlySavings, priceAsOf, notes, nationwide, sponsored,
        goPath /* "/go/deal/<offerId>?t=<opaque token>" */ }> /* ≤3, savings ≥ DEALS_MIN_MONTHLY_SAVINGS (default 5) */ }>,
    totals: { monthly, yearly, billsWithDeals } }   // best deal per bill
  ```
  `hidden: true` (user turned deals off: `PATCH /me { dealsHidden: true }`) → `bills: []`. No ZIP (`dealsZip`) → nationwide offers only; offer `zips` entries are 5-digit ZIPs or 3-digit prefixes. Offers from the user's current provider are never shown.
- `POST /deals/:offerId/dismiss` → 204 (404 unknown offer) · `DELETE /deals/dismissals` → 204 (show dismissed offers again)
- `GET /go/deal/:offerId?t=` (no bearer: a plain browser navigation) → **302** to the offer's `affiliate_url` (`{click_id}` replaced by a random click id, the only id a partner sees) or its plain `provider_url`; `Referrer-Policy: no-referrer`, `Cache-Control: no-store`. A valid `t` (AES-GCM with DATA_KEY: user + offer + 7-day expiry, `lib/deals/clickToken.ts`) logs one `deal_clicks` row (click id, offer, user, time); missing/forged `t` still redirects but isn't counted. Unknown/inactive offer → 404.
- Ops catalog (Bearer `DEALS_ADMIN_TOKEN`; 503 if unset, 401 if wrong; works with the flag off so offers can be prepared):
  `GET /ops/deals/offers` → `{ enabled, items: Offer[] }` · `PUT /ops/deals/offers` (upsert by `slug`) body `{ slug, category, provider, plan, monthlyPrice, currency?="USD", zips?: string[]|null, providerUrl (https), affiliateUrl?: https|null, network?: "impact"|"awin"|"cj"|"direct"|"none", disclosure?=true, active?=true, priceAsOf, notes? }` (strict) → `Offer`.

## Budgets
`BudgetLine = { category, label, budget, spent, remaining, progress, status: "ok"|"near"|"over", rolledOver, available, rollover: Rollover }` (near ≥ 80%; spent uses the dashboard rules; `available = budget + rolledOver` and `remaining`/`progress`/`status` measure against it)
`Rollover = { unspent: boolean, overspend: boolean, since: "YYYY-MM"|null }`
- `GET /budgets?month=YYYY-MM` (default current) →
  `{ month, currency, monthlyBudget: number|null, totals: { budgeted, spent, spentInBudgeted }, items: BudgetLine[], overall: { rolledOver, available: number|null, remaining: number|null, status: "ok"|"near"|"over"|null, rollover: Rollover }, currentMonth, suggestions: Array<{ category, label, suggested, average }> }`
  Rollover (0005, `insights/budgets.ts`): from `since` (the user's month when it was switched on; carry 0 that month), each month's leftover = budget + carry − real spend; a positive leftover carries when `unspent` is on, a negative one when `overspend` is on, otherwise the carry resets to 0. At most the last 12 months count; today's budget amount is used for every month. Over-budget alerts use `available`.
  Suggestions: average of the last 3 complete months with data, rounded up ($5/$25/$100, ₹50/₹500/₹1,000), for spend categories without a budget averaging ≥ $5 / ₹200 (fees excluded).
- `PUT /budgets/:category` `{ amount }` → the `GET /budgets` body for the current month (400 `invalid_category` for unknown or NON_SPEND categories)
- `DELETE /budgets/:category` → 204
- `PUT /budgets/:category/rollover` `{ unspent: boolean, overspend: boolean }` → the `GET /budgets` body (404 without that budget). Switching on from fully off sets `since` to the current month in the user's time zone; staying on keeps it; both off clears it.
- `PUT /budgets-total` `{ amount: number|null }` → the `GET /budgets` body (overall monthly budget; 0/null clears)
- `PUT /budgets-total/rollover` `{ unspent, overspend }` → the `GET /budgets` body (same rules, for the overall monthly budget)
  Budget writes recompute alerts in the background.

## Net worth
- `GET /net-worth` →
  ```
  { currency, netWorth, assets, liabilities, hasData, asOf: string|null,
    accounts: Array<{ accountId, label, kind, currency, includeInNetWorth, balance: number|null, asOf: string|null, side: "asset"|"liability"|null, counted: boolean, source: "statement"|"linked"|null, balanceAt: string|null }>,
    items: NetWorthItem[] }
  NetWorthItem = { id, kind: "asset"|"liability", type: "cash"|"investment"|"retirement"|"property"|"vehicle"|"loan"|"mortgage"|"credit_card"|"other", name, amount, updatedAt }
  ```
  Account balance = the NEWER of (a) the closing balance of its latest parsed statement (dated by period end) and (b) its linked balance (0009, dated by `balance_as_of`; same day → linked); `source` says which, `balanceAt` = the linked ISO time. Card = liability (a linked card balance flips sign: Stripe's −86.46 → owes 86.46), bank + investment = asset; only base-currency accounts with `includeInNetWorth`. `asOf` = the oldest balance date used (YYYY-MM-DD). Pure rule: `insights/networth.ts` `pickBalance`.
- `POST /net-worth/items` `{ kind, type, name, amount ≥ 0 }` → 201 `NetWorthItem`
- `PATCH /net-worth/items/:id` (any of those fields) → `NetWorthItem`
- `DELETE /net-worth/items/:id` → 204

## Cards (0003)
`CardDue = { accountId, label, currency, documentId, statementBalance: number|null, minimumDue: number|null, dueDate: string|null, daysUntilDue: number|null, creditLimit: number|null, utilization: number|null, paidSinceStatement, status: "paid"|"overdue"|"due_soon"|"upcoming"|"nothing_due"|"unknown" }`
- `GET /cards` → `{ items: CardDue[] }` — each credit card's latest parsed statement (due date, minimum due, statement balance and credit limit come from the rules parser or Claude extraction; a limit printed on an older statement is reused). `utilization` = balance / limit. Sorted overdue, then soonest due. `due_soon` = ≤ 5 days.

## Refunds (0003)
`RefundWatch = { id, transactionId: string|null, receiptId: string|null, merchant, amount, currency, returnedOn, status: "waiting"|"overdue"|"refunded"|"closed", refundTransactionId: string|null, refundedOn: string|null, refundAmount: number|null, createdAt }`
A watch is matched to a credit from the same merchant (fuzzy), same currency, 2 days before to 60 days after `returnedOn`, amount 50%–100% (+ tolerance) of the expected refund; one credit per watch. `overdue` after 14 days.
- `GET /refunds` → `{ items: RefundWatch[] }` (newest first; re-matches open watches first)
- `POST /refunds` `{ transactionId?, receiptId?, returnedOn? (default today), amount? (default the purchase/receipt total) }` → 201 `RefundWatch` ("I returned this"); 409 `already_returned`; 400 `refund_debits_only` / `amount_required`
- `POST /refunds/:id/close` → `RefundWatch` (stop waiting; `status: "closed"`)
- `DELETE /refunds/:id` → 204 (undo "returned")

## Savings goals (0003)
`Goal = { id, name, emoji: string|null, template: GoalTemplate|null, targetAmount, targetDate: string|null, currency, shared: boolean, createdAt, perWeekNeeded: number|null, onTrack: boolean|null, account: GoalAccount|null, progress: { saved, remaining, progress (0..1), monthsLeft: number|null, monthlyNeeded: number|null, recentMonthlyPace, status: "done"|"on_track"|"behind"|"overdue"|"no_date" }, contributions: Array<{ id, amount, contributedOn, note, source: "rules"|"detected"|"member"|null, contributor: { userId: string|null, displayName }|null, createdAt }> }`
`GoalAccount = { label, institutionKey: string|null, url: string|null, linkedAccountId: string|null, since }` (0014): where the user keeps this goal's money, at most one per goal. `label` = 1..60 characters (trimmed); `institutionKey` ≤ 40 characters (a `lib/institutions.ts` key or the user's own short name; free text, not checked against the registry); `url` = an `https://` URL (≤ 300, no user/password part; anything else → 400 `invalid_url`), shown as a link, never fetched by us; `linkedAccountId` = one of the caller's `accounts` (another user's or unknown id → 404; deleting that account later sets it to null). `since` = the user's today when the account was first set or when `linkedAccountId` changed (detected moves only look at rows on/after it). Recording it never moves money.
`GoalTemplate = "emergency"|"vacation"|"holidays"|"car"|"home"|"other"` (0013; a label for the UI, no behaviour). `emoji` = ≤ 8 characters (code points), trimmed; "" → null.
monthsLeft counts the current month; monthlyNeeded = remaining / monthsLeft; on track = average of the last 3 months' contributions ≥ monthlyNeeded (`insights/goals.ts`). Manual contributions only (negative = withdrawal).
Weekly pace (0013, `insights/goals.ts` `weeklyPace`): weeksLeft = ceil((days from today to targetDate, both included) / 7). `perWeekNeeded` = remaining / weeksLeft, rounded to cents; null without a targetDate, when the goal is done, or when the target date has passed. `onTrack` = (Σ contributions dated in the last 56 days, today included) / 8 ≥ perWeekNeeded; true when done, false when the target date has passed and it isn't done, null without a targetDate.
- `GET /goals` → `{ currency, items: Goal[] }`
- `POST /goals` `{ name, targetAmount > 0, targetDate?: string|null, startingAmount?, emoji?: string|null, template?: GoalTemplate|null, account?: GoalAccountInput|null }` → 201 `Goal` (max 20 goals; 400 `too_many_goals`)
- `PATCH /goals/:id` `{ name?, targetAmount?, targetDate?, emoji?: string|null, template?: GoalTemplate|null, account?: GoalAccountInput|null, shared?: boolean }` → `Goal` (`account` left out = unchanged; `null` = removed; an object replaces the whole account. `shared: true` needs the caller to be in a household: 400 `not_in_household`; see "Shared goals" under Household, 0015)
  `GoalAccountInput = { label, institutionKey?: string|null, url?: string|null, linkedAccountId?: string|null }` (0014; validated as in `GoalAccount`)
- `DELETE /goals/:id` → 204
- `POST /goals/:id/contributions` `{ amount ≠ 0, contributedOn?, note? }` → 201 `Goal`
- `DELETE /goals/:id/contributions/:cid` → `Goal`

Contributions also carry `source: "rules"|"detected"|"member"|null` ("rules" = recorded by `POST /saving-rules/settle`, 0011; "detected" = a detected move the user confirmed, `POST /saving-rules/detected-moves/:moveId/confirm`, 0014; "member" = added by a household member to a shared goal, 0015, with `contributor` = that member; `contributor` is null otherwise, and once that account is deleted it reads `{ userId: null, displayName: "Former member" }`). The owner can delete a member's contribution with `DELETE /goals/:id/contributions/:cid`; the member can't.

## Saving rules (0011)
Rules that turn the user's own spending into saving. **SpendVault never moves money**: the app keeps a tally ("you owe your goal $X"), the user moves the money in their own bank and taps "I moved it" (settle), which records an ordinary goal contribution marked `source: "rules"`. Free feature (not in `FEATURE_PLANS`); works for statement, CSV, manual and bank-linked rows alike. Pure math in `insights/savingRules.ts`.
`SavingRule = { id, goalId, kind: SavingRuleKind, match: string|null, category: string|null, minAmount: number|null, amount, cadence: "week"|"biweek"|"month"|null, roundTo: 1|2|5|10|50|100|null, reverse: boolean, baseline: number|null, maxPerDay: number|null, active, startsOn, createdAt, stats: { hitsThisWeek, earnedThisWeek, hits, earned } }`
`SavingRuleKind = "per_purchase"|"payday"|"schedule"|"round_up"|"challenge_52"|"percent_of_purchase"|"spend_less"|"cancelled_subscription"|"refund"|"habit"` (`schedule`..`refund` are 0013, `habit` is 0014). Fields a kind doesn't use are null (`reverse` false); `amount` is 0 for `round_up` and `spend_less`; `maxPerDay` is set only for `habit`.
Amounts below are in the user's base currency. Limits per currency live in ONE table, `RULE_LIMITS` in `insights/savingRules.ts` (`ruleLimits(currency)`; any currency other than INR uses the USD row):

| limit | USD | INR |
|---|---|---|
| `per_purchase`, `schedule`, `cancelled_subscription` amount | 0.01..10,000 | 0.01..500,000 |
| `challenge_52` step | 0.01..100 | 0.01..5,000 |
| `habit` amount | 0.01..100 | 0.01..5,000 |
| `spend_less` baseline | 0..1,000,000 | 0..50,000,000 |
| `payday` default minimum | 200 | 10,000 |
| `round_up` `roundTo` | 1, 2, 5 | 10, 50, 100 |

Percent fields (`payday`, `percent_of_purchase`, `refund`) are the same everywhere.
- `per_purchase`: every spend debit (not superseded, not `NON_SPEND`) whose merchant contains `match` (case-insensitive) and/or whose category = `category` (at least one is required; both → both must match), and amount ≥ `minAmount` when set → `amount` (per-currency range, table above) per hit.
- `payday`: every income credit (attributed refunds excluded, same as `incomeTxns`) ≥ `minAmount` (default: the currency's payday minimum, table above) → `amount` percent (1..50) of it, rounded to cents.
- `percent_of_purchase` (0013): the same matching as `per_purchase` (`match`/`category`/`minAmount`) → `amount` percent (0.1..50) of the purchase, rounded to cents (a hit that rounds to 0 is no hit).
- `round_up` (0013): every spend debit → the gap up to the next multiple of `roundTo` (USD 1, 2 or 5; INR 10, 50 or 100, 0014; e.g. $3.40 → $0.60 with 1, $1.60 with 5; ₹243 → ₹7 with 10, ₹57 with 100). An exact multiple earns nothing (no hit). `roundTo` is checked against the base currency on create and when a PATCH sends it (400 `invalid_round_to`); a stored value the PATCH doesn't touch is kept.
- `refund` (0013): every credit categorized `income` that is a refund or cashback: an attributed refund (same merchant has spend debits, as in `spendEntries`) or whose merchant/description says refund, reversal, return or cashback; ≥ `minAmount` when set → `amount` percent (1..100; 100 = all of it), rounded to cents.
- `schedule` (0013): `amount` (per-currency range) on `startsOn` and then every `cadence` (`week` = +7 days, `biweek` = +14, `month` = the same day of each later month, clamped to the month's last day), up to today.
- `challenge_52` (0013): week n (1..52) earns n × `amount` (the step, default 1, per-currency range; so $1 → $52), or (53 − n) × step when `reverse`. Week n is dated `startsOn` + 7(n − 1); nothing after week 52.
- `spend_less` (0013): spending matched like `per_purchase` (`match` and/or `category`, at least one; spend debits only) per `cadence` period (`week` = Mon–Sun, `month` = calendar month). Each COMPLETED period (ends before today) that starts on/after `startsOn` earns max(0, baseline − actual), rounded to cents, dated the period's last day (0 → no hit). `baseline` = the user's amount (per-currency range), or when null the average matched spend of the 3 full periods that end before `startsOn` (no base-currency transaction dated before `startsOn` at all → no baseline → no hits). So a rule made mid-period starts counting with the next full period.
- `cancelled_subscription` (0013): `match` = the subscription's merchant (as `GET /subscriptions` shows it; required). The subscription is found with the existing recurring detection (`insights/recurring.ts` `detectRecurring` over base-currency spend debits from 400 days before `startsOn`; merchant equal to `match` case-insensitively, else containing it). It has "stopped" once its next expected charge (`nextExpectedOn` after its latest charge) is 7+ days past with no new charge. Then `amount` (its monthly amount: default = the detected `monthlyAmount`, per-currency range) counts on that expected date and on the same day of each later month, dated on/after `startsOn` and at least 7 days before today. A new charge from the merchant moves the start forward (it didn't stop, so the earlier hits drop). No detected subscription → no hits. Detection can't tell a cancellation from a missing statement: a gap in uploads looks like a stop.
- `habit` (0014): "`amount` each time I tap 'I did it'". Each habit log (`POST /saving-rules/:id/log`) earns `amount` (per-currency range), dated the log's date. `maxPerDay` (1..10, default 1) caps logs per rule per date. Deleting a log drops what it earned.
- Only transactions on/after `startsOn` (the user's "today" when the rule was created) and in the user's base currency count; synthetic hits (`schedule`, `challenge_52`, `spend_less`, `cancelled_subscription`, `habit`) are dated on/after `startsOn` and not after today. Today, the week (Monday..today) and every date check use the user's time zone (`users.timezone`, else INR → Asia/Kolkata, else America/New_York). Paused rules (`active: false`) still count, as before.
- Owed per goal = Σ earned by that goal's rules (active or paused) − Σ that goal's `source = "rules"` and `source = "detected"` contributions dated on/after the earliest `startsOn` among its rules; floored at 0. Deleting a rule drops what it earned.
- Streak = consecutive days ending at min(yesterday, newest transaction date) with no discretionary spend debit; discretionary = a spend debit whose category is not essential (`CATEGORIES[*].essential`) and not `subscriptions`/`fees_charges` (automatic bills, not choices). Days before the first transaction in the last 90 days don't count. `best90` = longest such run in the last 90 days. `through` = the last day counted (null with no data). Every day of a frozen week (below) counts as discretionary-free, for `current` and `best90`.
- Streak freeze (0013): one per calendar month (the user's month). `freezesLeft` = 1 when none was used this month, else 0. A freeze covers one Monday–Sunday week; `frozenWeeks` = the Mondays of the frozen weeks in the last 90 days, newest first.
- `GET /saving-rules` → `{ currency, rules: SavingRule[], owedByGoal: Array<{ goalId, owed }>, streak: { current, best90, through: string|null, freezesLeft: 0|1, frozenWeeks: string[] } }` (owedByGoal lists every goal that has rules)
- `POST /saving-rules` `{ goalId, kind, match?, category?, minAmount?, amount?, cadence?, roundTo?, reverse?, baseline?, maxPerDay? }` → 201 same body as GET (max 10 rules; 400 `too_many_rules`; other user's goal → 404). Per kind: `per_purchase` / `percent_of_purchase` / `spend_less` need `match` or `category` (400 `match_or_category_required`); `cancelled_subscription` needs `match` (400 `match_required`) and a detected subscription (400 `subscription_not_found`); `schedule` needs `cadence` week|biweek|month and `spend_less` week|month (400 `invalid_cadence`); `round_up` needs one of the currency's `roundTo` values (400 `invalid_round_to`); `baseline` in the currency's range (400 `invalid_baseline`); `habit` needs `amount` and takes `maxPerDay` 1..10 (default 1; 400 `invalid_max_per_day`); an amount outside the kind's range → 400 `invalid_amount` (`amount` may be left out for `round_up`, `spend_less`, `challenge_52` (step 1) and `cancelled_subscription` (detected monthly amount)); `category` must be a spend category (400 `invalid_rule_category`). Fields a kind doesn't use are ignored and stored as null.
- `PATCH /saving-rules/:id` `{ active?, amount?, minAmount?: number|null, match?: string|null, category?: string|null, cadence?, roundTo?, reverse?, baseline?: number|null, maxPerDay? }` → same body as GET (kind and goal are fixed; the same per-kind checks run on the merged rule)
- `DELETE /saving-rules/:id` → 204
- `GET /saving-rules/hits?from=YYYY-MM-DD&to=YYYY-MM-DD` (default `to` = today, `from` = `to` − 90 days; `from` > `to` or > 400 days → 400 `invalid_range`) → `{ currency, from, to, items: RuleHit[] }`: every hit dated in the window for one of the caller's rules (active or paused); newest first. A transaction can appear once per rule it hits. Same matching as the stats (`insights/savingRules.ts` `ruleHits`, the single source); PennyVault's Activity page reads this instead of copying the rules.
  `RuleHit = { hitId, kind: SavingRuleKind, transactionId: string|null, ruleId, goalId, amount, postedOn, merchant: string|null, txnAmount: number|null }`. `amount` = what it earned. Transaction hits (`per_purchase`, `payday`, `percent_of_purchase`, `round_up`, `refund`): `hitId` = `<transactionId>:<ruleId>`, `merchant`/`txnAmount` = the transaction's. Synthetic hits (`schedule`, `challenge_52`, `spend_less`, `cancelled_subscription`): `transactionId`, `merchant`, `txnAmount` are null and `hitId` = `<ruleId>:<postedOn>` (stable: one per rule per date). `habit` hits (0014) are synthetic too, with `hitId` = `<ruleId>:<logId>` (several per date are possible; `logId` is what `DELETE /saving-rules/:id/log/:logId` takes).
- `POST /saving-rules/:id/log` `{ date?: YYYY-MM-DD }` (0014) → 201 same body as GET plus `log: { id, ruleId, date, createdAt }`. `date` defaults to the user's today; it must be ≤ today and ≥ the rule's `startsOn` (400 `invalid_date`). At most `maxPerDay` logs per rule per date (400 `daily_cap`; the rule row is locked, so a double tap can't pass the cap). Not a `habit` rule → 400 `not_habit`; other user's rule → 404. Paused rules can be logged too (paused rules still count).
- `DELETE /saving-rules/:id/log/:logId` (0014) → 204; another user's rule or log, or a log of another rule → 404.
- `POST /saving-rules/settle` `{ goalId }` → same body as GET after recording the owed amount as a contribution (`note: "From saving rules"`, `source: "rules"`, dated today); 400 `nothing_owed` when owed ≤ 0; other user's goal → 404
- Detected moves (0014). Read-only detection: **nothing is recorded until the user confirms, and SpendVault never initiates or moves anything**. For every goal with an `account`, over the caller's posted (`pending = false`), non-superseded, base-currency rows dated on/after the account's `since` and not after today:
  (a) **pair**: a debit on one of the caller's bank accounts (`accounts.kind = 'bank'`, linked or from statements; never the goal account itself) plus a credit on the goal account's `linkedAccountId` with the same amount (±0.01) dated within ±3 days. Each row is used once: debits oldest first, each takes the closest-dated unused credit (ties → lower id).
  (b) **mention**: only when the goal account has NO transactions of its own (no `linkedAccountId`, or that account has no posted rows at all): a `transfers`-category debit (not on the goal account) whose merchant or description contains the account's `label`, its `institutionKey`, or that institution's name from `lib/institutions.ts` (case-insensitive; terms shorter than 3 characters are ignored).
  A row used by a decided (confirmed or dismissed) move, or by an earlier candidate (goals in creation order, (a) before (b)), is never used again. `moveId` = the first 24 hex characters of SHA-256 of `<goalId>|<sorted transaction ids joined by ",">` (stable while those rows exist).
- `GET /saving-rules/detected-moves` → `{ currency, items: DetectedMove[] }`: undecided candidates only, newest first. `DetectedMove = { moveId, goalId, amount, date, fromAccountId, toAccountId: string|null, transactionIds: string[] }`: `amount`/`date`/`fromAccountId` = the debit's; `toAccountId` = the credit's account for (a), null for (b); `transactionIds` = [debit, credit] for (a), [debit] for (b).
- `POST /saving-rules/detected-moves/:moveId/confirm` (no body) → same body as GET `/saving-rules` after recording a goal contribution of the move's `amount` with `source: "detected"`, `note: "Detected move"`, dated the move's `date` (goal row locked, like settle). It lowers owed exactly like a `rules` contribution. 409 `already_decided` when the move was confirmed or dismissed before; 404 when it isn't one of the caller's current candidates.
- `POST /saving-rules/detected-moves/:moveId/dismiss` (no body) → 204 after storing the dismissal (no contribution). 409 `already_decided`; 404 as above.
- `POST /saving-rules/streak/freeze` (no body) → same body as GET after using this month's freeze (0013). It covers the most recent week (Mon–Sun, last 90 days, up to yesterday) that has a discretionary spend day and isn't frozen yet, else the current week. 400 `no_freezes_left` when this month's freeze is used; 400 `already_frozen` when that week is already frozen.
- Weekly/monthly digest: one extra line "You owe your goals $X from your saving rules" (link `/goals`) when the total owed > 0. `$X` here and in the nudge below is formatted in the user's base currency (`formatMoney`: `$1,234`, `₹1,23,456`).

### PennyVault weekly nudge (0013)
Opt-in email (`pennyvaultNudge`, default false, `PATCH /me`). Free (not Plus-gated). Sent by the worker's hourly sweep on Sunday from 5pm in the user's time zone, at most once per week: `users.last_pennyvault_nudge` holds the week's Monday and is claimed before sending (the same claim as the digests). The amount = Σ `stats.earnedThisWeek` over the user's rules (Monday..Sunday: the same hits as `GET /saving-rules`); nothing is sent when it is ≤ 0 (the week stays claimed). Copy: "Your saving rules add up to $X this week. Move it to your goal account when you're ready.", link https://pennyvault.3pandalabs.com/app, plus a turn-off link. SpendVault never moves the money.
- `GET /pennyvault-nudge/off?t=<token>` (no auth; the link in the email) → 200 `text/html` "turned off" page after setting `pennyvaultNudge = false`; a bad/forged token → 400 `text/html`. `POST` the same URL does the same (one-click). `t` = AES-GCM of the user id with `DATA_KEY` (base64url, no expiry), so the URL never shows the id. The link is built on `API_ORIGIN` (default `https://api.spendvault.3pandalabs.com`).

## Web push (0015, PennyVault)
On only when `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` and `VAPID_SUBJECT` are all set (`Me.features.push`); otherwise every route below → 404 and nothing is sent. Web Push = RFC 8291 `aes128gcm` payload encryption + RFC 8292 VAPID (ES256 JWT, 12 h), node crypto only (`lib/push/webPush.ts`). A subscription the push service answers 404/410 for is deleted.
- `GET /push/vapid-public-key` (no auth) → `{ publicKey }` (base64url, the uncompressed P-256 point the browser's `applicationServerKey` wants)
- `POST /push/subscriptions` `{ endpoint (https URL ≤ 1000 on a known push service: fcm.googleapis.com, android.googleapis.com, *.push.services.mozilla.com, *.push.apple.com, *.notify.windows.com; anything else → 400, no SSRF), keys: { p256dh (base64url, 65-byte P-256 point), auth (base64url, 16 bytes) }, expirationTime?: number|null (ignored; `PushSubscription.toJSON()` sends it) }` → 201 `{ ok: true }` (upsert by endpoint: a browser that was subscribed by another account moves to the caller; ≤ 10 per user, the oldest is dropped; bad keys → 400 `invalid_subscription`)
- `DELETE /push/subscriptions` `{ endpoint }` → 204 (the caller's subscription only; anyone else's or unknown → 404)

Sends (opt-in: `PATCH /me { pennyvaultPush: true }`, default false; needs ≥ 1 subscription), from the worker's hourly sweep. Payload = JSON `{ title, body, url: "https://pennyvault.3pandalabs.com/app", tag }`, encrypted to the browser. Logs ids and counts only.
- Weekly total: the same moment and amount as the PennyVault weekly nudge email (Sunday from 5pm local, Σ `earnedThisWeek`, nothing when ≤ 0), with its own claim column `users.last_push_weekly` (the week's Monday, claimed before sending). Body: "Your saving rules add up to $X this week. Move it to your goal account when you're ready."
- Streak at risk: from 6pm local, when the no-spend streak (`GET /saving-rules` `streak.current`) is ≥ 3 and no discretionary spend debit dated today has shown up yet (today can still keep it going). At most once per day: `users.last_push_streak` = today's date, claimed before sending. Body: "Your N-day no-spend streak is still going. Keep tonight spend-free to keep it."

## Friend challenges (0015, PennyVault, opt-in)
A small, time-boxed challenge between friends. Others only ever see a member's display name, an integer percent (0–100) and done/not done: never dollars, merchants, categories, rules or goal names. Progress is computed server-side from each member's OWN data. Free.
`ChallengeKind = "no_spend_days"|"rule_hits"|"goal_percent"`
- `no_spend_days`: days in [startsOn, min(endsOn, through)] with no discretionary spend debit (the no-spend streak's definition; `through` = min(yesterday, newest transaction date); frozen weeks count as spend-free). `target` 1..the challenge's length in days.
- `rule_hits`: the member's saving-rule hits (`ruleHits`, the single matcher) dated in [startsOn, endsOn]. `target` 1..1000.
- `goal_percent`: the member's chosen goal's progress (saved / target, %). `target` 1..100 (percent of the goal). Each member picks one of their OWN goals (`goalId` on create / join); a deleted goal → 0.
percent = min(100, floor(100 × value / target)); `done` = value ≥ target.
`Challenge = { id, name, kind, target, startsOn, endsOn, isOwner: boolean, status: "upcoming"|"active"|"ended", members: Array<{ memberId, displayName, isMe, isOwner, percent: number, done: boolean }>, invitedCount: number, invites: Array<{ memberId, email }>|null, createdAt }` (`members` = joined only; `invites` = pending invite emails, owner only, else null)
- `POST /challenges` `{ name (1–60), kind, target, startsOn?: date (default today; today..today+30), endsOn: date (≥ startsOn, ≤ startsOn + 90 days), emails: string[] (0–10, not the caller's own), goalId?: uuid (required for goal_percent, the caller's own goal) }` → 201 `Challenge`. Invite emails go out through `lib/mailer.ts` with a join link `https://pennyvault.3pandalabs.com/challenges/join?t=<token>` (token random, stored as sha256; valid until endsOn). The email names the inviter, the challenge kind and dates (not the free-text name): no amounts. ≤ 20 invite emails per user per 24 h (429 `invite_limit_reached`); ≤ 10 challenges owned (400 `too_many_challenges`); 400 `invalid_target` / `invalid_dates` / `goal_required` / `cannot_invite_self`; another user's goal → 404.
- `POST /challenges/join` `{ token, goalId?: uuid }` → `Challenge` (explicit; the signed-in user's email must equal the invited one: 409 `wrong_account`; unknown/used/ended → 400 `invalid_or_expired_token`; goal_percent needs the caller's own `goalId` → 400 `goal_required`, someone else's → 404; already a member → 409 `already_member`)
- `GET /challenges` → `{ items: Challenge[] }` (challenges the caller joined or owns, newest first)
- `GET /challenges/:id` → `Challenge` (joined members only; anyone else → 404)
- `POST /challenges/:id/leave` → 204 (deletes the caller's member row, so their progress is gone from the challenge; the owner can't leave: 400 `owner_must_delete`; not a member → 404)
- `DELETE /challenges/:id` → 204 (owner only; deletes the challenge and every member row; anyone else → 404)

## Habit coach (0015, PennyVault)
Short habit and behaviour tips about the caller's OWN saving rules, streak and goals. Same model and client as Ask (`ANTHROPIC_MODEL`, `lib/ask/*`), with its own fixed read-only tools (`coach_rules`, `coach_streak`, `coach_goals`, `coach_hits_summary`; Zod `.strict()`, bound to the caller server-side, no merchants). The system prompt refuses products, banks or other institutions, securities, investing, crypto, loans, taxes and any "you can afford" / "you should spend" amount; a refusal (a server-side pre-check, the model's refusal marker, a model refusal stop, or a forbidden word in the answer) returns the fixed redirect "I can only help with your saving habits: your rules, your streak and your goals. Try asking how to keep your streak going or reach a goal sooner." Free; 10 questions / user / rolling 24 h, separate from Ask (`ask_usage.feature = 'coach'`, tokens only, never text).
- `POST /coach` `{ question (2–500 chars) }` → `{ answer, refused: boolean, usage: { used, limit } }`. 503 `llm_unavailable` without `ANTHROPIC_API_KEY`; 429 `coach_limit_reached`; 502 `coach_failed`. A pre-check refusal doesn't call the model and doesn't count.

## Ask SpendVault (0003)
Claude (`ANTHROPIC_MODEL`) answers questions about the caller's OWN data via a short tool loop (`lib/ask/*`). The tools are fixed and parameterized (`spending_summary`, `find_transactions`, `receipt_items`, `subscriptions`, `card_dues`, `budgets`, `savings_goals`), every read is bound to the caller's user id server-side (`ask/db.ts`), inputs are Zod-validated (unknown fields rejected, ranges ≤ 3 years, ≤ 25 rows). No free SQL, no household or other users' data. Aggregated tool results (totals, merchants, dates, amounts) are sent to Anthropic; we store only token usage (`ask_usage`), never the question or answer.
- `GET /ask/usage` → `{ available: boolean, used, limit }` (rolling 24 h; Ask questions only: since 0015 coach questions are counted separately)
- `POST /ask` `{ question (2–500 chars), history?: Array<{ role: "user"|"assistant", text }> (last 6 used) }` → `{ answer, toolsUsed: string[], usage: { used, limit } }`. 503 `llm_unavailable` without `ANTHROPIC_API_KEY`; 429 `ask_limit_reached` after 20 questions in 24 h; 502 `ask_failed`.

## Digests (0003)
Weekly (last Mon–Sun, opt-in, `digestWeekly`) and monthly (last calendar month, on by default, `digestMonthly`) summary emails: spend vs the previous period, top 3 categories, new subscriptions, card payments due in the next 14 days, alert count. Sent from 8am in the user's time zone, one per user per period (`users.last_weekly_digest` / `last_monthly_digest` claim the period before sending); periods with no transactions send nothing. `insights/periodDigest.ts`.

## Household (couples; 404 on every route when HOUSEHOLD_ENABLED=false)
Members read each other's transactions in combined views (`GET /dashboard`/`GET /transactions` with `scope=household`). Everything else (documents, receipts, alerts, budgets, net worth, settings) stays personal. At most 4 members + pending invites; one household per user.
`Household = { id, name, role: "owner"|"member", members: Array<{ userId, displayName, email, role, joinedAt, isMe }>, invites: Array<{ id, email, expiresAt, createdAt }> }`
- `GET /household` → `{ household: Household|null }`
- `POST /household/invites` `{ email }` → 201 `{ emailed: boolean, household: Household }` (creates the caller's household on first invite; emails a 7-day link `WEB_ORIGIN/household/join?token=…`, token stored as sha256; re-inviting an address replaces its link; 409 `already_member`/`household_full`; 400 `cannot_invite_self`; 10/hour)
- `DELETE /household/invites/:id` → 204
- `GET /household/join?token=` → `{ valid, code: null|"invalid_or_expired_token"|"wrong_account"|"already_in_household", householdName, invitedBy, email }`
- `POST /household/join` `{ token }` → `{ household }` (the signed-in user's email must equal the invited one; 400 `invalid_or_expired_token`; 409 `wrong_account`/`already_in_household`)
- `DELETE /household/members/me` → 204 (leave; the last member leaving deletes the household; ownership passes to the oldest member). 0015: the leaver's goals go back to `shared: false`, and they lose access to the others' shared goals at once (every shared-goal read checks CURRENT membership).

### Shared goals (0015, opt-in)
A goal owner can share one of their goals with their household (`PATCH /goals/:id { shared: true }`, owner only; other users' goals → 404). Members see ONLY the goal's name, emoji, target, target date, progress and contributions (amount, date, which member): never the owner's saving rules, transactions, notes or anything else. Access = the goal is `shared` AND its owner and the caller are in the same household right now (and `HOUSEHOLD_ENABLED`); otherwise 404. Uses the existing household membership + join flow; there is no separate invite.
`HouseholdGoal = { id, owner: { userId, displayName, isMe }, name, emoji: string|null, targetAmount, targetDate: string|null, currency, progress: Goal["progress"], contributions: Array<{ id, amount, contributedOn, member: { userId, displayName }|null }> }` (`member` = who added it: the owner for their own contributions, else the contributing member; null for a deleted account; newest first, ≤ 50)
- `GET /household/goals` → `{ items: HouseholdGoal[] }` (every shared goal in the caller's household, the caller's own included; `{ items: [] }` outside a household)
- `POST /household/goals/:id/contributions` `{ amount (> 0, ≤ 1,000,000), date?: YYYY-MM-DD (default today, not in the future), note?: string ≤ 120 }` → 201 `HouseholdGoal`. Recorded on the owner's goal with `source = "member"` and `contributor_id` = the caller (on the caller's own goal it is an ordinary contribution, `source` null). Not shared / not in the caller's household → 404; a future date → 400 `invalid_date`. The note is shown to the goal owner only.

## Receipts
A receipt is a `documents` row with `kind = "receipt"` plus a `receipts` row and its `receipt_items`. The original photo/PDF/text is the document's AES-256-GCM `content_enc` (DATA_KEY) with the same retention rule as statements: deleted after a successful AI read when `deleteOriginals` is on; kept while pending/failed or when the user typed the total in.
Extraction: Claude (`ANTHROPIC_MODEL`) with vision for photos, a PDF document block for scans, text for e-receipts. Without `ANTHROPIC_API_KEY` the receipt is stored and marked `pending_extraction` (nothing is guessed); the worker re-queues those hourly once a key is set, and the user can type the total meanwhile.
Matching (`lib/receipts/match.ts`): a debit, non-superseded transaction in the same currency, amount within max(1 unit, 1%) of the total ($1 / ₹1), posted within ±3 days of the purchase date (undated: 10 days before to 1 day after the receipt arrived), not linked to another receipt, and not one the user unlinked from this receipt. Auto-linking needs a fuzzy merchant-name match (including the built-in merchant map) or a single candidate on a dated receipt; ties stay unmatched. Runs after extraction, after a manual total, and after every statement/alert that adds transactions (which also moves links from superseded alert rows to the statement line).
Item categories feed `GET /dashboard` `byCategory` (and `receipts.itemized`) only, for matched receipts whose items add up (`itemsReconciled`) and whose transaction category isn't user-locked; the transaction amount is allocated pro rata, so totals never change.
```
Receipt = { id, documentId, status: "processing"|"pending_extraction"|"extracted"|"manual"|"failed",
  merchant: string|null, purchasedOn: string|null, total: number|null, tax: number|null, currency,
  itemCount, itemsReconciled: boolean|null, parser: string|null, error: string|null,
  source: "email"|"upload"|"share"|"whatsapp", filename: string|null, mimeType, hasImage: boolean,
  transactionId: string|null, matchStatus: "unmatched"|"auto"|"confirmed", matchedAt: string|null,
  returnDays: number|null, warrantyUntil: string|null, createdAt }   // returnDays: per-receipt override (0 = final sale); null = typical
ReceiptItem = { id, name, quantity: number|null, unitPrice: number|null, lineTotal: number, category, categoryLocked: boolean, tags: string[] }
ReceiptDetail = Receipt & { items: Array<ReceiptItem & { hsaSuggested: boolean }>, transaction: Transaction|null, returnWindow: ReturnWindow, refund: RefundWatch|null }
ReturnWindow = { source: "typical"|"custom"|null, policyName: string|null, days: number|null, note: string|null, closesOn: string|null, daysLeft: number|null, open: boolean }
```
- `GET /receipts?match=all|matched|unmatched&status=&limit=50&cursor=` → `{ items: Receipt[], nextCursor: string|null }` (newest first)
- `GET /receipts/:id` → `ReceiptDetail`
- `GET /receipts/:id/image` → the decrypted original (`content-type` = its mime, `cache-control: private, no-store`); 404 once the original is deleted
- `GET /receipts/:id/candidates` → `{ items: Array<Transaction & { score: number }> }` (up to 10 transactions to link instead, best first; ±7 days around the window, ±10% amount)
- `PATCH /receipts/:id` `{ merchant?: string|null, purchasedOn?: string|null, total?: number, tax?: number|null, currency?: "INR"|"USD", returnDays?: number|null, warrantyUntil?: string|null }` → `ReceiptDetail`. A `total` on a receipt that wasn't AI-extracted makes it `manual` (its document → `parsed`); an unlinked receipt is then auto-matched.
- `PATCH /receipts/:id/items/:itemId` `{ category?, tags? }` → `ReceiptDetail` (a category locks the item's category; tags as on transactions, e.g. `hsa-fsa`)
- `GET /receipts/prices?q=&limit=30` → `{ items: Array<{ key, name, currency, points: Array<{ date, unitPrice, merchant, receiptId }>, firstPrice, latestPrice, changePct, since, latestOn, minPrice, maxPrice, headline }> }` — the same item (normalized name, same currency) bought on ≥ 2 dates in the last 2 years, biggest change first (`receipts/prices.ts`; headline e.g. "Eggs up 18% since August")
- `GET /receipts/returns` → `{ returnWindows: Array<{ receiptId, merchant, purchasedOn, total, currency, window: ReturnWindow }>, warranties: Array<{ receiptId, merchant, purchasedOn, total, currency, warrantyUntil }>, refunds: RefundWatch[], policies: Array<{ key, name, days, note }> }` (open windows soonest first, not yet returned). Typical windows (`receipts/returns.ts`, editable table): Amazon 30, Target 90, Walmart 90, Costco 90 (electronics), Best Buy 15, Apple 14, Home Depot 90, Lowe's 90, IKEA 365, Kohl's 180, Macy's 30, Nike 60 days. HSA/FSA suggestions (`lib/tax.ts`) are hints, not advice.
- `POST /receipts/:id/link` `{ transactionId }` → `ReceiptDetail` (`matchStatus: "confirmed"`); 404 unknown transaction; 409 `transaction_already_linked`
- `POST /receipts/:id/confirm` → `ReceiptDetail`; 409 `not_linked`
- `POST /receipts/:id/unlink` → `ReceiptDetail` (that transaction is never auto-linked to this receipt again)
- `POST /receipts/:id/extract` → 202 `ReceiptDetail` (re-run AI extraction); 503 `llm_unavailable`; 409 `original_deleted`
- `POST /receipts/rematch` → `{ matched: number }` (rate limited)
- `DELETE /receipts/:id` → 204 (deletes the document, the receipt and its items; the transaction stays)

## Business mode (0006, **Plus**; BILLING=off → everyone)
For US sole proprietors / single-member LLCs who mix business and personal spending on the same cards. Pure logic in `src/lib/business/scheduleC.ts` (markers, Schedule C math), `exports.ts` (CSV formats), `access.ts` (accountant guard); DB side in `business/db.ts`. **Not tax advice**: every Schedule C response carries `note`.
Markers: a transaction's own `biz_use` (`business` = 100%, `personal` = 0%, `split` = `biz_pct` 1..99) wins; else a business rule for its merchant (`business_rules`, applied at read time, so future statements are marked too); else unmarked (the default). `PATCH /me { businessMode, businessName }` only changes what the web shows.
`ScheduleCLineKey` (line): `advertising` 8, `car_truck` 9, `commissions` 10, `contract_labor` 11, `insurance` 15, `interest` 16, `legal_professional` 17, `office` 18, `rent` 20, `repairs` 21, `supplies` 22, `taxes_licenses` 23, `travel` 24a, `meals` 24b (**50% deductible**), `utilities` 25, `other` 27a. Default category → line map is `DEFAULT_LINE_FOR_CATEGORY` (dining/food delivery → meals, fuel → car & truck, telecom/utilities → utilities, subscriptions → office, shopping/groceries → supplies, rent → rent, insurance → insurance, travel/transport → travel, fees/education/other → other; entertainment, health, loans, cash, transfers, card payments, income, investments → none). Override per transaction (`scheduleCLine`, `"none"` = exclude) or per rule.
Business spend = business share of debits (card payments and income never count; a business-marked transfer does). Business-marked `income` credits = gross receipts (Line 1, reference only). Other business credits (refunds) subtract from their line. Category splits (`PUT /transactions/:id/splits`) map part by part unless a line override is set. Amounts are rounded to cents per row before summing.
`BizTransaction = { id, postedOn, merchant, descriptionRaw, amount, direction, category, currency, sourceKind, bizUse, bizPct, bizByRule, scheduleCLine, businessAmount: number|null, receiptId: string|null, note, tags, hasSplit }`
Range params: `year=YYYY` or `from=&to=` (≤ 3 years); default = the owner's current calendar year.

Owner + accountant (allow-listed, GET only):
- `GET /business/profile` → `{ ownerId, businessName, ownerName, businessMode, currency, viewer: "owner"|"accountant", readOnly }` (`businessName` falls back to "<first name>'s business")
- `GET /business/lines` → `{ lines: Array<{ key, line, label, deductiblePct }>, defaults: Record<category, key|null>, note }`
- `GET /business/transactions?year|from&to&use=business|personal|split|unmarked|all (default business)&q=&limit=100&cursor=` → `{ from, to, items: BizTransaction[], nextCursor }` (accountants always get business + split only)
- `GET /business/summary?month=YYYY-MM|year|from&to` → `{ from, to, currency, business, personal, unmarked, businessCount, personalCount, unmarkedCount, businessIncome, otherCurrency: { count, currencies: string[] } }` (base currency only, no FX: rows in other currencies are left out of the totals and counted in `otherCurrency`; personal/unmarked are `null` for accountants)
- `GET /business/schedule-c?year=` → `{ year, currency, businessName, lines: Array<{ key, line, label, deductiblePct, amount, deductible, count }> (all 16, form order), totalExpenses, totalDeductible, grossReceipts, unmapped: { amount, count }, transactionCount, unmarkedCount: number|null (owner only), otherCurrency: { count, currencies: string[] } (business rows in non-base currencies, left out), note }`
- `GET /business/receipts/:id` → `ReceiptDetail` (accountant: only when the receipt's transaction is business/split; `refund` null). `GET /business/receipts/:id/image` → the decrypted original (same rule)
- `GET /business/export/quickbooks.csv?year|from&to&businessOnly=true|false` → QuickBooks Online bank upload, 3 columns `Date, Description, Amount` (MM/DD/YYYY, money out negative, no BOM)
- `GET /business/export/xero.csv?…` → Xero bank statement `Date, Amount, Payee, Description, Reference` (MM/DD/YYYY, money out negative, Reference = first 8 chars of the transaction id, no BOM)
- `GET /business/export/accountant.csv?…` → `date, merchant, amount, business_pct, business_amount, schedule_c_line, category, receipt (yes|no), receipt_link, notes, tags` (expenses positive, refunds negative; `receipt_link` is a sign-in-required web link)
  Exports are oldest first and list every currency at its own bank amount (no conversion; the web says so next to the buttons). `businessOnly=true` (default; forced for accountants) keeps business/split rows and carries the **business portion** of a split; `false` exports every row at its bank amount. 30/hour.

Owner only (403 with the accountant header):
- `PUT /business/transactions/mark` `{ ids: uuid[] (1–500), use?: "business"|"personal"|"split"|null, pct?: 1..99 (required for split), scheduleCLine?: key|"none"|null }` → `{ updated }` (bulk or single; ids that aren't the caller's are skipped; `use: null` = back to unmarked / the rule)
- `GET /business/rules` → `{ items: Array<{ id, merchant, use, pct, scheduleCLine, createdAt }> }`; `POST /business/rules` `{ merchant, use, pct?, scheduleCLine? }` → 201 `{ rule, matched }` (upsert by lowercase merchant; `matched` = unmarked rows it now marks); `DELETE /business/rules/:id` → 204
- `GET /business/accountants` → `{ items: Array<{ id, email, status: "pending"|"expired"|"active"|"revoked", accountantName, invitedAt, expiresAt, acceptedAt, revokedAt, lastAccessAt }> }`
- `POST /business/accountants` `{ email }` → 201 `{ emailed, items }` (14-day link `WEB_ORIGIN/business/join?token=…` sent through `lib/mailer.ts`, token stored as sha256; re-inviting replaces a pending link; 400 `cannot_invite_self`; 409 `already_has_access` / `too_many_accountants` (5); 10/hour)
- `DELETE /business/accountants/:id` → 204 (revoke; takes effect on the next request)

Accountant side (their own account, no header):
- `GET /accountant/clients` → `{ items: Array<{ ownerId, grantId, businessName, ownerName, since }> }`; `DELETE /accountant/clients/:ownerId` → 204 (give access back)
- `GET /accountant/join?token=` → `{ valid, code: null|"invalid_or_expired_token"|"wrong_account"|"cannot_accept_own_invite", businessName, ownerName, email }`; `POST /accountant/join` `{ token }` → `{ ownerId, clients }` (signed in with the invited email)

**Accountant reads**: send `X-SpendVault-Client: <ownerId>`. The guard (`accountantGuard`, onRequest, after auth) answers 403 `accountant_read_only` for any non-GET/HEAD, 403 `accountant_route_not_allowed` for any route outside `ACCOUNTANT_ROUTES` (documents, statements, PDF passwords, `/transactions`, `/me`, … are all refused), 404 without an active grant, and records `last_access_at` (≤ 1/min). Allowed reads then query the owner's rows filtered to business/split; personal and unmarked rows never leave the API.

## Calculators (0005)
The math runs in the browser (`web/src/lib/calc.ts`, public `/calculators` and signed-in `/my-calculators`). The API only pre-fills and keeps optional saved inputs.
- `GET /calculators/prefill` → `{ currency, months: string[], avgMonthlySpend, avgMonthlyEssentialSpend, avgMonthlyIncome, netWorth: number|null, cards: Array<{ accountId, label, balance, minimumDue }>, goals: Array<{ id, name, targetAmount, targetDate, saved }> }` (averages over the last 3 complete months with data, dashboard spend rules; essential = `CATEGORIES[*].essential`; cards = latest statement balance > 0 in the base currency; `insights/prefill.ts`)
- `GET /calculator-scenarios` → `{ items: Array<{ calculator, inputs, updatedAt }> }`
- `PUT /calculator-scenarios/:calculator` `{ inputs }` → `{ calculator, inputs, updatedAt }` (one per calculator: `fire|compound|loan|card_payoff|emergency|retirement|inflation|savings_goal`; inputs = ≤ 40 keys of numbers/short strings/booleans or a list of such maps, ≤ 8 KB)
- `DELETE /calculator-scenarios/:calculator` → 204

## WhatsApp
- `POST /whatsapp/link` → `{ code: "LINK-XXXXXX", expiresAt, number: string|null }` (503 `whatsapp_unavailable` if not configured). The user sends the code from their WhatsApp to our number.
- `DELETE /whatsapp/link` → 204
- `GET /webhooks/whatsapp` (Meta verification: `hub.mode`, `hub.verify_token`, `hub.challenge`)
- `POST /webhooks/whatsapp` (Meta, `X-Hub-Signature-256` HMAC with WHATSAPP_APP_SECRET; raw body) → 200 always after signature check.
  Text `LINK-XXXXXX` links the sender's phone. A document/image from a linked phone becomes a `whatsapp` document (photos are receipts); we reply "Got it" and later a one-line result.

## Internal (X-Internal-Secret = INTERNAL_SHARED_SECRET; 503 if unset, 401 if wrong)
- `POST /internal/inbound-email` headers `X-Envelope-To`, `X-Envelope-From`; body = raw RFC822 message (`content-type: message/rfc822`, ≤25 MB) →
  200 `{ accepted: number, ignored: string|null }`. Unknown recipient token → 200 `{ accepted: 0, ignored: "unknown_recipient" }` (the Worker must not bounce-loop).
  `ignored`: `unknown_recipient` | `duplicate` | `forwarding_confirmation` (stored, see `/setup/forwarding`) | `forwarding_confirmation_unverified` (looked like one but failed the sender-auth check; dropped) | `statement_ready` (bank "statement is ready" mail without a file; `statement_ready` alert raised) | `not_financial`.
  Per-purchase alert mails (no attachment, body reads like a transaction) become `kind: "alert"` documents: rules first (`lib/ingest/alert.ts`: amount, direction, date, card last-4, merchant incl. labelled "Merchant:/Where:/Merchant Name:" lines; tested on Chase, Amex, Capital One, Citi, Discover, BofA, Wells Fargo, HDFC, ICICI, SBI Card, SBI, Axis, Kotak wording), Claude Haiku extraction only when the rules find nothing. Alert ↔ statement dedupe (`lib/ingest/alertMatch.ts`): same user, amount and direction, posted within ±2 days, same card last-4 when both sides know it, and a similar merchant (token overlap ≥ 0.3 with aliases like AMZN→Amazon; an alert with no merchant matches on the rest). The statement/CSV/OFX row wins; the alert row gets `superseded_by` (either arrival order).
