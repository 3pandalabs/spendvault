"use client";

// Saving rules (0011) on the Goals page. SpendVault never moves money: rules
// keep a tally, the user moves it in their bank and taps "I moved it".
import { Flame, Plus, Trash2 } from "lucide-react";
import { useState } from "react";
import { parseAmount } from "@/components/app-ui";
import { ErrorText, Field, Panel, PanelTitle, selectClass, Spinner, Toggle } from "@/components/common";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { createSavingRule, deleteSavingRule, errorMessage, listSavingRules, settleSavingRules, updateSavingRule } from "@/lib/api";
import { CATEGORY_KEYS, categoryLabel } from "@/lib/categories";
import { fmtCount, fmtDate, money, moneyExact } from "@/lib/format";
import { useAction, useAsync } from "@/lib/hooks";
import type { Goal, SavingRule, SavingRuleKind, SavingRules } from "@/lib/types";

/** Mirrors api NON_SPEND: rules only match spending categories. */
const NON_SPEND = new Set(["card_payment", "income", "transfers", "investments"]);
const SPEND_CATEGORIES = CATEGORY_KEYS.filter((k) => !NON_SPEND.has(k));

const plural = (n: number, one: string, many = `${one}s`) => `${fmtCount(n)} ${n === 1 ? one : many}`;

/** Kinds made in PennyVault (0013): a short label here, no editor. */
const OTHER_KIND_LABEL: Record<string, string> = {
  schedule: "Fixed amount on a schedule",
  round_up: "Round-ups on every purchase",
  challenge_52: "52-week challenge",
  percent_of_purchase: "A percent of matching purchases",
  spend_less: "Spend less than usual",
  cancelled_subscription: "A cancelled subscription",
  refund: "Refunds and cashback",
  challenge_365: "1-cent-a-day challenge",
};

function describeRule(r: SavingRule, cur: string): string {
  if (OTHER_KIND_LABEL[r.kind]) return OTHER_KIND_LABEL[r.kind];
  if (r.kind === "payday") return `Every paycheck${r.minAmount ? ` of ${money(r.minAmount, cur)} or more` : ""} → ${fmtCount(r.amount)}% of it`;
  const what = [r.match ? `“${r.match}”` : null, r.category ? categoryLabel(r.category) : null].filter(Boolean).join(" in ");
  return `Every ${what} purchase${r.minAmount ? ` over ${money(r.minAmount, cur)}` : ""} → ${moneyExact(r.amount, cur)}`;
}

export function SavingRulesPanel({ goals, onSettled }: { goals: Goal[]; onSettled: () => void }) {
  const data = useAsync(listSavingRules, "saving-rules");
  const [adding, setAdding] = useState(false);
  const act = useAction();
  const d = data.data;
  const cur = d?.currency ?? goals[0]?.currency ?? "USD";
  const goalName = (id: string) => goals.find((g) => g.id === id)?.name ?? "Goal";
  const set = (next: SavingRules) => data.setData(next);

  if (!goals.length) return null;
  return (
    <Panel className="spa-in">
      <PanelTitle aside={!adding && d && d.rules.length < 10 ? <Button size="sm" variant="outline" onClick={() => setAdding(true)}><Plus /> Add rule</Button> : null}>
        Saving rules
      </PanelTitle>
      <p className="text-sm text-fg-muted">
        Turn your own spending into saving: &ldquo;every DoorDash order over {money(25, cur)} → {money(3, cur)} to my trip&rdquo;, or a share of each paycheck.
        SpendVault never moves your money; move it in your bank, then tap <strong className="text-fg">I moved it</strong>.
      </p>

      {data.error ? (
        <ErrorText>{errorMessage(data.error)}</ErrorText>
      ) : !d ? (
        <div className="mt-3"><Spinner /></div>
      ) : (
        <div className="mt-3 space-y-3">
          {d.streak.through ? (
            <p className="flex items-center gap-2 text-sm">
              <Flame className="size-4 text-amber-400" aria-hidden />
              <span>
                {plural(d.streak.current, "day")} without takeout, shopping or other extras, best {plural(d.streak.best90, "day")} in the last 90 days
                <span className="text-fg-muted"> (as of {fmtDate(d.streak.through)}; groceries, bills and other essentials don&apos;t count)</span>
              </span>
            </p>
          ) : null}

          {d.owedByGoal.filter((o) => o.owed > 0).map((o) => (
            <div key={o.goalId} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-white/[0.04] p-3">
              <p className="text-sm">
                You owe <span className="font-semibold">{goalName(o.goalId)}</span> <span className="font-bold tabular">{moneyExact(o.owed, cur)}</span>
              </p>
              <Button
                size="sm"
                disabled={act.busy}
                onClick={() =>
                  act.run(async () => {
                    set(await settleSavingRules(o.goalId));
                    onSettled();
                  }, errorMessage)
                }
              >
                {act.busy ? <Spinner /> : null} I moved it
              </Button>
            </div>
          ))}

          {d.capped ? (
            <p className="text-sm text-fg-muted">
              {moneyExact(d.capped, cur)} is over your weekly limit and carries over to next week.
            </p>
          ) : null}
          {d.skippedReason === "paused" ? (
            <p className="text-sm text-fg-muted">All saving rules are paused: nothing new is added and reminders are off.</p>
          ) : d.skippedReason === "low_balance" ? (
            <p className="text-sm text-fg-muted">Reminders are off while your checking balance is under the floor you set. Your rules keep counting.</p>
          ) : null}

          {adding ? <AddRule goals={goals} cur={cur} onCancel={() => setAdding(false)} onSaved={(next) => { set(next); setAdding(false); }} /> : null}

          {d.rules.length ? (
            <ul className="divide-y divide-line">
              {d.rules.map((r) => (
                <li key={r.id} className="py-2">
                  <Toggle
                    id={`rule-${r.id}`}
                    checked={r.active}
                    label={describeRule(r, cur)}
                    description={`For ${goalName(r.goalId)} · this week ${plural(r.stats.hitsThisWeek, "hit")} (${moneyExact(r.stats.earnedThisWeek, cur)}) · since ${fmtDate(r.startsOn)} ${moneyExact(r.stats.earned, cur)}${r.active ? "" : " · paused"}`}
                    disabled={act.busy}
                    onChange={(v) => act.run(async () => set(await updateSavingRule(r.id, { active: v })), errorMessage)}
                  />
                  <button
                    type="button"
                    className="inline-flex items-center gap-1 text-xs text-fg-muted hover:text-fg"
                    onClick={() =>
                      act.run(async () => {
                        await deleteSavingRule(r.id);
                        data.reload();
                      }, errorMessage)
                    }
                  >
                    <Trash2 className="size-3.5" /> Delete rule
                  </button>
                </li>
              ))}
            </ul>
          ) : !adding ? (
            <p className="text-sm text-fg-muted">No rules yet. Rules count purchases from the day you add them.</p>
          ) : null}
          <ErrorText>{act.error}</ErrorText>
        </div>
      )}
    </Panel>
  );
}

function AddRule({ goals, cur, onSaved, onCancel }: { goals: Goal[]; cur: string; onSaved: (d: SavingRules) => void; onCancel: () => void }) {
  const [kind, setKind] = useState<SavingRuleKind>("per_purchase");
  const [match, setMatch] = useState("");
  const [category, setCategory] = useState("");
  const [min, setMin] = useState("");
  const [amount, setAmount] = useState("");
  const [goalId, setGoalId] = useState(goals[0]?.id ?? "");
  const act = useAction();
  const payday = kind === "payday";
  return (
    <form
      className="space-y-3 rounded-xl bg-white/[0.04] p-3"
      onSubmit={async (e) => {
        e.preventDefault();
        const n = parseAmount(amount);
        if (!n) return act.setError(payday ? "Enter a percent between 1 and 50." : "Enter an amount per purchase.");
        if (!payday && !match.trim() && !category) return act.setError("Enter a merchant or pick a category.");
        await act.run(
          async () =>
            onSaved(
              await createSavingRule({
                goalId,
                kind,
                match: payday ? null : match.trim() || null,
                category: payday ? null : category || null,
                minAmount: parseAmount(min),
                amount: n,
              }),
            ),
          errorMessage,
        );
      }}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Rule" htmlFor="rule-kind">
          <select id="rule-kind" className={selectClass} value={kind} onChange={(e) => setKind(e.target.value as SavingRuleKind)}>
            <option value="per_purchase">Every purchase like this → a set amount</option>
            <option value="payday">Every paycheck → a percent</option>
          </select>
        </Field>
        <Field label="Goal" htmlFor="rule-goal">
          <select id="rule-goal" className={selectClass} value={goalId} onChange={(e) => setGoalId(e.target.value)}>
            {goals.map((g) => (
              <option key={g.id} value={g.id}>{g.name}</option>
            ))}
          </select>
        </Field>
        {payday ? null : (
          <>
            <Field label="Merchant contains (optional)" htmlFor="rule-match">
              <Input id="rule-match" maxLength={60} placeholder="DoorDash" value={match} onChange={(e) => setMatch(e.target.value)} />
            </Field>
            <Field label="Category (optional)" htmlFor="rule-cat">
              <select id="rule-cat" className={selectClass} value={category} onChange={(e) => setCategory(e.target.value)}>
                <option value="">Any category</option>
                {SPEND_CATEGORIES.map((k) => (
                  <option key={k} value={k}>{categoryLabel(k)}</option>
                ))}
              </select>
            </Field>
          </>
        )}
        <Field label={payday ? `Paychecks of at least (${cur})` : `Only purchases over (${cur}, optional)`} htmlFor="rule-min">
          <Input id="rule-min" inputMode="decimal" placeholder={payday ? "200" : "25"} value={min} onChange={(e) => setMin(e.target.value)} />
        </Field>
        <Field label={payday ? "Percent to save (1–50)" : `Save per purchase (${cur})`} htmlFor="rule-amount">
          <Input id="rule-amount" inputMode="decimal" required placeholder={payday ? "10" : "3"} value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
      </div>
      <ErrorText>{act.error}</ErrorText>
      <div className="flex gap-2">
        <Button type="submit" disabled={act.busy || !goalId}>
          {act.busy ? <Spinner /> : null} Add rule
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
