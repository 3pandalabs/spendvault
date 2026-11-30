import { proxyActivities, sleep } from "@temporalio/workflow";
import type * as acts from "../activities/index.js";

// One short workflow per document run (id `doc-<documentId>`): Temporal owns
// retries, Postgres owns state. The input never carries a plaintext password
// (passwordEnc is DATA_KEY-encrypted, decrypted inside the activity).
export type ProcessDocumentInput = { documentId: string; passwordEnc?: string; savePassword?: boolean };

const { processDocumentActivity } = proxyActivities<typeof acts>({
  startToCloseTimeout: "5 minutes",
  retry: { maximumAttempts: 3, initialInterval: "10 seconds", backoffCoefficient: 3 },
});

export async function processDocumentWorkflow(input: ProcessDocumentInput): Promise<void> {
  await processDocumentActivity(input);
}

// 0008: one bank sync per connection (id `bank-<connectionId>`), on enroll, on webhook and daily.
const { bankSyncActivity } = proxyActivities<typeof acts>({
  startToCloseTimeout: "10 minutes",
  retry: { maximumAttempts: 4, initialInterval: "30 seconds", backoffCoefficient: 4 },
});

export async function bankSyncWorkflow(input: { connectionId: string }): Promise<string> {
  return bankSyncActivity(input);
}

// 0009: balances per connection (id `bank-balance-<connectionId>`): optional weekly paid
// refresh, then free re-reads until Stripe stops saying pending. No retry on the paid
// refresh activity: a retry could pay twice (the claim already guards, this is belt + braces).
const { bankBalanceRefreshActivity } = proxyActivities<typeof acts>({
  startToCloseTimeout: "5 minutes",
  retry: { maximumAttempts: 1 },
});
const { bankBalanceReadActivity } = proxyActivities<typeof acts>({
  startToCloseTimeout: "5 minutes",
  retry: { maximumAttempts: 3, initialInterval: "30 seconds", backoffCoefficient: 4 },
});

/** Keep in sync with BALANCE_REREAD_DELAYS_SEC in lib/bank/queue.ts (workflows can't import it). */
const REREAD_DELAYS_SEC = [300, 1800, 7200];

export async function bankBalanceWorkflow(input: { connectionId: string; weekly: boolean; firstReadDelaySec: number }): Promise<number> {
  if (input.weekly) {
    const started = await bankBalanceRefreshActivity({ connectionId: input.connectionId });
    if (!started) return 0;
  }
  let pending = 0;
  for (const wait of [input.firstReadDelaySec, ...REREAD_DELAYS_SEC]) {
    if (wait > 0) await sleep(wait * 1000);
    pending = await bankBalanceReadActivity({ connectionId: input.connectionId });
    if (pending === 0) break;
  }
  return pending;
}
