# SpendVault on Google Play

The Android app is a **Trusted Web Activity** (this folder, Bubblewrap layout copied from SiteVault): Chrome shows `https://spendvault.3pandalabs.com` full screen, without a URL bar, starting at `/dashboard?source=twa`. Every web deploy updates the app immediately. Rebuild the AAB only when the name, icon, colours, start URL, shortcuts or version change.

Package `com.threepandalabs.spendvault` · version 1.0.0 (versionCode 1) · US only at launch.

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

**Short description (77 chars):**

> Forward your statements and receipts. See where every dollar goes, item by item.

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
> PLAN
> • Category budgets with rollover, savings goals and net worth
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

(Optional bank connection is feature-flagged off today. If it is switched on before review, add: "Optionally connect a bank account for read-only transactions and balances through Stripe.")

**Graphics:** icon 512x512 (`android/store_icon.png`, or a "SpendVault by 3PandaLabs" wordmark as SiteVault did), feature graphic 1024x500, 2–8 phone screenshots 1080x1920 of public pages / a demo account with fabricated data. No prices, no Plan page, no real financial data.

## Data safety (draft answers)

Collected and **not shared** with third parties for advertising; all data **encrypted in transit** (HTTPS); users **can request deletion** (in-app Settings → delete account, and /delete-account). No data is sold. Nothing collected for ads or marketing.

| Data type (Play category) | Collected | Why | Notes |
|---|---|---|---|
| Personal info: Name, Email address | Yes, required | Account management, app functionality, communications (alerts/summaries) | |
| Financial info: Purchase history | Yes, required | App functionality, analytics shown to the user | Transactions and receipt line items from forwarded statements, alerts, receipts, uploads, manual cash entries |
| Financial info: Other financial info | Yes, required | App functionality | Statement balances, due dates, card limits, budgets, goals, net worth entries; bank-linked balances/transactions if the user connects a bank |
| Financial info: Credit score / User payment info | No | | We never see card numbers or bank logins |
| Messages: Emails | Yes, required | App functionality | Only emails the user forwards to their SpendVault address (statements, alerts, receipts). Never the inbox |
| Photos and videos / Files and docs | Yes, optional | App functionality | Receipt photos and statement PDFs/CSVs the user uploads; deleted after reading unless the user keeps them |
| App activity: Other user-generated content | Yes, optional | App functionality | Notes, tags, rules, questions asked to "Ask SpendVault" |
| Device or other IDs, Location, Contacts | No | | |

Processors (service providers, not "sharing" under Play's definition): Hetzner (hosting), Cloudflare (web/email routing), Anthropic (reads statement/receipt text and answers questions; not used for training), Stripe (only if a bank is connected through Financial Connections), Resend/AWS SES (sending our emails). Keep this in line with https://spendvault.3pandalabs.com/privacy.

Other App content answers: Ads = **no ads**; target audience = **18+**; not a news app; government app = no; financial features declaration = "personal finance / budgeting, no lending, no payments"; health = no.

## Manual checklist for Anil (Play Console)

1. **Create app:** "SpendVault by 3PandaLabs", App, Free, default language English (US); accept declarations.
2. **App content:** privacy policy URL, account deletion URL, ads = no, app access (provide a demo login with fabricated data for reviewers, as RsvpVault did), target audience 18+, **IARC content rating questionnaire**, financial features declaration, **Data safety** (from the table above).
3. **Store listing:** paste the short/full description, upload icon, feature graphic and screenshots (no prices).
4. **Internal / closed testing:** create a release, upload the signed AAB (path below); tester list = `3pandalabs@gmail.com`, `bhatnagar.prachi845@gmail.com`, `anil.s.sv@gmail.com`.
5. **App signing:** Test and release → Setup → App signing → copy **all** SHA-256 fingerprints, add them to `web/src/app/.well-known/assetlinks.json/route.ts`, deploy the web app, check the Digital Asset Links URL above, then install from the test track: no URL bar = verified.
6. **Countries:** United States only. Then promote to Production and submit for review (organization account: no 12-tester/14-day rule). Managed publishing as for the other apps.
