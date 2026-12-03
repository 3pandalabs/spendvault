// The Anthropic client shared by Ask SpendVault and the PennyVault habit coach
// (same model setup). null without ANTHROPIC_API_KEY. Separate so tests can mock it.
import Anthropic from "@anthropic-ai/sdk";
import { env } from "../../env.js";
import type { LlmClient } from "../ingest/llm.js";

let client: Anthropic | null = null;

export function askClient(): LlmClient | null {
  if (!env.ANTHROPIC_API_KEY) return null;
  client ??= new Anthropic({ apiKey: env.ANTHROPIC_API_KEY, maxRetries: 2, timeout: 60_000 });
  return client;
}
