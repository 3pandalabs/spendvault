"use client";

// Savings accounts (0028, ROUTES.md "Savings offers"). Ops-managed offers ranked
// by APY only. Renders nothing useful unless the API reports
// features.savingsOffers (SAVINGS_OFFERS_ENABLED). Copy rules: say "APY" with its
// as-of date, no "invest", no "best"/guaranteed claims, "Not financial advice."

import { ExternalLink, Landmark, ShieldCheck } from "lucide-react";
import Link from "@/components/Link";
import { InsightTabs } from "@/components/app-ui";
import { EmptyState, LoadError, PageHeader, Panel, Skeleton } from "@/components/common";
import { Badge } from "@/components/ui/badge";
import { getSavingsOffers } from "@/lib/api";
import { fmtDate, moneyExact } from "@/lib/format";
import { useAsync } from "@/lib/hooks";
import { useSession } from "@/lib/session";
import type { SavingsKind, SavingsOffer } from "@/lib/types";
import { cn } from "@/lib/utils";

const KIND: Record<SavingsKind, string> = { hysa: "High-yield savings", money_market: "Money market", cd: "CD" };
const FEE_NOTE = "We may earn a fee if you open an account. Rates change; check the bank's site.";

export default function SavingsAccountsPage() {
  const { me } = useSession();
  const on = Boolean(me.features?.savingsOffers);
  const offers = useAsync(getSavingsOffers, on ? "savings-offers" : null);
  return (
    <>
      <PageHeader eyebrow="Insights" title="Savings accounts" subtitle="Savings account rates from banks and credit unions, ranked by APY." />
      <InsightTabs />
      {!on ? (
        <EmptyState icon={<Landmark />} title="Savings accounts aren't available yet" body="This page isn't switched on yet. Check back soon." />
      ) : (
        <div className="space-y-4">
          <Disclosure />
          {offers.error ? (
            <LoadError error={offers.error} onRetry={offers.reload} />
          ) : !offers.data ? (
            <div className="space-y-4">
              <Skeleton className="h-32 rounded-2xl" />
              <Skeleton className="h-32 rounded-2xl" />
            </div>
          ) : offers.data.items.length === 0 ? (
            <EmptyState
              icon={<Landmark />}
              title="No savings account offers right now"
              body={`We only list rates checked in the last ${offers.data.maxAgeDays} days, and there are none at the moment. Check back soon.`}
              action={
                <Link href="/savings" className="text-sm text-accent-strong hover:underline">
                  Back to Savings
                </Link>
              }
            />
          ) : (
            <ul className="space-y-3">
              {offers.data.items.map((o) => (
                <OfferCard key={o.id} o={o} />
              ))}
            </ul>
          )}
        </div>
      )}
    </>
  );
}

function Disclosure({ className }: { className?: string }) {
  return (
    <p className={cn("text-xs text-fg-muted", className)}>
      <span className="font-medium text-fg">{FEE_NOTE}</span> Ranked by APY only, never by what we might earn. APY is the annual
      percentage yield the bank listed on the date shown. Not financial advice.
    </p>
  );
}

function OfferCard({ o }: { o: SavingsOffer }) {
  const affiliate = Boolean(o.affiliateUrl);
  const href = o.affiliateUrl ?? o.providerUrl;
  return (
    <li>
      <Panel className="spa-in">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="font-medium">
              {o.provider} <span className="font-normal text-fg-muted">· {o.product}</span>
            </p>
            <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
              <Badge variant="muted">{o.kind === "cd" && o.termMonths ? `${o.termMonths}-month CD` : KIND[o.kind]}</Badge>
              {o.insured && o.insurer ? (
                <Badge variant="good">
                  <ShieldCheck className="size-3" aria-hidden /> {o.insurer.toUpperCase()} insured
                </Badge>
              ) : null}
              {affiliate && o.disclosure ? <Badge variant="warn">Sponsored</Badge> : null}
            </div>
          </div>
          <div className="shrink-0 text-right">
            <p className="spa-display text-2xl font-extrabold tabular">{o.apy.toFixed(2)}% APY</p>
            <p className="text-xs text-fg-muted">as of {fmtDate(o.apyAsOf)}</p>
          </div>
        </div>
        <p className="mt-2 text-sm text-fg-muted">
          Minimum deposit {o.minDeposit > 0 ? moneyExact(o.minDeposit, o.currency) : "none"} · Monthly fee{" "}
          {o.monthlyFee > 0 ? moneyExact(o.monthlyFee, o.currency) : "none"}
          {o.notes ? ` · ${o.notes}` : ""}
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
          <a
            href={href}
            target="_blank"
            rel={affiliate ? "sponsored noopener" : "noopener noreferrer"}
            className="inline-flex items-center gap-1 font-medium text-accent-strong hover:underline"
          >
            Open account at {o.provider} <ExternalLink className="size-3.5" aria-hidden />
          </a>
        </div>
        {affiliate ? <p className="mt-2 text-xs text-fg-muted">{FEE_NOTE}</p> : null}
      </Panel>
    </li>
  );
}
