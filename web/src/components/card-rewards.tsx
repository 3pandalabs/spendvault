"use client";

// Card rewards step 1 (0025, ROUTES.md "Card rewards"): what the user's OWN cards
// earn. No referral links, no offers, never a card the user doesn't hold. Copy is
// facts and estimates only ("earns about"); it never tells anyone to apply.
// Styles: app/(app)/app.css.

import { Gift, Pencil, Sparkles } from "lucide-react";
import { useState } from "react";
import { delay, InfoTip } from "@/components/app-ui";
import { CategoryChip } from "@/components/bits";
import { ErrorText, LoadError, Panel, PanelTitle, selectClass, Skeleton, Spinner } from "@/components/common";
import { PlusRequiredNote } from "@/components/plus";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { deleteCardRewards, errorMessage, getCardCatalog, getCardRewards, putCardRewards } from "@/lib/api";
import { fmtDate, money } from "@/lib/format";
import { useAsync } from "@/lib/hooks";
import type { CardCatalog, CardCatalogEntry, CardRewards, CardRewardsCard, RewardProfileInput, RewardUnit } from "@/lib/types";

const rateText = (rate: number, unit: RewardUnit) => (unit === "cashback" ? `${rate}%` : `${rate}x`);

/** "3% dining · 2% everything else" for a profile or catalog card. */
function ratesSummary(p: { rewardUnit: RewardUnit; baseRate: number; categoryRates: Partial<Record<string, number>>; merchantRates: Array<{ label: string; rate: number }> }, labels: Map<string, string>) {
  const parts = [
    ...p.merchantRates.map((m) => `${rateText(m.rate, p.rewardUnit)} ${m.label}`),
    ...Object.entries(p.categoryRates)
      .filter(([, r]) => r !== undefined && r !== p.baseRate)
      .sort((a, b) => (b[1] ?? 0) - (a[1] ?? 0))
      .map(([k, r]) => `${rateText(r ?? 0, p.rewardUnit)} ${(labels.get(k) ?? k).toLowerCase()}`),
  ];
  return [...parts, `${rateText(p.baseRate, p.rewardUnit)} everything else`].join(" · ");
}

export function CardRewardsSection() {
  const rewards = useAsync(getCardRewards, "card-rewards");
  const catalog = useAsync(getCardCatalog, "card-catalog");
  if (rewards.error) return <LoadError error={rewards.error} onRetry={rewards.reload} />;
  if (catalog.error) return <LoadError error={catalog.error} onRetry={catalog.reload} />;
  if (!rewards.data || !catalog.data) return <Skeleton className="h-48" />;
  const r = rewards.data;
  const cat = catalog.data;
  if (!r.cards.length) {
    return (
      <Panel className="spa-in" style={delay(0.1)}>
        <RewardsTitle asOf={cat.asOf} hasCatalog={cat.items.length > 0} />
        <p className="text-sm text-fg-muted">No credit cards yet. Once a card statement or alert comes in, you can set its rewards here.</p>
      </Panel>
    );
  }
  return (
    <div className="space-y-4">
      <RewardsCardsPanel r={r} catalog={cat} onChange={rewards.reload} />
      <UseForPanel r={r} />
      <MissedPanel r={r} />
    </div>
  );
}

// India users get an empty catalog (US cards only, ROUTES.md "India users"): custom rates only, ₹ / paise wording.
function RewardsTitle({ asOf, hasCatalog }: { asOf: string; hasCatalog: boolean }) {
  return (
    <PanelTitle
      aside={
        <InfoTip label="About these estimates">
          Estimates from the rates you set and your card spending in the last 90 days.{" "}
          {hasCatalog ? <>Catalog rates as of {fmtDate(asOf)} are simplified (rotating and activation bonuses count at the base rate); check your card&apos;s terms. </> : null}Nothing here is an offer or advice.
        </InfoTip>
      }
    >
      <span className="inline-flex items-center gap-2">
        <Gift className="size-4 text-amber-300" aria-hidden /> Rewards
      </span>
    </PanelTitle>
  );
}

function RewardsCardsPanel({ r, catalog, onChange }: { r: CardRewards; catalog: CardCatalog; onChange: () => void }) {
  const [editing, setEditing] = useState<string | null>(null);
  const labels = new Map(catalog.categories.map((c) => [c.key, c.label]));
  const cur = r.currency;
  return (
    <Panel className="spa-in" style={delay(0.1)}>
      <RewardsTitle asOf={catalog.asOf} hasCatalog={catalog.items.length > 0} />
      <ul className="space-y-3">
        {r.cards.map((c) => (
          <li key={c.accountId} className="rounded-xl border border-white/10 bg-white/[0.02] p-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="break-words font-medium">{c.label}</p>
                <p className="text-xs text-fg-muted">{c.profile ? c.profile.name : "Rewards not set"}</p>
              </div>
              {editing !== c.accountId ? (
                <Button size="sm" variant="outline" onClick={() => setEditing(c.accountId)}>
                  <Pencil aria-hidden /> {c.profile ? "Edit rates" : "Set rewards"}
                </Button>
              ) : null}
            </div>
            {c.profile ? <CardFacts c={c} cur={cur} labels={labels} /> : null}
            {!c.profile && c.suggestedCatalogKey && editing !== c.accountId ? (
              <Suggestion c={c} entry={catalog.items.find((x) => x.key === c.suggestedCatalogKey)} onSaved={onChange} />
            ) : null}
            {editing === c.accountId ? (
              <RewardsEditor
                c={c}
                cur={cur}
                catalog={catalog}
                onDone={() => {
                  setEditing(null);
                  onChange();
                }}
                onCancel={() => setEditing(null)}
              />
            ) : null}
          </li>
        ))}
      </ul>
      {r.flatExample ? (
        <p className="mt-3 rounded-xl border border-white/10 bg-white/[0.02] p-3 text-sm text-fg-muted">
          For comparison: a flat {r.flatExample.ratePct}% cash-back card would have earned about {money(r.flatExample.monthly, cur)}/month on this spending
          (example rate). Your cards with rates set earn about {money(r.flatExample.currentMonthly, cur)}/month on it.
        </p>
      ) : null}
      <p className="mt-3 text-xs text-fg-muted">{r.note}</p>
    </Panel>
  );
}

function CardFacts({ c, cur, labels }: { c: CardRewardsCard; cur: string; labels: Map<string, string> }) {
  const p = c.profile!;
  return (
    <div className="mt-2 space-y-1 text-sm">
      <p className="text-xs text-fg-muted">{ratesSummary(p, labels)}</p>
      <p>
        {c.spend > 0 ? (
          <>
            Earns about <span className="font-medium tabular">{money(c.monthlyRewards, cur)}</span>/month
            <span className="text-fg-muted">
              {" "}
              (about {c.effectivePct}% on {money(c.monthlySpend, cur)}/month of spending)
            </span>
          </>
        ) : (
          <span className="text-fg-muted">No spending on this card in the last 90 days.</span>
        )}
      </p>
      {c.annualFee ? (
        <p className="text-xs">
          Annual fee {money(c.annualFee, cur)}: estimated rewards {money(c.annualRewards, cur)}/year,{" "}
          {(c.annualNet ?? 0) >= 0 ? (
            <span className="text-down">about {money(c.annualNet, cur)} more than the fee</span>
          ) : (
            <span className="text-amber-200">about {money(Math.abs(c.annualNet ?? 0), cur)} less than the fee</span>
          )}{" "}
          <span className="text-fg-muted">(credits and perks not counted).</span>
        </p>
      ) : null}
      {p.asOf ? <p className="text-xs text-fg-muted">Rates as of {fmtDate(p.asOf)}, check your card&apos;s terms.</p> : null}
    </div>
  );
}

/** A hint from the account label. Nothing is saved until the user says yes. */
function Suggestion({ c, entry, onSaved }: { c: CardRewardsCard; entry: CardCatalogEntry | undefined; onSaved: () => void }) {
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  if (!entry) return null;
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 text-sm">
      <span className="text-fg-muted">Is this your {entry.name}?</span>
      <Button
        size="sm"
        variant="dark"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          setErr(null);
          try {
            await putCardRewards(c.accountId, { catalogKey: entry.key });
            onSaved();
          } catch (e) {
            setErr(errorMessage(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? <Spinner /> : null} Yes, use its rates
      </Button>
      {err ? <ErrorText>{err}</ErrorText> : null}
    </div>
  );
}

const num = (s: string): number | null => {
  const t = s.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? n : NaN;
};

function RewardsEditor({ c, cur, catalog, onDone, onCancel }: { c: CardRewardsCard; cur: string; catalog: CardCatalog; onDone: () => void; onCancel: () => void }) {
  const p = c.profile;
  const hasCatalog = catalog.items.length > 0;
  const [key, setKey] = useState<string>(p ? (p.catalogKey ?? "custom") : (c.suggestedCatalogKey ?? (hasCatalog ? "" : "custom")));
  const inr = cur === "INR";
  const perUnit = inr ? "per ₹1" : "per $1";
  const entry = catalog.items.find((x) => x.key === key);
  const [unit, setUnit] = useState<RewardUnit>(p?.rewardUnit ?? "cashback");
  const [base, setBase] = useState(p && !p.catalogKey ? String(p.baseRate) : "1");
  const [rates, setRates] = useState<Record<string, string>>(
    p && !p.catalogKey ? Object.fromEntries(Object.entries(p.categoryRates).map(([k, v]) => [k, String(v)])) : {},
  );
  const [pointValue, setPointValue] = useState(String(p?.pointValueCents ?? 1));
  const [fee, setFee] = useState(p?.annualFee != null ? String(p.annualFee) : "");
  const [feeTouched, setFeeTouched] = useState(Boolean(p));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const labels = new Map(catalog.categories.map((x) => [x.key, x.label]));
  const issuers = [...new Set(catalog.items.map((x) => x.issuer))];
  const showPoints = entry ? entry.rewardUnit === "points" : key === "custom" && unit === "points";
  const feeValue = feeTouched ? fee : entry?.annualFee != null ? String(entry.annualFee) : fee;

  async function save() {
    setErr(null);
    const pv = num(pointValue);
    const f = num(feeValue);
    if (Number.isNaN(pv) || Number.isNaN(f)) return setErr("Use numbers only.");
    let body: RewardProfileInput;
    if (entry) {
      body = { catalogKey: entry.key, annualFee: f, ...(entry.rewardUnit === "points" && pv !== null ? { pointValueCents: pv } : {}) };
    } else if (key === "custom") {
      const b = num(base);
      if (b === null || Number.isNaN(b)) return setErr("Enter the base rate.");
      const categoryRates: Record<string, number> = {};
      for (const [k, v] of Object.entries(rates)) {
        const n = num(v);
        if (Number.isNaN(n)) return setErr("Use numbers only.");
        if (n !== null) categoryRates[k] = n;
      }
      body = { catalogKey: null, rewardUnit: unit, baseRate: b, categoryRates, annualFee: f, ...(unit === "points" && pv !== null ? { pointValueCents: pv } : {}) };
    } else {
      return setErr("Pick your card or enter custom rates.");
    }
    setBusy(true);
    try {
      await putCardRewards(c.accountId, body);
      onDone();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  async function remove() {
    setBusy(true);
    setErr(null);
    try {
      await deleteCardRewards(c.accountId);
      onDone();
    } catch (e) {
      setErr(errorMessage(e));
      setBusy(false);
    }
  }

  const id = (s: string) => `rw-${c.accountId}-${s}`;
  return (
    <div className="mt-3 space-y-3 border-t border-white/10 pt-3">
      {hasCatalog ? (
      <div className="space-y-1.5">
        <label htmlFor={id("card")} className="text-sm font-medium text-zinc-300">
          Which card is this?
        </label>
        <select id={id("card")} className={selectClass} value={key} onChange={(e) => setKey(e.target.value)}>
          <option value="">Choose…</option>
          {issuers.map((iss) => (
            <optgroup key={iss} label={iss}>
              {catalog.items
                .filter((x) => x.issuer === iss)
                .map((x) => (
                  <option key={x.key} value={x.key}>
                    {x.name}
                  </option>
                ))}
            </optgroup>
          ))}
          <option value="custom">Not listed: enter my card&apos;s rates</option>
        </select>
      </div>
      ) : (
        <p className="text-sm text-fg-muted">Enter your card&apos;s reward rates from its terms.</p>
      )}

      {entry ? (
        <div className="space-y-1 text-xs text-fg-muted">
          <p className="text-sm text-fg">{ratesSummary(entry, labels)}</p>
          {entry.notes.map((n) => (
            <p key={n}>{n}</p>
          ))}
          <p>Rates as of {fmtDate(catalog.asOf)}, check your card&apos;s terms.</p>
        </div>
      ) : null}

      {key === "custom" ? (
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label htmlFor={id("unit")} className="text-sm font-medium text-zinc-300">
                Rewards are
              </label>
              <select id={id("unit")} className={selectClass} value={unit} onChange={(e) => setUnit(e.target.value as RewardUnit)}>
                <option value="cashback">Cash back (%)</option>
                <option value="points">Points or miles ({perUnit})</option>
              </select>
            </div>
            <div className="space-y-1.5">
              <label htmlFor={id("base")} className="text-sm font-medium text-zinc-300">
                Base rate {unit === "cashback" ? "(%)" : `(points ${perUnit})`}
              </label>
              <Input id={id("base")} inputMode="decimal" value={base} onChange={(e) => setBase(e.target.value)} />
            </div>
          </div>
          <div>
            <p className="mb-1.5 text-sm font-medium text-zinc-300">Higher rates by category (leave blank for the base rate)</p>
            <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {catalog.categories.map((x) => (
                <label key={x.key} className="flex items-center justify-between gap-2 text-sm">
                  <CategoryChip category={x.key} className="min-w-0" />
                  <Input
                    aria-label={`${x.label} rate`}
                    inputMode="decimal"
                    className="h-9 w-20"
                    value={rates[x.key] ?? ""}
                    onChange={(e) => setRates((r) => ({ ...r, [x.key]: e.target.value }))}
                  />
                </label>
              ))}
            </div>
          </div>
        </div>
      ) : null}

      {key ? (
        <div className="grid gap-3 sm:grid-cols-2">
          {showPoints ? (
            <div className="space-y-1.5">
              <label htmlFor={id("pv")} className="text-sm font-medium text-zinc-300">
                One point is worth ({inr ? "paise" : "¢"})
              </label>
              <Input id={id("pv")} inputMode="decimal" value={pointValue} onChange={(e) => setPointValue(e.target.value)} />
            </div>
          ) : null}
          <div className="space-y-1.5">
            <label htmlFor={id("fee")} className="text-sm font-medium text-zinc-300">
              Annual fee (blank = none)
            </label>
            <Input
              id={id("fee")}
              inputMode="decimal"
              value={feeValue}
              onChange={(e) => {
                setFeeTouched(true);
                setFee(e.target.value);
              }}
            />
          </div>
        </div>
      ) : null}

      {err ? <ErrorText>{err}</ErrorText> : null}
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={busy || !key} onClick={save}>
          {busy ? <Spinner /> : null} Save
        </Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        {p ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={remove}>
            Remove rates
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** "Use this card for…" chips: categories where one of the user's cards earns the most. */
function UseForPanel({ r }: { r: CardRewards }) {
  const profiled = r.cards.filter((c) => c.profile);
  if (profiled.length < 2) {
    if (profiled.length === 1) {
      return (
        <Panel className="spa-in" style={delay(0.15)}>
          <PanelTitle>Use this card for…</PanelTitle>
          <p className="text-sm text-fg-muted">Set rates for another of your cards to see which one earns more where.</p>
        </Panel>
      );
    }
    return null;
  }
  const best = r.bestByCategory.filter((b) => !b.tie);
  return (
    <Panel className="spa-in" style={delay(0.15)}>
      <PanelTitle>Use this card for…</PanelTitle>
      <ul className="space-y-3">
        {profiled.map((c) => {
          const mine = best.filter((b) => b.accountId === c.accountId);
          if (!mine.length) return null;
          return (
            <li key={c.accountId}>
              <p className="text-sm font-medium">{c.label}</p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {mine.map((b) => (
                  <span key={b.category} className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/[0.04] px-2.5 py-1 text-xs">
                    <CategoryChip category={b.category} className="text-xs" />
                    <span className="text-fg-muted tabular">about {b.ratePct}%</span>
                  </span>
                ))}
              </div>
            </li>
          );
        })}
      </ul>
      {r.bestByCategory.some((b) => b.tie) ? <p className="mt-3 text-xs text-fg-muted">Everything else earns about the same on any of these cards.</p> : null}
    </Panel>
  );
}

function MissedPanel({ r }: { r: CardRewards }) {
  const profiled = r.cards.filter((c) => c.profile).length;
  if (profiled < 2) return null;
  const cur = r.currency;
  return (
    <Panel className="spa-in" style={delay(0.2)}>
      <PanelTitle aside={r.missed && r.missed.monthly > 0 ? <Badge variant="warn">about {money(r.missed.monthly, cur)}/month</Badge> : null}>
        <span className="inline-flex items-center gap-2">
          <Sparkles className="size-4 text-amber-300" aria-hidden /> Missed rewards (last 90 days)
        </span>
      </PanelTitle>
      {r.missedLocked || !r.missed ? (
        <PlusRequiredNote feature="card_rewards_history" />
      ) : r.missed.items.length === 0 ? (
        <p className="text-sm text-fg-muted">Each purchase went on the card that earns the most for it, as far as your rates show.</p>
      ) : (
        <ul className="divide-y divide-line">
          {r.missed.items.map((i) => (
            <li key={`${i.category}-${i.fromAccountId}-${i.toAccountId}`} className="flex flex-wrap items-start justify-between gap-2 py-2 text-sm">
              <div className="min-w-0">
                <CategoryChip category={i.category} />
                <p className="text-xs text-fg-muted">
                  {money(i.spend, cur)} on {i.fromLabel} (about {i.fromPct}%). {i.toLabel} earns about {i.toPct}% there.
                </p>
              </div>
              <span className="shrink-0 text-right font-medium tabular">
                {money(i.missed, cur)}
                <span className="block text-xs font-normal text-fg-muted">about {money(i.monthlyMissed, cur)}/month</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
