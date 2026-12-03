// `weather` saving rule (0016, PennyVault batch 3B, US only). Pure (no env/db):
// US bounds + rounding for the user's place, the NWS observation → day
// aggregation, and which recorded days meet a rule's condition. Matching itself
// stays in savingRules.ts `ruleHits` (weather days are passed in, like habit logs).

export const WEATHER_CONDITIONS = ["rain", "snow", "temp_above", "temp_below"] as const;
export type WeatherCondition = (typeof WEATHER_CONDITIONS)[number];
export const TEMP_CONDITIONS: ReadonlySet<WeatherCondition> = new Set(["temp_above", "temp_below"]);
/** threshold range, °F. */
export const THRESHOLD_MIN_F = -60;
export const THRESHOLD_MAX_F = 130;
/** Liquid precipitation (outside snow hours) that counts as a rainy day: 0.01 in. */
export const RAIN_MIN_MM = 0.25;
export const PLACE_MAX = 80;

/** One recorded day at a rounded point (weather_days row). null = not observed. */
export type WeatherDay = {
  date: string;
  precipMm: number | null;
  snowMm: number | null;
  tmaxC: number | null;
  tminC: number | null;
  conditions: string | null; // comma-separated flags: rain, snow
};

// ---------------------------------------------------------------- location

/** Rough boxes the NWS covers for us: contiguous US, Alaska (incl. the Aleutians east of 180°), Hawaii, Puerto Rico + USVI. */
const US_BOXES: ReadonlyArray<[latMin: number, latMax: number, lonMin: number, lonMax: number]> = [
  [24.3, 49.5, -125.0, -66.8], // contiguous US
  [51.0, 71.6, -180.0, -129.9], // Alaska
  [18.8, 22.4, -160.6, -154.7], // Hawaii (main islands)
  [17.6, 18.6, -67.4, -64.5], // Puerto Rico + US Virgin Islands
];

export const round2coord = (n: number) => Math.round(n * 100) / 100;

export function inUsBounds(lat: number, lon: number): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return false;
  return US_BOXES.some(([a, b, c, d]) => lat >= a && lat <= b && lon >= c && lon <= d);
}

// ---------------------------------------------------------------- matching

export const cToF = (c: number) => (c * 9) / 5 + 32;

const flags = (d: WeatherDay) => new Set((d.conditions ?? "").split(",").filter(Boolean));

/** Does a recorded day meet the condition? Missing values are never a hit. */
export function weatherDayHits(condition: WeatherCondition, threshold: number | null, d: WeatherDay): boolean {
  switch (condition) {
    case "rain":
      if (flags(d).has("rain")) return true;
      return d.precipMm !== null && d.precipMm - (d.snowMm ?? 0) >= RAIN_MIN_MM;
    case "snow":
      return flags(d).has("snow");
    case "temp_above":
      return threshold !== null && d.tmaxC !== null && cToF(d.tmaxC) >= threshold - 1e-9;
    case "temp_below":
      return threshold !== null && d.tminC !== null && cToF(d.tminC) <= threshold + 1e-9;
    default:
      return false;
  }
}

// ---------------------------------------------------------------- aggregation

/** The parts of an NWS observation (GeoJSON feature `properties`) we read. */
export type NwsQuantity = { unitCode?: string | null; value?: number | null } | null | undefined;
export type NwsObservation = {
  timestamp?: string | null;
  textDescription?: string | null;
  temperature?: NwsQuantity;
  precipitationLastHour?: NwsQuantity;
  presentWeather?: Array<{ weather?: string | null; rawString?: string | null }> | null;
};

const num = (q: NwsQuantity): number | null => (q && typeof q.value === "number" && Number.isFinite(q.value) ? q.value : null);

export function tempC(q: NwsQuantity): number | null {
  const v = num(q);
  if (v === null) return null;
  const u = q?.unitCode ?? "wmoUnit:degC";
  if (/degF$/.test(u)) return ((v - 32) * 5) / 9;
  if (/K$/.test(u) && !/degC/.test(u)) return v - 273.15;
  return v;
}

export function precipMm(q: NwsQuantity): number | null {
  const v = num(q);
  if (v === null || v < 0) return null;
  const u = q?.unitCode ?? "wmoUnit:mm";
  if (/:m$/.test(u)) return v * 1000;
  if (/:in$|inch/i.test(u)) return v * 25.4;
  return v;
}

const SNOW_WEATHER = /snow|ice_crystals|snow_grains|snow_pellets/i;
const RAIN_WEATHER = /rain|drizzle/i;

/** Rain / snow flags for one observation, from present weather codes or the text ("Light Rain", "Snow Showers"). */
export function observationFlags(o: NwsObservation): { rain: boolean; snow: boolean } {
  const codes = (o.presentWeather ?? []).map((w) => w.weather ?? "").join(" ");
  const text = o.textDescription ?? "";
  const snow = SNOW_WEATHER.test(codes) || /snow|sleet|flurr/i.test(text);
  const rain = RAIN_WEATHER.test(codes) || /rain|drizzle/i.test(text) || (/showers?|thunder/i.test(text) && !/snow/i.test(text));
  return { rain, snow };
}

/**
 * One local day from its observations (already limited to that day by the caller).
 * precip = Σ over clock hours (UTC hour of the timestamp) of the LARGEST
 * precipitationLastHour reported in that hour (special reports repeat the hour's
 * running total, so summing them all would double count). snow = the part of that
 * in hours where snow was observed. Temps = max/min of the observed temperature.
 * No observations → null (no row, no hit).
 */
export function aggregateObservations(date: string, obs: readonly NwsObservation[]): WeatherDay | null {
  const valid = obs.filter((o) => o && typeof o.timestamp === "string");
  if (!valid.length) return null;
  const hourPrecip = new Map<string, number>();
  const snowHours = new Set<string>();
  let tmax: number | null = null;
  let tmin: number | null = null;
  let rain = false;
  let snow = false;
  for (const o of valid) {
    const hour = new Date(o.timestamp!).toISOString().slice(0, 13);
    const p = precipMm(o.precipitationLastHour);
    if (p !== null) hourPrecip.set(hour, Math.max(hourPrecip.get(hour) ?? 0, p));
    const t = tempC(o.temperature);
    if (t !== null) {
      tmax = tmax === null ? t : Math.max(tmax, t);
      tmin = tmin === null ? t : Math.min(tmin, t);
    }
    const f = observationFlags(o);
    rain ||= f.rain;
    if (f.snow) {
      snow = true;
      snowHours.add(hour);
    }
  }
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const precip = hourPrecip.size ? r2([...hourPrecip.values()].reduce((s, v) => s + v, 0)) : null;
  const snowMm = hourPrecip.size ? r2([...hourPrecip].filter(([h]) => snowHours.has(h)).reduce((s, [, v]) => s + v, 0)) : null;
  const conditions = [rain ? "rain" : null, snow ? "snow" : null].filter(Boolean).join(",");
  return {
    date,
    precipMm: precip,
    snowMm,
    tmaxC: tmax === null ? null : r2(tmax),
    tminC: tmin === null ? null : r2(tmin),
    conditions: conditions || null,
  };
}

// ---------------------------------------------------------------- what the worker records

/** NWS keeps ~7 days of observations: catch up at most this many days back. */
export const WEATHER_CATCHUP_DAYS = 6;
/** Local hour after which yesterday counts as complete (observations can lag ~20 min). */
export const WEATHER_RECORD_HOUR = 1;

/**
 * Local days to record at a point: yesterday back to max(earliest active weather rule
 * start, today − WEATHER_CATCHUP_DAYS), minus days already recorded; oldest first.
 * Nothing before `since` (no backfill) and nothing before WEATHER_RECORD_HOUR.
 */
export function weatherDatesDue(since: string, localToday: string, localHour: number, recorded: ReadonlySet<string>): string[] {
  if (localHour < WEATHER_RECORD_HOUR) return [];
  const day = (n: number) => new Date(Date.parse(`${localToday}T00:00:00Z`) - n * 86_400_000).toISOString().slice(0, 10);
  const out: string[] = [];
  for (let n = WEATHER_CATCHUP_DAYS; n >= 1; n--) {
    const d = day(n);
    if (d >= since && !recorded.has(d)) out.push(d);
  }
  return out;
}

// ---------------------------------------------------------------- local days

/** Offset (ms) of `tz` from UTC at instant `t`. */
function tzOffsetMs(tz: string, t: number): number {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
  const p = Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second);
  return asUtc - Math.floor(t / 1000) * 1000;
}

/** The UTC instant of local midnight starting `date` in `tz`. */
export function localMidnightUtc(date: string, tz: string): Date {
  const naive = Date.parse(`${date}T00:00:00Z`);
  let t = naive - tzOffsetMs(tz, naive);
  t = naive - tzOffsetMs(tz, t); // second pass settles DST edges
  return new Date(t);
}

/** [start, end) of the local day `date` in `tz`, as ISO strings (NWS start/end params). */
export function localDayRange(date: string, tz: string): { start: string; end: string } {
  const next = new Date(Date.parse(`${date}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
  return { start: localMidnightUtc(date, tz).toISOString(), end: localMidnightUtc(next, tz).toISOString() };
}
