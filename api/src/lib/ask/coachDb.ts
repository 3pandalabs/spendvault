// CoachData for ONE user: every read is bound to `userId` here, never taken
// from the model. No merchants, no transactions, no household data.
import { loadGoals, loadSavingRuleHits, loadSavingRules } from "../toolsDb.js";
import type { CoachData } from "./coach.js";

export function coachDataFor(userId: string, currency: string, today: string): CoachData {
  let rulesP: ReturnType<typeof loadSavingRules> | null = null;
  let goalsP: ReturnType<typeof loadGoals> | null = null;
  const rules = () => (rulesP ??= loadSavingRules(userId, currency, today));
  const goals = () => (goalsP ??= loadGoals(userId, today));
  return {
    currency,
    today,
    async rules() {
      const [r, g] = await Promise.all([rules(), goals()]);
      const names = new Map(g.map((x) => [x.id, x.name]));
      return r.rules.map((x) => ({
        kind: x.kind,
        active: x.active,
        amount: x.amount,
        cadence: x.cadence ?? null,
        category: x.category,
        goalName: names.get(x.goalId) ?? null,
        startsOn: x.startsOn,
        stats: x.stats,
      }));
    },
    async streak() {
      const s = (await rules()).streak;
      return { current: s.current, best90: s.best90, through: s.through, freezesLeft: s.freezesLeft };
    },
    async goals() {
      return (await goals()).map((g) => ({
        name: g.name,
        targetAmount: g.targetAmount,
        targetDate: g.targetDate,
        saved: g.progress.saved,
        remaining: g.progress.remaining,
        percent: Math.round(g.progress.progress * 100),
        perWeekNeeded: g.perWeekNeeded,
        onTrack: g.onTrack,
        status: g.progress.status,
      }));
    },
    async hits(from, to) {
      return (await loadSavingRuleHits(userId, currency, today, from, to)).items.map((h) => ({ kind: h.kind, ruleId: h.ruleId, amount: h.amount, postedOn: h.postedOn }));
    },
  };
}
