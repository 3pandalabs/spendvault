import { env } from "../../env.js";
import { decryptString } from "../../lib/crypto.js";
import { processDocument } from "../../lib/ingest/process.js";
import type { ProcessDocumentInput } from "../../lib/ingest/queue.js";
import { bankModeNow, providerByName } from "../../lib/bank/config.js";
import { syncConnection } from "../../lib/bank/db.js";

export async function processDocumentActivity(input: ProcessDocumentInput): Promise<void> {
  const password = input.passwordEnc ? decryptString(Buffer.from(input.passwordEnc, "base64"), env.DATA_KEY) : undefined;
  await processDocument(input.documentId, { password, savePassword: input.savePassword });
}

/** 0008: one bank connection's sync. The token is decrypted inside (lib/bank/db.ts), never passed in. */
export async function bankSyncActivity(input: { connectionId: string }): Promise<string> {
  if (bankModeNow() === "off") return "off";
  return (await syncConnection(input.connectionId, providerByName)).status;
}
