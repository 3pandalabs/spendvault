"use client";

import { InsightTabs } from "@/components/app-ui";
import { BalanceTransferCalculator, CardBatch2Sections } from "@/components/card-batch2";
import { CardRewardsSection } from "@/components/card-rewards";
import { CardsPanel } from "@/components/cards";
import { PageHeader } from "@/components/common";
import { useSession } from "@/lib/session";

export default function CardsPage() {
  const { me } = useSession();
  return (
    <>
      <PageHeader eyebrow="Insights" title="Cards" subtitle="Dues, closing dates, utilization, interest and what your own cards earn on your spending." />
      <InsightTabs />
      <div className="space-y-4">
        <CardsPanel rewardsLink={false} />
        <CardRewardsSection />
        <CardBatch2Sections />
        <BalanceTransferCalculator currency={me.baseCurrency} />
      </div>
    </>
  );
}
