"use client";

import { InsightTabs } from "@/components/app-ui";
import { CardRewardsSection } from "@/components/card-rewards";
import { CardsPanel } from "@/components/cards";
import { PageHeader } from "@/components/common";

export default function CardsPage() {
  return (
    <>
      <PageHeader eyebrow="Insights" title="Cards" subtitle="Dues, utilization and what your own cards earn on your spending." />
      <InsightTabs />
      <div className="space-y-4">
        <CardsPanel rewardsLink={false} />
        <CardRewardsSection />
      </div>
    </>
  );
}
