"use client";

import { Tag } from "lucide-react";
import Link from "@/components/Link";
import { useState } from "react";
import { delay, Eyebrow, InfoTip, InsightTabs } from "@/components/app-ui";
import { EmptyState, ErrorText, LoadError, PageHeader, Panel, PanelTitle, Skeleton } from "@/components/common";
import { DealRow, DealsDisclosure, dealsOn } from "@/components/deals";
import { Button } from "@/components/ui/button";
import { dismissDeal, errorMessage, getDeals, restoreDeals } from "@/lib/api";
import { fmtDate, money } from "@/lib/format";
import { useAsync } from "@/lib/hooks";
import { useSession } from "@/lib/session";
import type { Deals } from "@/lib/types";

export default function DealsPage() {
  const { me } = useSession();
  const on = dealsOn(me);
  const deals = useAsync(getDeals, on ? "deals" : null);
  return (
    <>
      <PageHeader eyebrow="Insights" title="Better deals" subtitle="Cheaper plans for the bills you already pay, ranked by what you'd save." />
      <InsightTabs />
      {!on ? (
        <EmptyState
          icon={<Tag />}
          title="Better deals is off"
          body={me.features?.deals ? "You turned Better deals off. Switch it back on in Settings any time." : "This feature isn't available yet."}
          action={
            me.features?.deals ? (
              <Link href="/settings">
                <Button variant="outline">Open Settings</Button>
              </Link>
            ) : undefined
          }
        />
      ) : deals.error ? (
        <LoadError error={deals.error} onRetry={deals.reload} />
      ) : !deals.data ? (
        <div className="space-y-4">
          <Skeleton className="h-32 rounded-2xl" />
          <Skeleton className="h-64 rounded-2xl" />
        </div>
      ) : (
        <Body d={deals.data} reload={deals.reload} />
      )}
    </>
  );
}

function Body({ d, reload }: { d: Deals; reload: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cur = d.currency;

  async function act(key: string, fn: () => Promise<unknown>) {
    setBusy(key);
    setError(null);
    try {
      await fn();
      reload();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(null);
    }
  }

  if (d.bills.length === 0) {
    return (
      <EmptyState
        icon={<Tag />}
        title="No bills found yet"
        body="We look for home internet, mobile, electricity, gas, insurance and streaming bills that charge you every month. Add a few months of statements and they'll show up here."
        action={
          <Link href="/documents">
            <Button className="spa-shine">Add statements</Button>
          </Link>
        }
      />
    );
  }

  return (
    <div className="space-y-4">
      <section className="spa-tile spa-glow spa-in rounded-2xl p-5 sm:p-6">
        <div className="flex items-start justify-between gap-3">
          <Eyebrow>You could save</Eyebrow>
          <InfoTip label="How we pick deals">
            We compare each bill with plans in our list that cost at least {money(d.minMonthlySavings, cur)} a month less, using the best one per
            bill for this total. {d.zip ? `Regional plans are for ZIP ${d.zip}.` : "Add a ZIP in Settings to see regional plans; without one we only show nationwide plans."}{" "}
            Prices change, so check the provider&apos;s page before you switch. Mobile prices are for one line.
          </InfoTip>
        </div>
        <p className="spa-display mt-2 text-4xl font-extrabold tabular sm:text-5xl">
          <span className="spa-shimmer">{money(d.totals.monthly, cur)}</span>
          <span className="text-lg font-normal text-zinc-400"> / month</span>
        </p>
        <p className="mt-1 text-sm text-fg-muted">
          {money(d.totals.yearly, cur)} a year · {d.totals.billsWithDeals} of {d.bills.length} bill{d.bills.length === 1 ? "" : "s"} with a cheaper option
        </p>
        <DealsDisclosure className="mt-3" />
      </section>

      {d.bills.map((b, i) => (
        <Panel key={`${b.category}-${b.merchant}`} className="spa-in" style={delay(0.05 * Math.min(i + 1, 6))}>
          <PanelTitle aside={<span className="text-sm tabular text-fg-muted">{money(b.monthlyCost, cur)}/mo now</span>}>
            {d.labels[b.category]}: {b.provider}
          </PanelTitle>
          <p className="-mt-1 mb-3 text-xs text-fg-muted">
            {b.occurrences} charges, last {fmtDate(b.lastChargedOn)}
            {b.confidence < 0.7 ? " · we're not sure this is the right kind of bill" : ""}
          </p>
          {!b.matchable ? (
            <p className="text-sm text-fg-muted">
              We don&apos;t compare {b.category === "insurance" ? "insurance quotes" : "these bills"} yet. Shopping around at renewal is usually worth it.
            </p>
          ) : b.deals.length === 0 ? (
            <p className="text-sm text-fg-muted">Nothing cheaper in our list right now. You may already have a good price.</p>
          ) : (
            <ul className="space-y-2">
              {b.deals.map((x) => (
                <DealRow key={x.offerId} d={x} currency={cur} busy={busy === x.offerId} onDismiss={() => act(x.offerId, () => dismissDeal(x.offerId))} />
              ))}
            </ul>
          )}
        </Panel>
      ))}

      <ErrorText>{error}</ErrorText>
      <p className="text-xs text-fg-muted">
        Hidden an offer by mistake?{" "}
        <button type="button" className="text-accent-strong hover:underline disabled:opacity-50" disabled={busy === "restore"} onClick={() => act("restore", restoreDeals)}>
          Show dismissed offers again
        </button>
        . You can turn Better deals off in{" "}
        <Link href="/settings" className="text-accent-strong hover:underline">
          Settings
        </Link>
        . SpendVault never switches anything for you.
      </p>
    </div>
  );
}
