# Global spending + saving apps: features we could adopt (research 2026-12-03)

Web research only (product/help pages, reviews); features may have changed since. Unverified items are marked. Effort assumes our categorised transactions, recurring detection and goals. SV = SpendVault, PV = PennyVault. Already researched earlier (skipped): Qapital, Acorns, Cleo, Monarch, YNAB, Fi, Jar, Jupiter.

## Top 15 (value ÷ effort)

| # | Feature | Seen in | For | Effort | Note |
|---|---|---|---|---|---|
| 1 | Budget month starting on payday (last working day, fortnightly, 4-weekly) | Emma (UK) – help.emma-app.com/en/article/what-is-a-period-in-emma-o5u7bx | SV, PV | S | payday from detected income |
| 2 | Subscription price-rise + duplicate-charge alerts | Emma, Snoop (UK) – emma-app.com/en-us/features/recurring-payments, snoop.app | SV | S | compare to recurring history |
| 3 | "Left to spend" headline (income − upcoming bills − goals − budgets) | PocketGuard (US), Monzo (UK) | SV | S–M | label as estimate |
| 4 | Category + overall targets with a suggested amount from past months | Monzo Targets – monzo.com/blog/targets-in-trends | SV (feeds PV spend_less) | S | |
| 5 | "Naughty merchant" rule: flagged merchants add $X to a goal | Plum (UK) – blog.withplum.com/naughty-rule | PV | S | preset of per_purchase |
| 6 | 1-cent-a-day (365-day) challenge | Monzo – monzo.com/features/1p-saving-challenge | PV | S | daily variant of challenge_52 |
| 7 | Bills-not-covered warning + projected balance | Snoop, Simplifi (US) | SV | M | needs fresh balances |
| 8 | Renewal / notice-deadline alarm + cancel how-to | Finanzguru (DE), Rocket Money (US) | SV (feeds PV cancelled_subscription) | S–M | instructions only |
| 9 | "Save first, then decide" wishlist goal | Up Bank Maybuy (AU) – up.com.au/features/maybuy | PV | S–M | never link retailers |
| 10 | Weather rule | Plum Rainy/Sunny Day – withplum.com/automations | PV | M | SHIPPED 2026-12-03 (spendvault #41, NWS, US only) |
| 11 | Payday split plan across goals (checklist, no money moved) | Monzo Salary Sorter | PV | M | plan only |
| 12 | Monthly report split into fixed vs variable costs | Banksalad (KR) | SV | S | recurring = fixed |
| 13 | Transaction review inbox + budget rollover | Copilot (US) | SV | S each | rollover already exists (0005) |
| 14 | Shared goal, members see only totals | Revolut Group Vaults, Up 2Up, Goodbudget | PV | M–L | SHIPPED 2026-12-03 (household shared goals, #40) |
| 15 | Income/expense summary PDF | Frollo (AU) | SV Plus | M | lender acceptance unverified; FCRA check if we send it ourselves |

Lower value ÷ effort: Tiller-style live Sheets export; peer spending comparison (needs scale; BFI working paper on Status Money, unverified figure); Alipay "scripted saving" story unlocks; annual "year in money" report (Banksalad confirmed; Emma/Monzo unconfirmed); Zaim benefits finder (JP).

## Not adoptable (break PennyVault/SpendVault limits)

1. Fee-based bill negotiation (Rocket Money): outcome fees, ops-heavy.
2. Switching marketplace commissions (Snoop): affiliate model.
3. Locked/boosted interest savings (PiggyVest Safelock, Nubank Caixinha Turbo): holds money, promises returns.
4. Automatic money movement (Up Covers, Kuda Spend+Save, Chip autosave, Revolut/N26/bunq round-up multipliers, Moneybox invested round-ups).
5. Rent reporting / credit scores (Emma): FCRA furnisher; group savings circles (Cowrywise) hold pooled money.

## Picked for the next batch (Anil, 2026-12-03)

SV: #1 payday-start month, #2 price-rise + duplicate alerts, #4 suggested category targets, #12 fixed vs variable report. PV: #5 naughty-merchant preset, #6 1¢/day challenge.
