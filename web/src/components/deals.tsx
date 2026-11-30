"use client";

// Better deals (0007). Everything here renders nothing unless the API reports
// features.deals (DEALS_ENABLED) and the user hasn't hidden deals in Settings.
// Every offer carries the sponsored / commission label next to its link.

import { ArrowRight, ExternalLink, Tag, X } from "lucide-react";
import Link from "@/components/Link";
import { Panel, PanelTitle } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { dealHref, getDeals } from "@/lib/api";
import { fmtDate, money, moneyExact } from "@/lib/format";
import { useAsync } from "@/lib/hooks";
import { useSession } from "@/lib/session";
import type { Deal, Me } from "@/lib/types";
import { cn } from "@/lib/utils";

/** The web feature check: server flag on AND not hidden by the user. */
export const dealsOn = (me: Me) => Boolean(me.features?.deals) && !me.dealsHidden;

/** FTC-style disclosure, shown before the first link and with each offer. Matches the footer + /privacy#partner-offers. */
export function DealsDisclosure({ className }: { className?: string }) {
  return (
    <p className={cn("text-xs text-fg-muted", className)}>
      <span className="font-medium text-fg">Sponsored.</span> We may earn a commission if you switch through these links. Ranked by what you
      save, never by what we earn. Partners never see your statements or spending; see{" "}
      <Link href="/privacy#partner-offers" className="text-accent-strong hover:underline">
        Partner offers
      </Link>
      .
    </p>
  );
}

export function DealRow({ d, currency, onDismiss, busy }: { d: Deal; currency: string; onDismiss?: () => void; busy?: boolean }) {
  return (
    <li className="rounded-xl border border-white/10 bg-white/[0.02] px-3 py-3">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="font-medium">
            {d.provider} <span className="font-normal text-fg-muted">· {d.plan}</span>
          </p>
          <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
            {d.sponsored ? <Badge variant="warn">Sponsored</Badge> : null}
            <span className="text-fg-muted">We may earn a commission</span>
            {!d.nationwide ? <span className="text-fg-muted">· At your ZIP</span> : null}
          </div>
        </div>
        <div className="shrink-0 text-right">
          <p className="font-semibold tabular">{moneyExact(d.monthlyPrice, currency)}/mo</p>
          <p className="text-xs text-down tabular">
            Save {money(d.monthlySavings, currency)}/mo · {money(d.yearlySavings, currency)}/yr
          </p>
        </div>
      </div>
      <p className="mt-1 text-xs text-fg-muted">
        Price as of {fmtDate(d.priceAsOf)}
        {d.notes ? ` · ${d.notes}` : ""}
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-3 text-sm">
        <a
          href={dealHref(d.goPath)}
          target="_blank"
          rel="sponsored noopener noreferrer"
          className="inline-flex items-center gap-1 font-medium text-accent-strong hover:underline"
        >
          See {d.provider} <ExternalLink className="size-3.5" aria-hidden />
        </a>
        {onDismiss ? (
          <button type="button" onClick={onDismiss} disabled={busy} className="inline-flex items-center gap-1 text-xs text-fg-muted hover:text-fg disabled:opacity-50">
            <X className="size-3.5" aria-hidden /> Not interested
          </button>
        ) : null}
      </div>
    </li>
  );
}

/** Small Overview card: the best saving, linking to Insights → Better deals. */
export function BetterDealsCard({ className }: { className?: string }) {
  const { me } = useSession();
  const on = dealsOn(me);
  const deals = useAsync(getDeals, on ? "deals" : null);
  const d = deals.data;
  if (!on || !d || d.hidden || d.totals.billsWithDeals === 0) return null;
  const best = d.bills.filter((b) => b.deals.length > 0).sort((a, b) => b.deals[0].monthlySavings - a.deals[0].monthlySavings)[0];
  return (
    <Panel className={cn("spa-in", className)}>
      <PanelTitle
        aside={
          <Link href="/deals" className="inline-flex items-center gap-1 text-sm text-accent-strong hover:underline">
            See all <ArrowRight className="size-3.5" aria-hidden />
          </Link>
        }
      >
        <span className="inline-flex items-center gap-2">
          <Tag className="size-4 text-amber-300" aria-hidden /> Better deals
        </span>
      </PanelTitle>
      <p className="text-sm">
        You could save about <span className="font-semibold tabular">{money(d.totals.monthly, d.currency)}/mo</span> (
        {money(d.totals.yearly, d.currency)} a year) on {d.totals.billsWithDeals} bill{d.totals.billsWithDeals === 1 ? "" : "s"}.
        {best ? (
          <span className="text-fg-muted">
            {" "}
            Biggest: your {d.labels[best.category].toLowerCase()} ({best.provider}, {money(best.monthlyCost, d.currency)}/mo) vs {best.deals[0].provider} at{" "}
            {moneyExact(best.deals[0].monthlyPrice, d.currency)}/mo.
          </span>
        ) : null}
      </p>
      <DealsDisclosure className="mt-2" />
    </Panel>
  );
}
