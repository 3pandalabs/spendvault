# SpendVault on Google Play

The Android app is a **Trusted Web Activity** (this folder, Bubblewrap layout copied from SiteVault): Chrome shows `https://spendvault.3pandalabs.com` full screen, without a URL bar, starting at `/dashboard?source=twa`. Every web deploy updates the app immediately. Rebuild the AAB only when the name, icon, colours, start URL, shortcuts or version change.

Package `com.threepandalabs.spendvault` · version 1.0.0 (versionCode 1) · US only at launch.

**AAB status (checked 2026-12-02):** no new AAB needed. Nothing in `android/` changed after PR #26 (16b947a), and the web manifest, icons and the `/.well-known/assetlinks.json` route are unchanged since then. Everything added since (bank linking pilot, pending transactions, money-saving tips, saving rules, goal emoji/templates, streak freeze, the PennyVault email) is web-only and reaches the app with each web deploy. Upload the existing signed `C:\Users\Anil\Documents\keys\spendvault-builds\spendvault-1.0.0.aab` (built 2026-11-30, versionCode 1). Bump to versionCode 2 only when something in `android/`, the web manifest/icons or the signing changes, or after versionCode 1 has been uploaded and a new build is needed.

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

## Store listing (draft)

- **App name:** SpendVault by 3PandaLabs
- **Category:** Finance · **Contact email:** 3pandas@3pandalabs.com · **Phone (optional):** +1 (332) 316-8453 · **Privacy policy:** https://spendvault.3pandalabs.com/privacy · **Account deletion:** https://spendvault.3pandalabs.com/delete-account

**Short description (80 chars):**

> Track every card and receipt, item by item, and set saving rules for your goals.

**Full description:**

> SpendVault shows where your money goes, down to the line item, without asking for your bank login.
>
> Forward your credit card and bank statements, purchase alerts and receipts to your private SpendVault address, or upload them, and SpendVault reads them for you. Every card and account lands in one place.
>
> SEE YOUR SPENDING
> • A dashboard of every card and account, by category and merchant
> • Safe to spend: what's left this month after bills and subscriptions still due
> • Receipts matched to card charges, so you see what you bought, not just where
> • Log cash spends in a few taps
>
> STAY AHEAD OF SURPRISES
> • Finds subscriptions, new ones and free trials that turned paid, with a link to each service's own cancel page
> • Flags card fees and interest, and reminds you before card payments are due
> • Return windows and warranties from your receipts
> • Optional weekly or monthly summary email
>
> SAVE ON PURPOSE
> • Savings goals with an emoji, a ready-made template and a weekly pace that shows whether you're on track
> • Saving rules keep a running tally of what you owe each goal: a set amount for every takeout order, round-ups, a share of each paycheck, a fixed amount every week, refunds and cashback, a cancelled subscription, or spending less than usual
> • You move the money yourself, whenever you like, and tap "I moved it". SpendVault never moves money
> • A no-spend streak, with a streak freeze for the week you need one
> • Money-saving tips: subscriptions worth a second look, card fees, and cash that could be earning interest
> • Optional weekly email with what your saving rules added up to. It also works with PennyVault, our saving-habits web app that uses the same account
>
> PLAN
> • Category budgets with rollover and net worth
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

(Optional bank connection is a pilot for allowlisted accounts today. If it opens to everyone before review, add under PRIVATE BY DESIGN: "Optionally connect a bank account for read-only transactions and balances through Stripe. Pending purchases show up, marked pending, until they post." Keep "can't move money" either way.)

Copy rules: never "invest", "investment advice", "guaranteed" or a promise to earn; no statistics or savings claims ("save $X a year"); no prices, no Plus, no paying on the website.

**What's new (release notes, en-US, max 500 chars):**

> First release on Google Play. See every card, account and receipt in one place. New: saving rules that keep a tally of what you owe each goal (round-ups, a share of each paycheck, a set amount per takeout order and more), goal emoji and templates with an on-track pace, a no-spend streak with a streak freeze, and money-saving tips. SpendVault never moves money: you move it yourself and tap "I moved it".

**Graphics:** icon 512x512 (`android/store_icon.png`, or a "SpendVault by 3PandaLabs" wordmark as SiteVault did), feature graphic 1024x500 (wordmark + "Every card, every receipt. Down to the line item." on #09090B), 2–8 phone screenshots 1080x1920. No prices, no Plan page, no real financial data.

**Screenshot shot list** (portrait 1080x1920, a demo account with fabricated US-dollar data, signed in inside the app so no payment UI shows; hide the status-bar notifications; blur the forwarding token):

1. **Overview** (`/dashboard`): this month's spending by category and the safe-to-spend card. Caption: "Every card and account in one place."
2. **Transactions** (`/transactions`): a categorised list with one receipt-matched charge (a "Pending" row only if bank linking is public by then). Caption: "Every charge, sorted for you."
3. **Receipt detail** (`/receipts`, one receipt open): line items with item categories, matched to its card charge. Caption: "See what you bought, not just where."
4. **Goals + saving rules** (`/goals`): two goals with emoji and an on-track pace, the saving-rules panel with two rules (e.g. "Every DoorDash order: $3", round-ups), the "You owe" line and the no-spend streak. Caption: "Saving rules keep the tally. You move the money."
5. **Savings tips** (`/savings`): subscriptions worth a second look and a card fee. Caption: "Spot money that slips away."
6. **Subscriptions** (`/subscriptions`): recurring charges with next dates and a cancel-page link. Caption: "Every subscription, and where to cancel it."
7. **Budgets** (`/budgets`): three categories, one near its limit, rollover on. Caption: "Budgets that roll over."
8. **Setup** (`/setup`): the forwarding-address step. Caption: "No bank login needed: forward your statements."

## Data safety (answers, checked against the code and /privacy on 2026-12-02)

Top-level answers:

- **Does the app collect or share any of the required user data types?** Yes (collects).
- **Is all user data encrypted in transit?** Yes (HTTPS only; PDF passwords, bank-connection ids/tokens and stored originals are also AES-256-GCM encrypted at rest).
- **Do you provide a way for users to request that their data be deleted?** Yes: in the app (Settings → Delete my account) and at https://spendvault.3pandalabs.com/delete-account (or by email). Deletion revokes linked bank connections at the provider first; every user-owned table cascades from the account; encrypted backups roll off within 30 days.
- **Shared?** No. Every recipient below is a service provider processing on our behalf, which Play does not count as sharing. Nothing is sold, used for ads, or sent to partners (partner offers are matched inside SpendVault).
- No ads, no advertising ID, no analytics SDK (the app is a TWA with no SDKs of its own).

| Data type (Play category) | Collected | Required? | Purposes | Notes |
|---|---|---|---|---|
| Personal info: Name | Yes | Required | Account management, App functionality | |
| Personal info: Email address | Yes | Required | Account management, App functionality, Developer communications | Alerts, summaries, opt-in PennyVault weekly email, password resets |
| Personal info: Phone number | Yes | Optional | App functionality | Only if the user links WhatsApp |
| Financial info: Purchase history | Yes | Required | App functionality | Transactions (incl. pending bank rows) and receipt line items from forwarded statements, alerts, receipts, uploads, bank linking, manual cash entries |
| Financial info: Other financial info | Yes | Optional | App functionality | Statement and linked-account balances, bank account metadata via Stripe Financial Connections (institution, account name, type/subtype, currency, last 4), card due dates/minimums/limits, budgets, goals and contributions, saving rules, streak freezes, net worth entries |
| Financial info: User payment info | No | | | We never receive card or bank account numbers (last 4 only) or bank logins. Plus is bought on the website, never in the app; Stripe takes the card there |
| Financial info: Credit score | No | | | |
| Messages: Emails | Yes | Optional | App functionality | Only emails the user forwards to their SpendVault address (statements, alerts, receipts, Gmail/Outlook forwarding confirmations). Never the inbox |
| Photos and videos: Photos | Yes | Optional | App functionality | Receipt photos the user takes, uploads or shares; deleted after reading unless kept |
| Files and docs | Yes | Optional | App functionality | Statement PDFs/CSV/OFX and e-bills; deleted after reading unless kept |
| App activity: Other user-generated content | Yes | Optional | App functionality | Notes, tags, splits, merchant rules, saved calculator inputs. Ask SpendVault questions are sent to Anthropic to answer and not stored (only token counts): mark "processed ephemerally" if Play asks |
| App info and performance: Diagnostics | No | | | Server logs (IP, browser, path; ids and counts only) for security, 30 days; not an SDK collection |
| Location, Contacts, Device or other IDs, Health, Audio, Calendar, Web history | No | | | |

Service providers (not "sharing"): Hetzner (hosting, Germany), Cloudflare (web, inbound email, encrypted backups), Anthropic (AI reading of statements/receipts it can't parse otherwise, categorisation fallback, Ask SpendVault; no training on API data), Stripe (bank linking through Financial Connections; website-only Plus billing), the email provider (org mailer: Resend, with AWS SES as overflow), Meta (WhatsApp, only if linked). Teller is coded but parked and off.

### Financial features declaration

- Category: **personal finance / budgeting and money management** (spending tracker, account aggregation with read-only bank data, goals). Pick the closest option(s) the form offers for budgeting/money management; select **none** of: personal loans or any lending/credit, earned-wage access, banking/deposit accounts, payments or money transfers, digital wallets, stock/crypto trading or investment advice, insurance.
- SpendVault is **not a lender**, does **not hold or move money** (saving rules only keep a tally; the user moves money themselves) and takes **no payments in the app**. Partner offers link to the partner's own site; we may earn a commission.
- Licence/registration documents: not applicable (no regulated financial activity).

### Mismatches between /privacy and reality (fix before submitting)

1. **Email provider:** /privacy section 6 names Google (Gmail) as the sender with Resend as fallback. Since 2026-11-28 SMTP_* are deleted from api+worker, so mail goes through the org mailer (Resend, with **AWS SES** overflow). Google should come out of section 6 (or be marked unused), Resend becomes the main sender, and Amazon Web Services (SES) must be added.
2. **"Banks and the GLBA"** (section 9) says "we have no access to your bank or card accounts" and "we get financial data only from what you forward or upload". That contradicts the optional Stripe Financial Connections bank linking (read-only access to transactions and balances). Reword to "read-only, only if you connect a bank".
3. **Deletion timing:** /delete-account says deletion is immediate and backups roll off within 30 days; /privacy section 8 says data is deleted "within 30 days" of account deletion plus up to 30 more days for backups. The code deletes immediately (`DELETE /me`), so /privacy could say the same.
4. The previous Data safety draft missed the optional phone number (WhatsApp link) and bank account metadata; both are in the table above.

Other App content answers: Ads = **no ads**; target audience = **18+ only** (not designed for children; /privacy section 11); not a news app; government app = no; health = no; content rating = IARC questionnaire (no violence, no gambling, no chat; shares no location; note that a user can choose to share transactions with household members and give an accountant read-only access, which some questionnaire versions count as "users can share information"); app access = restricted (sign-in needed), give reviewers a demo login with fabricated data.

## Manual checklist for Anil (Play Console)

0. **Before review:** fix the /privacy mismatches listed above and deploy the web app, and set up the reviewer demo account.
1. **Create app:** "SpendVault by 3PandaLabs", App, Free, default language English (US); accept declarations.
2. **App content:** privacy policy URL, account deletion URL, ads = no, app access (provide a demo login with fabricated data for reviewers, as RsvpVault did), target audience 18+, **IARC content rating questionnaire**, financial features declaration, **Data safety** (from the table above).
3. **Store listing:** paste the short/full description, upload icon, feature graphic and screenshots (no prices).
4. **Internal / closed testing:** create a release, upload the signed AAB (`spendvault-builds\spendvault-1.0.0.aab`, see AAB status at the top), release notes = "What's new" above; tester list = `3pandalabs@gmail.com`, `bhatnagar.prachi845@gmail.com`, `anil.s.sv@gmail.com`.
5. **App signing:** Test and release → Setup → App signing → copy **all** SHA-256 fingerprints, add them to `web/src/app/.well-known/assetlinks.json/route.ts`, deploy the web app, check the Digital Asset Links URL above, then install from the test track: no URL bar = verified.
6. **Countries:** United States only. Then promote to Production and submit for review (organization account: no 12-tester/14-day rule). Managed publishing as for the other apps.
