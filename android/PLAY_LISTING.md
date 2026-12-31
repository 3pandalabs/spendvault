# SpendVault on Google Play

The Android app is a **Trusted Web Activity** (this folder, Bubblewrap layout copied from SiteVault): Chrome shows `https://spendvault.3pandalabs.com` full screen, without a URL bar, starting at `/dashboard?source=twa`. Every web deploy updates the app immediately. Rebuild the AAB only when the name, icon, colours, start URL, shortcuts or version change.

Package `com.threepandalabs.spendvault` · version 1.0.0 (versionCode 1) · US only at launch.

**AAB status (re-checked 2026-12-30 on origin/main 10ffa3b):** no new AAB needed. Since PR #26 (16b947a) the only change under `android/` is this file, and `web/src/app/manifest.ts`, `web/src/app/icon.svg`, `web/src/app/apple-icon.png`, `web/public/` (icons, `sw.js`, `_headers`) and the `/.well-known/assetlinks.json` route are unchanged (`git diff --stat 16b947a origin/main`). Everything added since (bank linking pilot, pending transactions, money-saving tips, saving rules and their newer kinds, goal kinds, card rewards, card tools, receipt duplicates and price comparison, budget month, the PennyVault endpoints) is web/API-only and reaches the app with each web deploy. Upload the existing signed `C:\Users\Anil\Documents\keys\spendvault-builds\spendvault-1.0.0.aab` (built 2026-11-30, versionCode 1). Bump to versionCode 2 only when something in `android/`, the web manifest/icons or the signing changes, or after versionCode 1 has been uploaded and a new build is needed.

## Payments (org rule, 2026-11-26)

The app takes **no payments** and links to none. Inside the app (`?source=twa`, the TWA referrer, or Android standalone; remembered for the session, `web/src/lib/appPayments.ts`):

- Plan page: no Plus checkout buttons, no prices, no "Manage subscription" (Stripe Customer Portal), no Stripe footer. Shows "Payments aren't available in the app." (no link).
- "Part of SpendVault Plus" notes (budgets, receipts price tracker, Ask, digests): no "See Plan" link, same neutral line.
- `plus_required` error copy drops "See Plan to upgrade"; `startCheckout` / `openBillingPortal` refuse before any request.
- Bank linking (Stripe Financial Connections) is data only, not a payment: unchanged.

Never mention prices, Plus pricing or paying on the website in the listing or screenshots.

## Signing

- Upload key: `C:\Users\Anil\Documents\keys\spendvault-upload.jks`, alias `upload` (password in Claude memory `spendvault-upload-key`). SHA-256 `86:A9:23:C4:E9:C1:74:8F:BA:30:0B:20:56:68:F1:4B:5C:A7:E7:7D:AE:DE:C6:63:7B:A5:B3:29:5A:E0:3E:51`. **Back it up off this PC.**
- `/.well-known/assetlinks.json` is served by `web/src/app/.well-known/assetlinks.json/route.ts`. After creating the app, add **every** Play App Signing SHA-256 there and deploy the web app before promoting a release.
- Check: https://digitalassetlinks.googleapis.com/v1/statements:list?source.web.site=https://spendvault.3pandalabs.com&relation=delegate_permission/common.handle_all_urls

## Build

```bash
cd android
export JAVA_HOME=~/.bubblewrap/jdk/jdk-17.0.21+9 ANDROID_HOME=~/.bubblewrap/android_sdk
# local.properties (untracked): sdk.dir=C:/Users/Anil/.bubblewrap/android_sdk
# bump appVersionCode (+1 every upload) and appVersionName in twa-manifest.json AND app/build.gradle
./gradlew bundleRelease assembleRelease
# sign (gradle output is unsigned):
#   AAB: jarsigner -keystore ../../keys/spendvault-upload.jks app/build/outputs/bundle/release/app-release.aab upload
#   APK: zipalign -p 4 app/build/outputs/apk/release/app-release-unsigned.apk aligned.apk
#        apksigner sign --ks ../../keys/spendvault-upload.jks --ks-key-alias upload --out app-release-signed.apk aligned.apk
```

Signed builds live in `C:\Users\Anil\Documents\keys\spendvault-builds` (not in git).

## Store listing (refreshed 2026-12-30 for the USA launch)

- **App name (30 max):** SpendVault by 3PandaLabs
- **App or game:** App · **Free or paid:** Free · **Category:** Finance · **Tags:** Budgeting, Expense tracker (pick from Play's list)
- **Contact email:** 3pandas@3pandalabs.com · **Phone (optional):** +1 (332) 316-8453 · **Website:** https://spendvault.3pandalabs.com
- **Privacy policy:** https://spendvault.3pandalabs.com/privacy · **Account deletion:** https://spendvault.3pandalabs.com/delete-account
- **Default language:** English (United States). No other languages at launch.

**Short description (80 max, this one is 74):**

> Every card and receipt in one place, down to the line item. No bank login.

**Full description (4000 max):**

> SpendVault shows where your money goes, down to the line item, without asking for your bank login.
>
> Forward your credit card and bank statements, purchase alerts and receipts to your private SpendVault address, or upload them, and SpendVault reads them for you. Every card and account lands in one place.
>
> SEE YOUR SPENDING
> • A dashboard of every card and account, by category and merchant
> • Safe to spend: what's left this month after bills and subscriptions still due
> • Receipts matched to card charges, so you see what you bought, not just where
> • A receipt you send twice is flagged, so it isn't counted twice
> • Log cash spends in a few taps
>
> STAY AHEAD OF SURPRISES
> • Finds subscriptions, price rises, double charges and free trials that turned paid, with a link to each service's own cancel page
> • Reminders before a card payment is due and before a statement closes
> • Return windows and warranties from your receipts
> • Optional weekly or monthly summary email
>
> KNOW YOUR CARDS
> • Due dates, closing dates and utilization for every card, with an alert level you choose
> • An estimate of what a balance costs in interest, and the fees each card has charged you
> • What your own cards earn on your spending, and which of them earns most in each category
> • A balance-transfer calculator and a tracker for sign-up bonus spending on cards you already have
>
> SAVE ON PURPOSE
> • Savings goals with an emoji, a ready-made template and a weekly pace that shows whether you're on track
> • Saving rules keep a running tally of what you owe each goal: a set amount for every takeout order, round-ups, a share of each paycheck, a fixed amount every week, refunds and cashback, a cancelled subscription, or spending less than usual
> • You move the money yourself, whenever you like, and tap "I moved it". SpendVault never moves money
> • A no-spend streak, with a streak freeze for the week you need one
> • Money-saving tips: subscriptions worth a second look, card fees, and cash that could be earning interest
> • "Could this be cheaper?" compares prices across your own receipts from different stores
> • Cheaper internet, mobile and energy plans based on the bills in your statements. Offers are sponsored and we may earn a commission
> • Optional weekly email with what your saving rules added up to. It also works with PennyVault, our saving-habits web app that uses the same account
>
> PLAN
> • Category budgets with rollover and suggested amounts, and a budget month that can start on payday
> • Fixed vs. variable spending, and net worth
> • Split a charge, add tags and notes, and set merchant rules
> • Tax tags (deductible, business, HSA/FSA) with a CSV export
> • Business mode: mark charges business or personal, get a Schedule C summary, and give your accountant read-only access
> • Money calculators: FIRE, compound interest, loan and card payoff, emergency fund, retirement
>
> PRIVATE BY DESIGN
> • We never ask for your online banking or card login and can't move money
> • We only see the emails you choose to forward, never your inbox
> • Statement files and receipt images are encrypted and deleted after reading, unless you choose to keep them
> • Export everything as CSV, or delete your account and all data in one step
>
> SpendVault is made by 3PandaLabs LLC. It shows information, not financial advice.

(About 3,300 characters; recount after any edit. Optional bank connection is still a pilot for allowlisted accounts. If it opens to everyone before review, add under PRIVATE BY DESIGN: "Optionally connect a bank account for read-only transactions and balances through Stripe. Pending purchases show up, marked pending, until they post." Keep "can't move money" either way. Keep the "sponsored / we may earn a commission" line while `DEALS_ENABLED=on` on prod; drop the bullet if deals are switched off.)

Left out on purpose: savings offers (`/savings/accounts`, shipped dark behind `SAVINGS_OFFERS_ENABLED=off`), "move what's owed to another goal" (API only, `toGoalId`, used by PennyVault; no SpendVault button), and every PennyVault-only feature (weather rule, friends, partner, web push, coach). Ask SpendVault is live but not advertised (see "Decisions" below).

Copy rules: never "invest", "investment advice", "guaranteed" or a promise to earn; no "best", "#1", "top" or "free" in the title; no statistics or savings claims ("save $X a year"); no prices, no Plus, no paying on the website; no founder names, no postal address.

**What's new (release notes, en-US, max 500 chars):**

> First release on Google Play. See every card, account and receipt in one place, down to the line item. Card tools show due and closing dates, utilization, interest and fees, and what your own cards earn. Saving rules keep a tally of what you owe each goal (round-ups, a share of each paycheck, a set amount per takeout order and more). SpendVault never moves money: you move it yourself and tap "I moved it".

**Graphics** (not in git, folder `C:\Users\Anil\Documents\keys\spendvault-builds\store\`):

- Icon 512x512: `android/store_icon.png` (in the repo).
- Feature graphic 1024x500: `C:\Users\Anil\Documents\keys\spendvault-builds\store\feature-graphic.png` (made 2026-12-30: app icon, "SpendVault" wordmark with "Vault" in the brand amber #f5c242, "BY 3PANDALABS", tagline "Every card, every receipt. Down to the line item." on #09090B; drawn with Pillow from the shapes in `web/src/app/icon.svg`, Segoe UI standing in for Inter).
- Phone screenshots 1080x1920: `screenshot-1.png` … `screenshot-6.png` in the same folder, from the shot list below (not taken yet).

No prices, no Plan page, no real financial data, no personal names in any image.

**Screenshot shot list** (6 screens, portrait 1080x1920 PNG, the Play reviewer demo account; login in Claude memory `spendvault_play_reviewer_login`, never in git):

How to capture: the owner signs the demo account in to a Chrome tab (Claude never types the password). Open `https://spendvault.3pandalabs.com/dashboard?source=twa` first, so the app-mode flag hides every payment line for the session. DevTools device toolbar → custom device 360x640, device pixel ratio 3 → "Capture screenshot" gives 1080x1920 (crop the browser chrome if any). Before each shot: data must be fabricated US-dollar data (made-up merchants are fine, well-known US merchant names too), no real emails, no forwarding token visible (blur or scroll it away), no "Plus" badge or price, no toast or error.

| # | Page | What must show | Caption (optional overlay) |
|---|---|---|---|
| 1 | `/dashboard` | This month's spending by category with 3+ cards/accounts, the safe-to-spend card with a positive amount | Every card and account in one place. |
| 2 | `/transactions` | 10+ categorised rows across two cards, one receipt-matched charge (receipt icon), a tag on one row; no "Pending" rows unless bank linking is public | Every charge, sorted for you. |
| 3 | `/receipts` (one receipt open) | A grocery receipt with 5–8 line items and item categories, "Matched" to its card charge, a return-window date | See what you bought, not just where. |
| 4 | `/cards` | Two credit cards with due date, predicted closing date, utilization bar (one under 30 %, one over) and the "earns about" rewards panel; no APR/bonus forms open | Know every card: dates, utilization, rewards. |
| 5 | `/goals` | Two goals with emoji and an on-track pace, the saving-rules panel with two rules (e.g. "Every takeout order: $3", round-ups to $1), a "You owe … I moved it" line, the no-spend streak | Saving rules keep the tally. You move the money. |
| 6 | `/subscriptions` | 5+ recurring charges with next dates, one "price went up" flag, a cancel-page link | Every subscription, and where to cancel it. |

Demo data needed before capture (seed it on the demo account only): ≥ 2 credit-card statements per card (so a closing date can be predicted) with a credit limit, ≥ 1 grocery receipt matched to a charge, two goals with rules and at least one hit, 5+ subscriptions over 3 months with one price rise. If the demo account lacks any of this, seed it first; don't use a real account.

## Data safety (answers, re-checked against the code and /privacy on 2026-12-30)

Top-level answers:

- **Does the app collect or share any of the required user data types?** Yes (collects).
- **Is all user data encrypted in transit?** Yes (HTTPS only; PDF passwords, bank-connection ids/tokens and stored originals are also AES-256-GCM encrypted at rest).
- **Do you provide a way for users to request that their data be deleted?** Yes: in the app (Settings → Delete my account) and at https://spendvault.3pandalabs.com/delete-account (or by email). Deletion revokes linked bank connections at the provider first; every user-owned table cascades from the account; encrypted backups roll off within 30 days.
- **Shared?** No. Every recipient below is a service provider processing on our behalf, which Play does not count as sharing. Nothing is sold, used for ads, or sent to partners: deal matching happens inside SpendVault, and a partner gets only a random click id when the user clicks an offer.
- No ads, no advertising ID, no analytics SDK (the app is a TWA with no SDKs of its own).

| Data type (Play category) | Collected | Required? | Purposes | Notes |
|---|---|---|---|---|
| Personal info: Name | Yes | Required | Account management, App functionality | Optional business name in business mode |
| Personal info: Email address | Yes | Required | Account management, App functionality, Developer communications | Alerts, summaries, opt-in PennyVault weekly email, password resets. Also emails the user types to invite a household member or an accountant |
| Personal info: Phone number | Yes | Optional | App functionality | Only if the user links WhatsApp |
| Location: Approximate location | Yes | Optional | App functionality | **New 2026-12-30.** Only what the user types: an optional ZIP code for regional deal offers (Settings → Better deals, never sent to partners), and the city for a weather saving rule (rounded to ~1 km, US only; set up from PennyVault on the same account). No device GPS, no location permission |
| Financial info: Purchase history | Yes | Required | App functionality | Transactions (incl. pending bank rows) and receipt line items (with item name/size keys for price comparison, duplicate flags) from forwarded statements, alerts, receipts, uploads, bank linking, manual cash entries |
| Financial info: Other financial info | Yes | Optional | App functionality | Statement and linked-account balances; bank account metadata via Stripe Financial Connections (institution, account name, type/subtype, currency, last 4); card due dates, minimums, limits, statement closing dates and purchase APR (from statements or typed by the user); card rewards set-up per card; sign-up bonus trackers (bonus text, spend target, deadline); utilization alert level; budgets and budget-month start; goals (incl. "maybe buy" and bill goals), contributions (incl. which goal a "moved it" settles), saving rules, pauses, weekly cap, low-balance floor, payday split; streak freezes; net worth entries |
| Financial info: User payment info | No | | | We never receive card or bank account numbers (last 4 only) or bank logins. Nothing is bought in the app |
| Financial info: Credit score | No | | | |
| Messages: Emails | Yes | Optional | App functionality | Only emails the user forwards to their SpendVault address (statements, alerts, receipts, Gmail/Outlook forwarding confirmations). Never the inbox |
| Photos and videos: Photos | Yes | Optional | App functionality | Receipt photos the user takes, uploads or shares; deleted after reading unless kept |
| Files and docs | Yes | Optional | App functionality | Statement PDFs/CSV/OFX and e-bills; deleted after reading unless kept |
| App activity: Other user-generated content | Yes | Optional | App functionality | Notes, tags, splits, merchant and business rules, saved calculator inputs. Ask SpendVault questions are sent to Anthropic to answer and not stored (only token counts): mark "processed ephemerally" if Play asks |
| App info and performance: Diagnostics | No | | | Server logs (IP, browser, path; ids and counts only) for security, 30 days; not an SDK collection |
| Contacts, Device or other IDs, Health, Audio, Calendar, Web history, Search history | No | | | |

Not collected by this app (PennyVault web only, same account; not declared here, declare on PennyVault if it ever ships to Play): web-push subscriptions, `pennyvault_state`, last-active time, friend/partner streak records, coach questions.

Savings offers (0028) store **no user data** (an ops-managed list of account rates) and the page is dark. If `SAVINGS_OFFERS_ENABLED` is switched on, nothing above changes, but re-read the financial features declaration below first.

Service providers (not "sharing"): Hetzner (hosting, Germany) and Contabo (US server), Cloudflare (web, inbound email, encrypted backups), Anthropic (AI reading of statements/receipts it can't parse otherwise, receipt item names, categorisation fallback, Ask SpendVault; no training on API data), Stripe (bank linking through Financial Connections; website-only billing), the email provider (org mailer: Resend, with AWS SES as overflow), Meta (WhatsApp, only if linked), US National Weather Service (gets only a rounded point for a weather rule, never a user). Teller is coded but parked and off.

### Financial features declaration

- Category: **personal finance / budgeting and money management** (spending tracker, account aggregation with read-only bank data, goals, information about the user's own credit cards). Pick the closest option(s) the form offers for budgeting/money management; select **none** of: personal loans or any lending/credit, earned-wage access, banking/deposit accounts, payments or money transfers, digital wallets, stock/crypto trading or investment advice, insurance.
- SpendVault is **not a lender or card issuer**, does **not hold or move money** (saving rules only keep a tally; the user moves money themselves) and takes **no payments in the app**.
- Card tools are information about cards the user already holds: dates, utilization, an interest estimate, fees, what the card earns, a balance-transfer calculator and a bonus tracker. No card applications, no card offers, no referral links, and no card the user doesn't hold is named (the only "new card" line is an unbranded flat-2 % example).
- Better deals (live, `DEALS_ENABLED=on`) link to internet/mobile/energy partners' own sites, labelled "Sponsored"; we may earn a commission. Insurance is never offered.
- Savings offers (bank/HYSA/CD rates with partner links) are **off**. Keep them off until the app is approved; before switching on, check whether Play then expects the "financial product referrals" answer and update this section.
- Licence/registration documents: not applicable (no regulated financial activity).

### /privacy checked against reality (fixed 2026-12-03, same PR)

1. **Email provider:** section 6 now names Resend as the sender and Amazon Web Services (SES) as overflow (Gmail SMTP was removed 2026-11-28).
2. **"Banks and the GLBA":** now says we can't move money and get read-only transactions/balances only if you link an account.
3. **Deletion timing:** section 8 now says deleted immediately (bank connections cancelled first), backups roll off within 30 days, matching /delete-account and `DELETE /me`.
4. The previous Data safety draft missed the optional phone number (WhatsApp link) and bank account metadata; both are in the table above.

Other App content answers: Ads = **no ads**; target audience = **18+ only** (not designed for children; /privacy section 11); not a news app; government app = no; health = no; content rating = IARC questionnaire (no violence, no gambling; shares no location; note that a user can choose to share transactions with household members and give an accountant read-only access, which some questionnaire versions count as "users can share information"); app access = restricted (sign-in needed), give reviewers the demo login with fabricated data.

## Decisions for the owner before review

1. **Ask SpendVault (AI answers) inside the app: decided, kept on with an in-app Report option (2026-12-30).** Play's AI-generated content policy expects an in-app way to report offensive AI output: every Ask answer has a "Report" link (flag icon) with reasons Wrong or misleading / Offensive / Unsafe advice / Other and an optional comment (`POST /ask/report`, `web/src/components/ReportAnswer.tsx`). It emails the org inbox the reason, comment, user id and time (never the question or answer) and shows in the app too (not a payment). If the AI-generated content form asks: "users can report or flag offensive AI content in the app" = yes. Not advertised in the listing.
2. **Better deals stay on** (`DEALS_ENABLED=on`, sponsored offers with a commission disclosure). Fine for Play as written; drop the listing bullet if you'd rather launch without them.
3. **Reviewer demo account data:** needs the fabricated data listed under the shot list before screenshots and before review.

## Manual checklist for the owner (Play Console, USA only)

Same order as StoryVault, which passed setup in December 2026.

0. **Before you start:** web app deployed with the current /privacy (it already covers ZIP, weather place, card tools); reviewer demo account seeded with fabricated data (shot list above); screenshots 1–6 and the feature graphic in `Documents\keys\spendvault-builds\store\`.
1. **Create app:** "SpendVault by 3PandaLabs", App, Free, default language English (United States); accept the declarations.
2. **Store settings / contact details:** email 3pandas@3pandalabs.com, phone +1 (332) 316-8453, website https://spendvault.3pandalabs.com. **Leave "Use legal business info" unticked**: ticking it publishes the LLC's street address on the listing.
3. **App content, in this order:**
   1. Privacy policy URL.
   2. **App access → "All or some functionality is restricted"**, add instructions + the reviewer login. **The owner types the login** (from Claude memory `spendvault_play_reviewer_login`); never in git. Do this before Target audience: that page asks for the sign-in details first.
   3. Ads: no.
   4. Content rating: IARC questionnaire (answers above).
   5. Target audience: 18+ only.
   6. News: no. Government: no. Health: no.
   7. **Financial features** declaration (section above).
   8. **Data safety** from the table above. Click **"Save as draft"** on each step (otherwise the form loses answers), then submit at the end.
   9. Account deletion URL: https://spendvault.3pandalabs.com/delete-account.
4. **Main store listing:** name, short + full description, icon (`android/store_icon.png`), feature graphic, 6 screenshots. No prices.
5. **Internal testing:** create a release, upload `C:\Users\Anil\Documents\keys\spendvault-builds\spendvault-1.0.0.aab` (versionCode 1, still valid, see AAB status), release notes = "What's new" above. Testers = the org's usual internal email list (in Play Console / Claude memory, not in git).
6. **App signing → assetlinks (must happen before production):**
   1. Play Console → Test and release → Setup → **App signing** → "Copy all certificate fingerprints" (the **App signing key SHA-256**, plus any extra key it lists).
   2. Add each SHA-256 to `SHA256_CERT_FINGERPRINTS` in `web/src/app/.well-known/assetlinks.json/route.ts`, next to the upload key that's already there (don't remove it), at the `TODO(play-app-signing)` comment. One PR, then deploy the web app.
   3. Check https://spendvault.3pandalabs.com/.well-known/assetlinks.json shows both fingerprints, and the Digital Asset Links URL under Signing lists the statement.
   4. Install from the internal test link on a phone: **no URL bar** = verified. Also check sign-in, Plan page shows "Payments aren't available in the app." and no prices, Settings → Delete my account opens.
7. **Countries/regions:** United States only (Production → Countries/regions). India comes later with Play billing (separate work).
8. **Publishing overview → Managed publishing ON**, so approval doesn't go live by itself.
9. Promote the release to Production and **send for review only after the owner's OK** (organization account: no 12-tester/14-day rule). When approved, publish from Publishing overview.
