"use client";

// "Could this be cheaper?" on the receipt detail page (GET /receipts/:id/compare).
// Facts from the user's own receipts only, always worded as estimates; it never
// says where to shop.

import { Scale } from "lucide-react";
import Link from "@/components/Link";
import { LoadError, Panel, PanelTitle, Skeleton } from "@/components/common";
import { PlusRequiredNote } from "@/components/plus";
import { getReceiptCompare, isPlusRequired } from "@/lib/api";
import { fmtDate, moneyExact } from "@/lib/format";
import { useAsync } from "@/lib/hooks";
import type { ReceiptCompare } from "@/lib/types";

function seen(from: string, to: string): string {
  return from === to ? fmtDate(from) : `${fmtDate(from)} to ${fmtDate(to)}`;
}

function list(names: string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export function CheaperCard({ receiptId, refreshKey }: { receiptId: string; refreshKey: string }) {
  const res = useAsync(() => getReceiptCompare(receiptId), `compare:${receiptId}:${refreshKey}`);
  const d = res.data;
  if (d?.status === "duplicate") return null;

  return (
    <Panel>
      <PanelTitle>
        <span className="inline-flex items-center gap-2">
          <Scale className="size-4 text-emerald-300" aria-hidden /> Could this be cheaper?
        </span>
      </PanelTitle>
      {res.error && isPlusRequired(res.error) ? (
        <PlusRequiredNote feature="price_tracker" />
      ) : res.error ? (
        <LoadError error={res.error} onRetry={res.reload} />
      ) : !d ? (
        <Skeleton className="h-16" />
      ) : d.status !== "ok" ? (
        <p className="text-sm text-fg-muted">
          Not enough history yet. Once your receipts show the same items at other stores in the last {d.windowDays} days, we compare what you paid here.
        </p>
      ) : (
        <CompareBody d={d} />
      )}
    </Panel>
  );
}

function CompareBody({ d }: { d: ReceiptCompare }) {
  const cur = d.currency;
  const here = d.store ?? "this store";
  const nothing = !d.items.length && !d.basket && !d.split;
  const moved = d.split ? d.split.groups.reduce((n, g) => n + g.items.length, 0) : 0;
  return (
    <div className="space-y-3">
      {nothing ? (
        <p className="text-sm text-fg-muted">
          We compared {d.comparedItems} of {d.itemsTotal} items with your receipts from other stores in the last {d.windowDays} days. None of them was cheaper there.
        </p>
      ) : null}

      {d.items.length ? (
        <ul className="divide-y divide-line">
          {d.items.map((i) => (
            <li key={i.itemId} className="py-2 text-sm">
              <p className="font-medium">{i.name}</p>
              <p className="text-fg-muted">
                You paid {moneyExact(i.paid, cur)} here. You paid {i.measureUnit ? "about " : ""}
                <span className="text-fg tabular">{moneyExact(i.cheaper.price, cur)}</span> for {i.measureUnit ? "the same amount" : "this"} at{" "}
                <Link href={`/receipts/detail?id=${i.cheaper.receiptId}`} className="text-fg hover:underline">
                  {i.cheaper.store}
                </Link>{" "}
                on {fmtDate(i.cheaper.date)}
                {i.measureUnit ? (
                  <span className="tabular">
                    {" "}
                    ({moneyExact(i.cheaper.unitPriceThere, cur)}/{i.measureUnit} there, {moneyExact(i.cheaper.unitPricePaid, cur)}/{i.measureUnit} here)
                  </span>
                ) : null}
                .
              </p>
            </li>
          ))}
        </ul>
      ) : null}

      {d.basket ? (
        <p className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-sm">
          This basket would have been about <span className="font-semibold tabular">{moneyExact(d.basket.saving, cur)}</span> cheaper at {d.basket.store}, based on{" "}
          {d.basket.itemsCompared} of {d.basket.itemsTotal} items and your receipts from {seen(d.basket.oldestDate, d.basket.newestDate)}.
        </p>
      ) : null}

      {d.split ? (
        <p className="rounded-xl border border-white/10 bg-white/[0.03] p-3 text-sm">
          Cheapest mix: {d.split.groups.map((g) => `${list(g.items.map((x) => x.name))} at ${g.store}`).join("; ")}
          {moved < d.itemsTotal ? `, the rest at ${d.split.restStore ?? here}` : ""}, about{" "}
          <span className="font-semibold tabular">{moneyExact(d.split.saving, cur)}</span> less, based on your receipts from{" "}
          {seen(d.split.oldestDate, d.split.newestDate)}.
        </p>
      ) : null}

      <p className="text-xs text-fg-muted">
        {d.note} Only items we could match with confidence are compared ({d.comparedItems} of {d.itemsTotal}).
      </p>
    </div>
  );
}
