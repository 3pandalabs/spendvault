import { env } from "../../env.js";
import { decryptString } from "../../lib/crypto.js";
import { processDocument } from "../../lib/ingest/process.js";
import type { ProcessDocumentInput } from "../../lib/ingest/queue.js";
import { bankModeNow, providerByName } from "../../lib/bank/config.js";
import { readConnectionBalances, refreshConnectionBalances, syncConnection, WEEKLY_REFRESH_MS } from "../../lib/bank/db.js";

export async function processDocumentActivity(input: ProcessDocumentInput): Promise<void> {
  const password = input.passwordEnc ? decryptString(Buffer.from(input.passwordEnc, "base64"), env.DATA_KEY) : undefined;
  await processDocument(input.documentId, { password, savePassword: input.savePassword });
}

/** 0008: one bank connection's sync. The token is decrypted inside (lib/bank/db.ts), never passed in. */
export async function bankSyncActivity(input: { connectionId: string }): Promise<string> {
  if (bankModeNow() === "off") return "off";
  return (await syncConnection(input.connectionId, providerByName)).status;
}

/** 0009: weekly PAID balance refresh for one connection (claims due accounts first; see lib/bank/db.ts). */
export async function bankBalanceRefreshActivity(input: { connectionId: string }): Promise<number> {
  if (bankModeNow() === "off") return 0;
  return (await refreshConnectionBalances(input.connectionId, providerByName, WEEKLY_REFRESH_MS)).started;
}

/** 0009: free re-read of a connection's balances; returns how many accounts are still pending. */
export async function bankBalanceReadActivity(input: { connectionId: string }): Promise<number> {
  if (bankModeNow() === "off") return 0;
  return (await readConnectionBalances(input.connectionId, providerByName)).pending;
}
