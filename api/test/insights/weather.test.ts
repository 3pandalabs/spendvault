// 0016 (pure): weather rule. US bounds + rounding, NWS observation → day
// aggregation, which days meet a condition, ruleHits for the weather kind (one
// hit per qualifying recorded day on/after startsOn and before today), and the
// days the worker should record.
import { describe, expect, it } from "vitest";
import { computeSavingRules, ruleHits, ruleLimits, type SavingRuleInput } from "../../src/lib/insights/savingRules.js";
import {
  aggregateObservations,
  inUsBounds,
  localDayRange,
  observationFlags,
  round2coord,
  weatherDatesDue,
  weatherDayHits,
  type NwsObservation,
  type WeatherDay,
} from "../../src/lib/insights/weather.js";

const TODAY = "2026-12-03";

const rule = (p: Partial<SavingRuleInput>): SavingRuleInput => ({
  id: "w1",
  goalId: "g1",
  kind: "weather",
  match: null,
  category: null,
  minAmount: null,
  amount: 2,
  active: true,
  startsOn: "2026-11-28",
  condition: "rain",
  threshold: null,
  ...p,
});

const day = (date: string, p: Partial<WeatherDay> = {}): WeatherDay => ({ date, precipMm: 0, snowMm: 0, tmaxC: 10, tminC: 2, conditions: null, ...p });

const obs = (timestamp: string, p: Partial<NwsObservation> = {}): NwsObservation => ({ timestamp, textDescription: "Cloudy", temperature: { unitCode: "wmoUnit:degC", value: 5 }, precipitationLastHour: { unitCode: "wmoUnit:mm", value: null }, presentWeather: [], ...p });

describe("location", () => {
  it("US boxes incl. AK, HI, PR; others rejected", () => {
    for (const [lat, lon] of [[40.71, -74.01], [61.22, -149.9], [21.31, -157.86], [18.47, -66.11], [47.61, -122.33], [25.76, -80.19]]) expect(inUsBounds(lat, lon), `${lat},${lon}`).toBe(true);
    for (const [lat, lon] of [[51.51, -0.13], [19.08, 72.88], [49.9, -97.1], [19.43, -99.13], [-33.87, 151.21], [NaN, 0]]) expect(inUsBounds(lat, lon), `${lat},${lon}`).toBe(false);
  });

  it("rounds to 2 decimals", () => {
    expect(round2coord(40.712776)).toBe(40.71);
    expect(round2coord(-74.005974)).toBe(-74.01);
  });
});

describe("aggregation", () => {
  it("precip = Σ per clock hour of the largest report (specials don't double count)", () => {
    const d = aggregateObservations("2026-12-02", [
      obs("2026-12-02T10:15:00Z", { precipitationLastHour: { unitCode: "wmoUnit:mm", value: 0.5 }, textDescription: "Light Rain" }),
      obs("2026-12-02T10:54:00Z", { precipitationLastHour: { unitCode: "wmoUnit:mm", value: 1.2 }, textDescription: "Rain" }),
      obs("2026-12-02T11:54:00Z", { precipitationLastHour: { unitCode: "wmoUnit:m", value: 0.0008 } }),
      obs("2026-12-02T12:54:00Z", { temperature: { unitCode: "wmoUnit:degF", value: 50 } }),
      obs("2026-12-02T13:54:00Z", { temperature: { unitCode: "wmoUnit:degC", value: -1.5 } }),
    ])!;
    expect(d.precipMm).toBe(2);
    expect(d.snowMm).toBe(0);
    expect(d.tmaxC).toBe(10);
    expect(d.tminC).toBe(-1.5);
    expect(d.conditions).toBe("rain");
  });

  it("snow hours, present weather codes, null values", () => {
    const d = aggregateObservations("2026-12-02", [
      obs("2026-12-02T05:54:00Z", { textDescription: "Snow Showers", precipitationLastHour: { unitCode: "wmoUnit:mm", value: 1 }, temperature: { value: null } }),
      obs("2026-12-02T06:54:00Z", { textDescription: "", presentWeather: [{ weather: "snow" }], precipitationLastHour: { unitCode: "wmoUnit:mm", value: 0.4 }, temperature: undefined }),
    ])!;
    expect(d.conditions).toBe("snow");
    expect(d.snowMm).toBe(1.4);
    expect(d.precipMm).toBe(1.4);
    expect(d.tmaxC).toBeNull();
    expect(d.tminC).toBeNull();
  });

  it("no observations → null; nothing reported → null values, no flags", () => {
    expect(aggregateObservations("2026-12-02", [])).toBeNull();
    const d = aggregateObservations("2026-12-02", [obs("2026-12-02T05:54:00Z", { temperature: null, precipitationLastHour: null, textDescription: null })])!;
    expect(d).toEqual({ date: "2026-12-02", precipMm: null, snowMm: null, tmaxC: null, tminC: null, conditions: null });
  });

  it("flags from text", () => {
    expect(observationFlags({ textDescription: "Thunderstorms and Rain" })).toEqual({ rain: true, snow: false });
    expect(observationFlags({ textDescription: "Showers in the Vicinity" })).toEqual({ rain: true, snow: false });
    expect(observationFlags({ textDescription: "Snow Showers" })).toEqual({ rain: false, snow: true });
    expect(observationFlags({ textDescription: "Light Rain and Snow" })).toEqual({ rain: true, snow: true });
    expect(observationFlags({ textDescription: "Mostly Cloudy" })).toEqual({ rain: false, snow: false });
    expect(observationFlags({ presentWeather: [{ weather: "drizzle" }] })).toEqual({ rain: true, snow: false });
  });
});

describe("weatherDayHits", () => {
  it("rain: flag or ≥ 0.25 mm outside snow; snow: flag only", () => {
    expect(weatherDayHits("rain", null, day("d", { conditions: "rain" }))).toBe(true);
    expect(weatherDayHits("rain", null, day("d", { precipMm: 0.3 }))).toBe(true);
    expect(weatherDayHits("rain", null, day("d", { precipMm: 0.2 }))).toBe(false);
    expect(weatherDayHits("rain", null, day("d", { precipMm: 3, snowMm: 3, conditions: "snow" }))).toBe(false);
    expect(weatherDayHits("rain", null, day("d", { precipMm: null }))).toBe(false);
    expect(weatherDayHits("snow", null, day("d", { conditions: "rain,snow" }))).toBe(true);
    expect(weatherDayHits("snow", null, day("d", { precipMm: 5 }))).toBe(false);
  });

  it("temps in °F, inclusive; null never hits", () => {
    expect(weatherDayHits("temp_above", 86, day("d", { tmaxC: 30 }))).toBe(true); // 86 °F
    expect(weatherDayHits("temp_above", 87, day("d", { tmaxC: 30 }))).toBe(false);
    expect(weatherDayHits("temp_below", 32, day("d", { tminC: 0 }))).toBe(true);
    expect(weatherDayHits("temp_below", 31, day("d", { tminC: 0 }))).toBe(false);
    expect(weatherDayHits("temp_above", 50, day("d", { tmaxC: null }))).toBe(false);
    expect(weatherDayHits("temp_below", null, day("d", { tminC: -20 }))).toBe(false);
  });
});

describe("ruleHits: weather", () => {
  const days = [
    day("2026-11-27", { conditions: "rain" }), // before startsOn
    day("2026-11-28", { conditions: "rain" }),
    day("2026-11-29"),
    day("2026-11-30", { precipMm: 4 }),
    day("2026-12-02", { conditions: "rain" }),
    day("2026-12-03", { conditions: "rain" }), // today: not complete
  ];

  it("one synthetic hit per qualifying day on/after startsOn, ≤ today − 1", () => {
    const hits = ruleHits([rule({})], [], "USD", TODAY, [], days);
    expect(hits.map((h) => h.postedOn)).toEqual(["2026-12-02", "2026-11-30", "2026-11-28"]);
    expect(hits[0]).toEqual({ hitId: "w1:2026-12-02", kind: "weather", transactionId: null, ruleId: "w1", goalId: "g1", amount: 2, postedOn: "2026-12-02", merchant: null, txnAmount: null });
  });

  it("duplicate day rows count once; no days or no condition → no hits", () => {
    expect(ruleHits([rule({})], [], "USD", TODAY, [], [...days, day("2026-11-30", { conditions: "rain" })]).length).toBe(3);
    expect(ruleHits([rule({})], [], "USD", TODAY, [], [])).toEqual([]);
    expect(ruleHits([rule({ condition: null })], [], "USD", TODAY, [], days)).toEqual([]);
  });

  it("temp rule + stats + owed", () => {
    const hot = [day("2026-12-01", { tmaxC: 35 }), day("2026-12-02", { tmaxC: 20 })];
    const r = rule({ condition: "temp_above", threshold: 90, amount: 5 });
    const out = computeSavingRules([r], [], [{ goalId: "g1", amount: 1, contributedOn: "2026-12-02" }], "USD", TODAY, [], [], hot);
    expect(out.stats.get("w1")).toEqual({ hits: 1, earned: 5, hitsThisWeek: 1, earnedThisWeek: 5 });
    expect(out.owedByGoal).toEqual([{ goalId: "g1", owed: 4 }]);
  });

  it("limits table has the weather row", () => {
    expect(ruleLimits("USD").weatherMax).toBe(100);
    expect(ruleLimits("INR").weatherMax).toBe(5_000);
  });
});

describe("worker schedule", () => {
  it("yesterday back 6 days, not before since, minus recorded, after 01:00 only", () => {
    expect(weatherDatesDue("2026-11-01", TODAY, 2, new Set())).toEqual(["2026-11-27", "2026-11-28", "2026-11-29", "2026-11-30", "2026-12-01", "2026-12-02"]);
    expect(weatherDatesDue("2026-12-01", TODAY, 2, new Set(["2026-12-01"]))).toEqual(["2026-12-02"]);
    expect(weatherDatesDue("2026-12-03", TODAY, 5, new Set())).toEqual([]);
    expect(weatherDatesDue("2026-11-01", TODAY, 0, new Set())).toEqual([]);
  });

  it("local day range across time zones and DST", () => {
    expect(localDayRange("2026-12-02", "America/New_York")).toEqual({ start: "2026-12-02T05:00:00.000Z", end: "2026-12-03T05:00:00.000Z" });
    expect(localDayRange("2026-07-02", "America/Los_Angeles")).toEqual({ start: "2026-07-02T07:00:00.000Z", end: "2026-07-03T07:00:00.000Z" });
    expect(localDayRange("2026-03-08", "America/Chicago")).toEqual({ start: "2026-03-08T06:00:00.000Z", end: "2026-03-09T05:00:00.000Z" });
    expect(localDayRange("2026-12-02", "Pacific/Honolulu")).toEqual({ start: "2026-12-02T10:00:00.000Z", end: "2026-12-03T10:00:00.000Z" });
  });
});
