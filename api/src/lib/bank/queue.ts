// Hand a bank sync to the worker: Temporal in prod, in-process when PROCESS_INLINE.
import { env } from "../../env.js";
import { getTemporalClient } from "../../temporal/client.js";
import { temporalEnv } from "../../temporal/env.js";
import { errKind, ingestLog } from "../ingest/log.js";
import { providerByName } from "./config.js";
import { syncConnection } from "./db.js";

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
