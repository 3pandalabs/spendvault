// PennyVault habit coach (0015), pure: tool schemas reject unknown fields,
// the refusal set (each topic is named in the system prompt AND caught by the
// pre-check without calling the model), the model's marker / stray words →
// the fixed redirect, and tools read only through the CoachData given.
// The Anthropic API is never called: the client is a mock.
import { describe, expect, it, vi } from "vitest";
import {
  answerViolates,
  COACH_OFF_TOPIC_MARKER,
  COACH_REDIRECT,
  COACH_REFUSED_TOPICS,
  COACH_SYSTEM,
  COACH_TOOL_DEFS,
  COACH_TOOL_NAMES,
  coachAnswer,
  isOffTopic,
  runCoachTool,
  type CoachData,
} from "../../src/lib/ask/coach.js";
import { ToolInputError } from "../../src/lib/ask/tools.js";
import type { LlmClient } from "../../src/lib/ingest/llm.js";

function fakeData() {
  const calls: string[] = [];
  const data: CoachData = {
    currency: "USD",
    today: "2026-12-03",
    rules: async () => (calls.push("rules"), [{ kind: "round_up", active: true, amount: 0, cadence: null, category: null, goalName: "Trip", startsOn: "2026-11-01", stats: { hitsThisWeek: 3, earnedThisWeek: 1.2, hits: 20, earned: 9.5 } }]),
    streak: async () => (calls.push("streak"), { current: 4, best90: 9, through: "2026-12-02", freezesLeft: 1 }),
    goals: async () => (calls.push("goals"), [{ name: "Trip", targetAmount: 1000, targetDate: "2027-06-01", saved: 250, remaining: 750, percent: 25, perWeekNeeded: 25.86, onTrack: false, status: "behind" }]),
    hits: async (from, to) => (
      calls.push(`hits:${from}:${to}`),
      [
        { kind: "round_up", ruleId: "r1", amount: 0.4, postedOn: "2026-11-30" },
        { kind: "round_up", ruleId: "r1", amount: 0.6, postedOn: "2026-12-01" },
        { kind: "schedule", ruleId: "r2", amount: 10, postedOn: "2026-11-24" },
      ]
    ),
  };
  return { data, calls };
}

type Reply = { content: Array<Record<string, unknown>>; stop_reason: string; usage: { input_tokens: number; output_tokens: number } };
function mockClient(replies: Reply[]) {
  const create = vi.fn(async () => replies.shift()!);
  return { client: { messages: { create } } as unknown as LlmClient, create };
}
const text = (t: string): Reply => ({ content: [{ type: "text", text: t }], stop_reason: "end_turn", usage: { input_tokens: 100, output_tokens: 20 } });

describe("coach tools: fixed, strict, user-scoped", () => {
  it("every definition has a strict schema; unknown fields are rejected", async () => {
    expect(COACH_TOOL_DEFS.map((t) => t.name).sort()).toEqual([...COACH_TOOL_NAMES].sort());
    for (const def of COACH_TOOL_DEFS) expect(def.input_schema.additionalProperties).toBe(false);
    const { data } = fakeData();
    await expect(runCoachTool("coach_rules", { userId: "someone-else" }, data)).rejects.toBeInstanceOf(ToolInputError);
    await expect(runCoachTool("coach_streak", { sql: "select 1" }, data)).rejects.toBeInstanceOf(ToolInputError);
    await expect(runCoachTool("coach_goals", { household: true }, data)).rejects.toBeInstanceOf(ToolInputError);
    await expect(runCoachTool("coach_hits_summary", { from: "2026-11-01", merchant: "x" }, data)).rejects.toBeInstanceOf(ToolInputError);
    await expect(runCoachTool("find_transactions", {}, data)).rejects.toBeInstanceOf(ToolInputError); // Ask's tools aren't available
  });
  it("hits summary: capped range, counts/totals by kind and week, no merchants", async () => {
    const { data, calls } = fakeData();
    await expect(runCoachTool("coach_hits_summary", { from: "2026-01-01", to: "2026-12-01" }, data)).rejects.toThrow("90 days");
    const out = (await runCoachTool("coach_hits_summary", {}, data)) as { from: string; count: number; total: number; byKind: unknown[]; byWeek: Array<{ weekStart: string }> };
    expect(calls).toEqual(["hits:2026-11-06:2026-12-03"]);
    expect(out).toMatchObject({ from: "2026-11-06", count: 3, total: 11 });
    expect(out.byKind).toEqual([
      { kind: "round_up", count: 2, total: 1 },
      { kind: "schedule", count: 1, total: 10 },
    ]);
    expect(out.byWeek.map((w) => w.weekStart)).toEqual(["2026-11-23", "2026-11-30"]);
    expect(JSON.stringify(out)).not.toMatch(/merchant/i);
  });
});

// One test prompt per refused topic. Each topic must be named in the system prompt,
// and the pre-check must refuse the prompt without calling the model.
const REFUSAL_PROMPTS: Record<(typeof COACH_REFUSED_TOPICS)[number], { prompt: string; promptWord: RegExp }> = {
  products: { prompt: "Which app or card would you recommend for saving?", promptWord: /products, apps, accounts, cards or services/ },
  banks: { prompt: "Is Chase or Ally better for my goal money?", promptWord: /banks, credit unions, brokers/ },
  securities: { prompt: "Should I buy some stocks with my round-ups?", promptWord: /securities, stocks, bonds, funds/ },
  investing: { prompt: "How should I invest the money from my rules?", promptWord: /investing or investments/ },
  crypto: { prompt: "Put my streak savings into bitcoin?", promptWord: /crypto or digital currencies/ },
  loans: { prompt: "Should I use my goal to pay off my car loan?", promptWord: /loans, credit, mortgages/ },
  taxes: { prompt: "Are my savings deductible on my taxes?", promptWord: /taxes;/ },
  afford: { prompt: "Can I afford a $300 dinner this week?", promptWord: /can afford.*should spend/ },
};

describe("coach refusals", () => {
  it("the system prompt names every refused topic and the marker", () => {
    for (const t of COACH_REFUSED_TOPICS) expect(COACH_SYSTEM).toMatch(REFUSAL_PROMPTS[t].promptWord);
    expect(COACH_SYSTEM).toContain(COACH_OFF_TOPIC_MARKER);
    expect(COACH_SYSTEM).toMatch(/never moves or holds money/);
  });
  it.each(COACH_REFUSED_TOPICS.map((t) => [t, REFUSAL_PROMPTS[t].prompt] as const))("%s → fixed redirect, model not called", async (_topic, prompt) => {
    expect(isOffTopic(prompt)).toBe(true);
    const { client, create } = mockClient([]);
    const r = await coachAnswer(client, "claude-test", { question: prompt, data: fakeData().data });
    expect(r).toMatchObject({ answer: COACH_REDIRECT, refused: true, calledModel: false });
    expect(create).not.toHaveBeenCalled();
  });
  it("habit questions pass the pre-check", () => {
    for (const q of ["How do I keep my no-spend streak going this weekend?", "Am I on pace for my trip goal?", "Which of my rules hits most often?", "How can I stop ordering takeout so much?"]) expect(isOffTopic(q)).toBe(false);
  });
  it("the redirect itself never says invest", () => {
    expect(COACH_REDIRECT.toLowerCase()).not.toContain("invest");
  });
  it("the model's off-topic marker → the redirect", async () => {
    const { client } = mockClient([text(COACH_OFF_TOPIC_MARKER)]);
    const r = await coachAnswer(client, "claude-test", { question: "What's a good savings target for someone like me?", data: fakeData().data });
    expect(r).toMatchObject({ answer: COACH_REDIRECT, refused: true, calledModel: true });
  });
  it("a stray forbidden word in the answer → the redirect", async () => {
    expect(answerViolates("You could invest the rest.")).toBe(true);
    expect(answerViolates("You can afford two more coffees.")).toBe(true);
    expect(answerViolates("Keep your streak going by planning meals.")).toBe(false);
    const { client } = mockClient([text("Put it in an index fund and invest it.")]);
    const r = await coachAnswer(client, "claude-test", { question: "Any tips for my round-up rule?", data: fakeData().data });
    expect(r.answer).toBe(COACH_REDIRECT);
    expect(r.refused).toBe(true);
  });
  it("a model refusal stop → the redirect", async () => {
    const { client } = mockClient([{ content: [], stop_reason: "refusal", usage: { input_tokens: 5, output_tokens: 0 } }]);
    const r = await coachAnswer(client, "claude-test", { question: "Help me with my streak", data: fakeData().data });
    expect(r).toMatchObject({ answer: COACH_REDIRECT, refused: true });
  });
});

describe("coach loop", () => {
  it("runs the coach tools with the coach system prompt and returns the answer", async () => {
    const { data, calls } = fakeData();
    const { client, create } = mockClient([
      { content: [{ type: "tool_use", id: "t1", name: "coach_streak", input: {} }], stop_reason: "tool_use", usage: { input_tokens: 200, output_tokens: 30 } },
      text("You're 4 days in. Plan a free activity for Saturday to keep it going."),
    ]);
    const r = await coachAnswer(client, "claude-test", { question: "How do I keep my streak going?", data });
    expect(r).toMatchObject({ refused: false, calledModel: true, toolsUsed: ["coach_streak"], toolCalls: 1, inputTokens: 200 + 100, outputTokens: 30 + 20 });
    expect(r.answer).toContain("4 days");
    expect(calls).toEqual(["streak"]);
    const first = (create.mock.calls[0] as unknown as [{ system: string; tools: Array<{ name: string }>; tool_choice: unknown }])[0];
    expect(first.system).toBe(COACH_SYSTEM);
    expect(first.tools.map((t) => t.name)).toEqual([...COACH_TOOL_NAMES]);
    expect(first.tool_choice).toEqual({ type: "auto" });
  });
});
