"use client";

// Card batch 2 (0026) on the Cards page: Due & closing, Utilization, Interest & fees,
// Sign-up bonus, the balance-transfer calculator, and the utilization threshold setting.
// Copy states facts and estimates only ("about", "estimate", "check your card's terms").
// Kept apart from components/cards.tsx (dues) and the rewards section on purpose.

import { CalendarClock, Calculator, Gauge, Gift, Percent, Trash2 } from "lucide-react";
import { useState } from "react";
import { delay, InfoTip, parseAmount, ProgressBar } from "@/components/app-ui";
import { EmptyState, ErrorText, Field, LoadError, Panel, PanelTitle, selectClass, Skeleton, Spinner } from "@/components/common";
import { PlusBadge, PlusRequiredNote } from "@/components/plus";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { calcBalanceTransfer, deleteCardBonus, errorMessage, getCardFees, getCardsOverview, isPlusRequired, listCardBonuses, setCardApr, setCardBonus, updateMe } from "@/lib/api";
import type { BalanceTransferResult, CardBonus, CardOverview, CardsOverview } from "@/lib/cardTypes";
import { fmtDate, money, moneyExact } from "@/lib/format";
import { useAsync } from "@/lib/hooks";
import { useSession } from "@/lib/session";

const pctText = (r: number | null) => (r == null ? "—" : `${Math.round(r * 100)}%`);
const barStatus = (r: number, threshold: number | null): "ok" | "near" | "over" => (threshold != null && r * 100 > threshold ? "over" : r >= 0.3 ? "near" : "ok");

/** All four card sections, sharing one GET /cards/overview. */
export function CardBatch2Sections() {
  const ov = useAsync(getCardsOverview, "cards-overview");
  if (ov.error) return <LoadError error={ov.error} onRetry={ov.reload} />;
  if (!ov.data) return <Skeleton className="h-40 rounded-2xl" />;
  const data = ov.data;
  if (!data.items.length)
    return (
      <EmptyState
        icon={<CalendarClock aria-hidden />}
        title="No card statements yet"
        body="Forward or upload a credit card statement and this page shows its closing date, utilization and interest estimate."
      />
    );
  return (
    <>
      <DueClosingSection data={data} />
      <UtilizationSection data={data} />
      <InterestFeesSection data={data} onAprSaved={ov.reload} />
      <SignupBonusSection cards={data.items} />
    </>
  );
}

// ---------------------------------------------------------------- due & closing

function DueClosingSection({ data }: { data: CardsOverview }) {
  return (
    <Panel className="spa-in" style={delay(0.05)}>
      <PanelTitle
        aside={
          <InfoTip label="About closing dates">
            The closing date is when the issuer makes your statement, and the balance on it is usually what gets reported to the credit bureaus. We estimate the next one from your past statements. Paying before it is optional; the due date is what avoids late fees.
          </InfoTip>
        }
      >
        <span className="inline-flex items-center gap-2">
          <CalendarClock className="size-4 text-amber-300" aria-hidden /> Due &amp; closing
        </span>
      </PanelTitle>
      <ul className="space-y-3">
        {data.items.map((c) => (
          <li key={c.accountId} className="rounded-xl border border-white/10 bg-white/[0.02] p-3">
            <p className="min-w-0 break-words font-medium">{c.label}</p>
            <dl className="mt-2 grid grid-cols-2 gap-2 text-xs sm:grid-cols-4">
              <div>
                <dt className="text-fg-muted">Last closing</dt>
                <dd>{fmtDate(c.closing.lastClosingDate)}</dd>
              </div>
              <div>
                <dt className="text-fg-muted">Next closing{c.closing.estimated ? " (estimate)" : ""}</dt>
                <dd>
                  {fmtDate(c.closing.nextClosingDate)}
                  {c.closing.daysUntilClosing != null ? <span className="text-fg-muted"> · in {c.closing.daysUntilClosing} days</span> : null}
                </dd>
              </div>
              <div>
                <dt className="text-fg-muted">Payment due</dt>
                <dd>{fmtDate(c.dueDate)}</dd>
              </div>
              <div>
                <dt className="text-fg-muted">Balance now{c.closing.currentBalanceSource === "estimate" ? " (about)" : ""}</dt>
                <dd className="tabular">{moneyExact(c.closing.currentBalance, c.currency)}</dd>
              </div>
            </dl>
            {c.closing.payByDate ? (
              <p className="mt-2 text-xs text-fg-muted">
                Paying by {fmtDate(c.closing.payByDate)} (2 days before closing) means a lower balance is likely to be reported. For information only; check your card&apos;s terms.
              </p>
            ) : null}
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs text-fg-muted">
        {data.threshold != null
          ? `You get a reminder a few days before closing when a card's balance is above ${data.threshold}% of its limit.`
          : "Closing reminders are off (Settings → Card alerts)."}
      </p>
    </Panel>
  );
}

// ---------------------------------------------------------------- utilization

function UtilizationSection({ data }: { data: CardsOverview }) {
  const { overall, threshold } = data;
  return (
    <Panel className="spa-in" style={delay(0.08)}>
      <PanelTitle
        aside={
          <InfoTip label="About utilization">
            Utilization is the balance divided by the credit limit. We use a linked balance when it is at most 7 days old, otherwise the latest statement. The limit comes from your statements.
          </InfoTip>
        }
      >
        <span className="inline-flex items-center gap-2">
          <Gauge className="size-4 text-amber-300" aria-hidden /> Utilization
        </span>
      </PanelTitle>
      {overall.cards >= 2 && overall.ratio != null ? (
        <div className="mb-3">
          <div className="mb-1 flex justify-between text-sm">
            <span>All cards</span>
            <span className="tabular">
              {money(overall.balance, overall.currency)} of {money(overall.limit, overall.currency)} · {pctText(overall.ratio)}
            </span>
          </div>
          <ProgressBar value={overall.ratio} status={barStatus(overall.ratio, threshold)} label="Overall utilization" />
        </div>
      ) : null}
      <ul className="space-y-3">
        {data.items.map((c) => (
          <UtilRow key={c.accountId} c={c} threshold={threshold} />
        ))}
      </ul>
      <p className="mt-3 text-xs text-fg-muted">
        {threshold != null ? `Alert level: ${threshold}% (change it in Settings).` : "Utilization alerts are off (Settings → Card alerts)."}
      </p>
    </Panel>
  );
}

function UtilRow({ c, threshold }: { c: CardOverview; threshold: number | null }) {
  const u = c.utilization;
  return (
    <li className="rounded-xl border border-white/10 bg-white/[0.02] p-3">
      <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
        <span className="min-w-0 break-words font-medium">{c.label}</span>
        <span className="tabular text-xs text-fg-muted">
          {moneyExact(u.balance, c.currency)} of {moneyExact(u.limit, c.currency)}
          {u.source ? ` · ${u.source === "linked" ? "linked balance" : "statement"}` : ""}
        </span>
      </div>
      {u.ratio != null ? (
        <div className="mt-2">
          <div className="mb-1 flex justify-between text-xs">
            <span className="text-fg-muted">Utilization</span>
            <span className="tabular">{pctText(u.ratio)}</span>
          </div>
          <ProgressBar value={u.ratio} status={barStatus(u.ratio, threshold)} label={`${c.label} utilization`} />
        </div>
      ) : (
        <p className="mt-1 text-xs text-fg-muted">No credit limit found on this card&apos;s statements yet.</p>
      )}
      {u.limitIncreaseHint && threshold != null ? (
        <p className="mt-2 text-xs text-fg-muted">
          Above {threshold}% on the last {u.statementsOver} statements. You could ask your issuer about a credit limit increase.
        </p>
      ) : null}
    </li>
  );
}

// ---------------------------------------------------------------- interest & fees

function InterestFeesSection({ data, onAprSaved }: { data: CardsOverview; onAprSaved: () => void }) {
  const fees = useAsync(getCardFees, "card-fees");
  const locked = fees.error && isPlusRequired(fees.error);
  return (
    <Panel className="spa-in" style={delay(0.11)}>
      <PanelTitle
        aside={
          <InfoTip label="About the interest estimate">
            Estimated monthly interest = balance × APR ÷ 12. Real interest uses your average daily balance, so treat it as an estimate and check your card&apos;s terms.
          </InfoTip>
        }
      >
        <span className="inline-flex items-center gap-2">
          <Percent className="size-4 text-amber-300" aria-hidden /> Interest &amp; fees
        </span>
      </PanelTitle>
      <ul className="space-y-3">
        {data.items.map((c) => (
          <InterestRow key={c.accountId} c={c} onSaved={onAprSaved} />
        ))}
      </ul>
      <div className="mt-4">
        <h3 className="mb-2 flex items-center gap-2 text-sm font-semibold">
          Fees by card, last 12 months <PlusBadge />
        </h3>
        {locked ? (
          <PlusRequiredNote feature="card_history" />
        ) : fees.error ? (
          <LoadError error={fees.error} onRetry={fees.reload} />
        ) : !fees.data ? (
          <Skeleton className="h-16 rounded-xl" />
        ) : !fees.data.items.length ? (
          <p className="text-sm text-fg-muted">No card fees or interest found in the last 12 months.</p>
        ) : (
          <ul className="space-y-2">
            {fees.data.items.map((f) => (
              <li key={f.accountId} className="rounded-xl border border-white/10 bg-white/[0.02] p-3 text-sm">
                <div className="flex flex-wrap justify-between gap-2">
                  <span className="min-w-0 break-words font-medium">{f.label}</span>
                  <span className="tabular">{moneyExact(f.total, fees.data!.currency)}</span>
                </div>
                <ul className="mt-1 space-y-0.5 text-xs text-fg-muted">
                  {f.byType.map((t) => (
                    <li key={t.type} className="flex justify-between gap-2">
                      <span>
                        {t.label} ({t.count})
                      </span>
                      <span className="tabular">{moneyExact(t.amount, fees.data!.currency)}</span>
                    </li>
                  ))}
                </ul>
                {f.notes.map((n) => (
                  <p key={n} className="mt-1 text-xs text-amber-100/90">
                    {n}
                  </p>
                ))}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Panel>
  );
}

function InterestRow({ c, onSaved }: { c: CardOverview; onSaved: () => void }) {
  const i = c.interest;
  const [apr, setApr] = useState(c.interest.aprSource === "user" && i.apr != null ? String(i.apr) : "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const parsed = apr.trim() === "" ? null : Number(apr);
  const valid = parsed === null || (Number.isFinite(parsed) && parsed >= 0 && parsed < 100);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      await setCardApr(c.accountId, parsed === null ? null : Math.round(parsed * 100) / 100);
      onSaved();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <li className="rounded-xl border border-white/10 bg-white/[0.02] p-3 text-sm">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="min-w-0 break-words font-medium">{c.label}</span>
        <span className="text-xs text-fg-muted">
          {i.apr != null ? `APR ${i.apr}% (${i.aprSource === "user" ? "yours" : "from statement"})` : "APR not known yet"}
        </span>
      </div>
      {i.apr != null ? (
        <div className="mt-1 space-y-0.5 text-xs text-fg-muted">
          {i.carriedBalance != null && i.carriedBalance > 0 ? (
            <p>
              Carrying about {moneyExact(i.carriedBalance, c.currency)} costs about {moneyExact(i.estMonthlyInterest, c.currency)} a month in interest (estimate).
            </p>
          ) : i.carriedBalance === 0 ? (
            <p>The statement balance looks paid, so no interest is expected on it (check your card&apos;s terms).</p>
          ) : null}
          {i.fullPayAvoidsMonthly != null ? (
            <p>Paying the full statement balance avoids about {moneyExact(i.fullPayAvoidsMonthly, c.currency)}/month in interest.</p>
          ) : null}
        </div>
      ) : null}
      <form
        className="mt-2 flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (valid) void save();
        }}
      >
        <Field label="Your purchase APR (%)" htmlFor={`apr-${c.accountId}`} className="min-w-0 w-40" hint={i.statementApr != null ? `Statement says ${i.statementApr}%` : "Optional"}>
          <Input id={`apr-${c.accountId}`} inputMode="decimal" value={apr} onChange={(e) => setApr(e.target.value.replace(/[^0-9.]/g, ""))} />
        </Field>
        <Button type="submit" variant="outline" size="sm" disabled={!valid || busy}>
          {busy ? <Spinner /> : null} Save
        </Button>
      </form>
      <ErrorText>{error}</ErrorText>
    </li>
  );
}

// ---------------------------------------------------------------- sign-up bonus

const STATUS: Record<CardBonus["status"], { text: string; variant: "good" | "warn" | "bad" | "info" }> = {
  reached: { text: "Target reached", variant: "good" },
  on_track: { text: "On pace", variant: "info" },
  behind: { text: "Behind pace", variant: "warn" },
  missed: { text: "Deadline passed", variant: "bad" },
};

function SignupBonusSection({ cards }: { cards: CardOverview[] }) {
  const bonuses = useAsync(listCardBonuses, "card-bonuses");
  const locked = bonuses.error && isPlusRequired(bonuses.error);
  const items = bonuses.data?.items ?? [];
  const free = cards.filter((c) => !items.some((b) => b.accountId === c.accountId));
  return (
    <Panel className="spa-in" style={delay(0.14)}>
      <PanelTitle
        aside={
          <InfoTip label="About the bonus tracker">
            Counts purchases on that card since the start date, minus refunds. Payments, fees, cash advances and balance transfers don&apos;t count. The issuer&apos;s own count decides; check your card&apos;s terms.
          </InfoTip>
        }
      >
        <span className="inline-flex items-center gap-2">
          <Gift className="size-4 text-amber-300" aria-hidden /> Sign-up bonus <PlusBadge />
        </span>
      </PanelTitle>
      {locked ? (
        <PlusRequiredNote feature="signup_bonus" />
      ) : bonuses.error ? (
        <LoadError error={bonuses.error} onRetry={bonuses.reload} />
      ) : !bonuses.data ? (
        <Skeleton className="h-16 rounded-xl" />
      ) : (
        <>
          {items.length ? (
            <ul className="mb-3 space-y-3">
              {items.map((b) => (
                <BonusRow key={b.id} b={b} onChange={bonuses.reload} />
              ))}
            </ul>
          ) : (
            <p className="mb-3 text-sm text-fg-muted">Track the spend target for a new card&apos;s sign-up bonus. You get an alert a week before the deadline if it isn&apos;t reached.</p>
          )}
          {free.length ? <BonusForm cards={free} onSaved={bonuses.reload} /> : null}
        </>
      )}
    </Panel>
  );
}

function BonusRow({ b, onChange }: { b: CardBonus; onChange: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const s = STATUS[b.status];
  return (
    <li className="rounded-xl border border-white/10 bg-white/[0.02] p-3 text-sm">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="break-words font-medium">{b.label}</p>
          <p className="break-words text-xs text-fg-muted">{b.description}</p>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant={s.variant}>{s.text}</Badge>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label={`Remove the bonus tracker for ${b.label}`}
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                await deleteCardBonus(b.accountId);
                onChange();
              } catch (e) {
                setError(errorMessage(e));
              } finally {
                setBusy(false);
              }
            }}
          >
            <Trash2 className="size-4" />
          </Button>
        </div>
      </div>
      <div className="mt-2">
        <div className="mb-1 flex justify-between text-xs">
          <span className="text-fg-muted">
            {moneyExact(b.spent, b.currency)} of {moneyExact(b.spendTarget, b.currency)}
          </span>
          <span className="tabular">{b.percent}%</span>
        </div>
        <ProgressBar value={b.percent / 100} status={b.status === "reached" ? "ok" : b.status === "missed" ? "over" : "near"} label={`${b.label} bonus progress`} />
      </div>
      {b.status === "on_track" || b.status === "behind" ? (
        <p className="mt-2 text-xs text-fg-muted">
          About {moneyExact(b.remaining, b.currency)} more by {fmtDate(b.deadline)} ({b.daysLeft} days left
          {b.perDayNeeded != null ? `, about ${moneyExact(b.perDayNeeded, b.currency)} a day` : ""}).
        </p>
      ) : (
        <p className="mt-2 text-xs text-fg-muted">
          {fmtDate(b.startDate)} to {fmtDate(b.deadline)}
        </p>
      )}
      <ErrorText>{error}</ErrorText>
    </li>
  );
}

function BonusForm({ cards, onSaved }: { cards: CardOverview[]; onSaved: () => void }) {
  const [accountId, setAccountId] = useState(cards[0]?.accountId ?? "");
  const [description, setDescription] = useState("");
  const [target, setTarget] = useState("");
  const [start, setStart] = useState("");
  const [deadline, setDeadline] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const amount = parseAmount(target);
  const valid = Boolean(accountId && description.trim() && amount && amount > 0 && start && deadline && deadline >= start);
  const selected = cards.some((c) => c.accountId === accountId) ? accountId : (cards[0]?.accountId ?? "");

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!valid || !amount) return;
    setBusy(true);
    setError(null);
    try {
      await setCardBonus(selected, { description: description.trim(), spendTarget: amount, startDate: start, deadline });
      setDescription("");
      setTarget("");
      onSaved();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-3 sm:grid-cols-2">
      <Field label="Card" htmlFor="bonus-card">
        <select id="bonus-card" className={selectClass} value={selected} onChange={(e) => setAccountId(e.target.value)}>
          {cards.map((c) => (
            <option key={c.accountId} value={c.accountId}>
              {c.label}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Bonus (your words)" htmlFor="bonus-desc">
        <Input id="bonus-desc" maxLength={200} placeholder="e.g. 60,000 points" value={description} onChange={(e) => setDescription(e.target.value)} />
      </Field>
      <Field label="Spend target" htmlFor="bonus-target">
        <Input id="bonus-target" inputMode="decimal" placeholder="4,000" value={target} onChange={(e) => setTarget(e.target.value)} />
      </Field>
      <div className="grid grid-cols-2 gap-2">
        <Field label="Start date" htmlFor="bonus-start">
          <Input id="bonus-start" type="date" value={start} onChange={(e) => setStart(e.target.value)} />
        </Field>
        <Field label="Deadline" htmlFor="bonus-deadline">
          <Input id="bonus-deadline" type="date" value={deadline} onChange={(e) => setDeadline(e.target.value)} />
        </Field>
      </div>
      <div className="sm:col-span-2">
        <Button type="submit" disabled={!valid || busy}>
          {busy ? <Spinner /> : null} Track this bonus
        </Button>
        <ErrorText>{error}</ErrorText>
      </div>
    </form>
  );
}

// ---------------------------------------------------------------- balance-transfer calculator

const BT_FIELDS = [
  { key: "balance", label: "Balance to move", hint: "", placeholder: "5,000" },
  { key: "currentApr", label: "Current APR (%)", hint: "", placeholder: "24.99" },
  { key: "transferFeePct", label: "Transfer fee (%)", hint: "Often 3–5%", placeholder: "3" },
  { key: "promoApr", label: "Promo APR (%)", hint: "", placeholder: "0" },
  { key: "promoMonths", label: "Promo months", hint: "", placeholder: "15" },
  { key: "monthlyPayment", label: "Monthly payment", hint: "", placeholder: "300" },
] as const;
type BtKey = (typeof BT_FIELDS)[number]["key"];

export function BalanceTransferCalculator({ currency }: { currency: string }) {
  const [v, setV] = useState<Record<BtKey, string>>({ balance: "", currentApr: "", transferFeePct: "3", promoApr: "0", promoMonths: "", monthlyPayment: "" });
  const [res, setRes] = useState<BalanceTransferResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nums = Object.fromEntries(BT_FIELDS.map((f) => [f.key, v[f.key].trim() === "" ? NaN : Number(v[f.key].replace(/,/g, ""))])) as Record<BtKey, number>;
  const valid = BT_FIELDS.every((f) => Number.isFinite(nums[f.key])) && nums.balance > 0 && nums.monthlyPayment > 0 && Number.isInteger(nums.promoMonths);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!valid) return;
    setBusy(true);
    setError(null);
    try {
      setRes(await calcBalanceTransfer(nums));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  const m = (n: number | null) => (n == null ? "not paid off within 50 years" : `${n} month${n === 1 ? "" : "s"}`);
  return (
    <Panel className="spa-in" style={delay(0.17)}>
      <PanelTitle>
        <span className="inline-flex items-center gap-2">
          <Calculator className="size-4 text-amber-300" aria-hidden /> Balance-transfer calculator
        </span>
      </PanelTitle>
      <p className="mb-3 text-sm text-fg-muted">Type in the terms of an offer you have. It compares staying on your current card with moving the balance.</p>
      <form onSubmit={submit} className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {BT_FIELDS.map((f) => (
          <Field key={f.key} label={f.label} htmlFor={`bt-${f.key}`} hint={f.hint || undefined}>
            <Input id={`bt-${f.key}`} inputMode="decimal" placeholder={f.placeholder} value={v[f.key]} onChange={(e) => setV((o) => ({ ...o, [f.key]: e.target.value.replace(/[^0-9.,]/g, "") }))} />
          </Field>
        ))}
        <div className="col-span-2 sm:col-span-3">
          <Button type="submit" disabled={!valid || busy}>
            {busy ? <Spinner /> : null} Compare
          </Button>
          <ErrorText>{error}</ErrorText>
        </div>
      </form>
      {res ? (
        <div className="mt-4 grid gap-3 text-sm sm:grid-cols-2">
          <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3">
            <p className="font-medium">Staying</p>
            <p className="text-fg-muted">Paid off in {m(res.stay.months)}</p>
            <p className="text-fg-muted">Interest: {res.stay.totalInterest == null ? "—" : `about ${moneyExact(res.stay.totalInterest, currency)}`}</p>
          </div>
          <div className="rounded-xl border border-white/10 bg-white/[0.02] p-3">
            <p className="font-medium">Transferring</p>
            <p className="text-fg-muted">Paid off in {m(res.transfer.months)}</p>
            <p className="text-fg-muted">Interest: {res.transfer.totalInterest == null ? "—" : `about ${moneyExact(res.transfer.totalInterest, currency)}`}</p>
            <p className="text-fg-muted">Transfer fee: {moneyExact(res.transfer.fee, currency)}</p>
            <p className="text-fg-muted">Left when the promo ends: {moneyExact(res.transfer.balanceAtPromoEnd, currency)}</p>
          </div>
          <div className="rounded-xl border border-amber-400/30 bg-amber-400/[0.06] p-3 sm:col-span-2">
            {res.netSaved == null ? (
              <p>One of the two isn&apos;t paid off at this payment, so there is no comparison. Try a higher monthly payment.</p>
            ) : (
              <p>
                Interest saved: about {moneyExact(res.interestSaved, currency)}. After the fee: about {moneyExact(res.netSaved, currency)}
                {res.netSaved < 0 ? " (the fee costs more than the interest saved)" : ""}.
              </p>
            )}
            <p className="mt-1 text-xs text-fg-muted">{res.note}</p>
          </div>
        </div>
      ) : null}
    </Panel>
  );
}

// ---------------------------------------------------------------- settings

const THRESHOLDS = [10, 20, 30, 50, 70, 90];

/** Settings → Card alerts: the utilization threshold (null = off). */
export function CardAlertSettings() {
  const { me, setMe } = useSession();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const current = me.cardUtilThreshold === undefined ? 30 : me.cardUtilThreshold;
  const options = current != null && !THRESHOLDS.includes(current) ? [...THRESHOLDS, current].sort((a, b) => a - b) : THRESHOLDS;
  return (
    <Panel>
      <PanelTitle>Card alerts</PanelTitle>
      <Field
        label="Utilization alert level"
        htmlFor="card-util-threshold"
        hint="Alerts when a card's balance is above this share of its limit, and a few days before its statement closes while it is. Off turns both off; due-date reminders stay on."
      >
        <select
          id="card-util-threshold"
          className={selectClass}
          value={current == null ? "off" : String(current)}
          disabled={busy}
          onChange={async (e) => {
            const v = e.target.value === "off" ? null : Number(e.target.value);
            setBusy(true);
            setError(null);
            try {
              setMe(await updateMe({ cardUtilThreshold: v }));
            } catch (err) {
              setError(errorMessage(err));
            } finally {
              setBusy(false);
            }
          }}
        >
          {options.map((t) => (
            <option key={t} value={t}>
              {t}%{t === 30 ? " (default)" : ""}
            </option>
          ))}
          <option value="off">Off</option>
        </select>
      </Field>
      <ErrorText>{error}</ErrorText>
    </Panel>
  );
}
