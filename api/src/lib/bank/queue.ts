// Hand a bank sync to the worker: Temporal in prod, in-process when PROCESS_INLINE.
import { env } from "../../env.js";
import { getTemporalClient } from "../../temporal/client.js";
import { temporalEnv } from "../../temporal/env.js";
import { errKind, ingestLog } from "../ingest/log.js";
import { providerByName } from "./config.js";
import { readConnectionBalances, refreshConnectionBalances, syncConnection, WEEKLY_REFRESH_MS } from "./db.js";

export async function enqueueBankSync(connectionId: string): Promise<void> {
  if (env.PROCESS_INLINE) {
    setImmediate(() => {
      syncConnection(connectionId, providerByName).catch((err) => ingestLog.error({ connectionId, err: errKind(err) }, "inline bank sync failed"));
    });
    return;
  }
  const client = await getTemporalClient();
  // The input is the connection id only: the token never enters Temporal history.
  await client.workflow.start("bankSyncWorkflow", {
    taskQueue: temporalEnv.taskQueue,
    workflowId: `bank-${connectionId}`,
    args: [{ connectionId }],
    workflowIdReusePolicy: "ALLOW_DUPLICATE",
    workflowIdConflictPolicy: "TERMINATE_EXISTING",
  });
}

/** Enqueue, logging instead of throwing (the daily sweep retries). */
export async function enqueueBankSyncSafely(connectionId: string): Promise<void> {
  try {
    await enqueueBankSync(connectionId);
  } catch (err) {
    ingestLog.error({ connectionId, err: errKind(err) }, "bank sync enqueue failed; sweep will retry");
  }
}

// ---------------------------------------------------------------- balances (0009)

/**
 * Balance work for one connection (workflow id `bank-balance-<id>`, one at a time):
 * weekly = claim due accounts + paid refresh first (the worker sweep); then free re-reads
 * until nothing is pending (first after `firstReadDelaySec`, then a few more spaced out).
 * Manual refreshes claim + refresh in the request and enqueue only the reads.
 */
export type BalanceWork = { connectionId: string; weekly: boolean; firstReadDelaySec: number };

export async function enqueueBalanceWork(work: BalanceWork): Promise<void> {
  if (env.PROCESS_INLINE) {
    const run = async () => {
      if (work.weekly) await refreshConnectionBalances(work.connectionId, providerByName, WEEKLY_REFRESH_MS);
      for (const wait of [work.firstReadDelaySec, ...BALANCE_REREAD_DELAYS_SEC]) {
        await new Promise((r) => setTimeout(r, wait * 1000));
        if ((await readConnectionBalances(work.connectionId, providerByName)).pending === 0) return;
      }
    };
    setImmediate(() => {
      run().catch((err) => ingestLog.error({ connectionId: work.connectionId, err: errKind(err) }, "inline bank balance work failed"));
    });
    return;
  }
  const client = await getTemporalClient();
  await client.workflow.start("bankBalanceWorkflow", {
    taskQueue: temporalEnv.taskQueue,
    workflowId: `bank-balance-${work.connectionId}`,
    args: [work],
    workflowIdReusePolicy: "ALLOW_DUPLICATE",
    // One at a time per connection: a running poll reads the result anyway.
    workflowIdConflictPolicy: "USE_EXISTING",
  });
}

/** Re-reads after the first one while Stripe still says pending (free GETs). */
export const BALANCE_REREAD_DELAYS_SEC = [300, 1800, 7200];

export async function enqueueBalanceWorkSafely(work: BalanceWork): Promise<void> {
  try {
    await enqueueBalanceWork(work);
  } catch (err) {
    ingestLog.error({ connectionId: work.connectionId, err: errKind(err) }, "bank balance enqueue failed; daily sync re-reads balances");
  }
}
