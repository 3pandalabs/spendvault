// Worker side of the `weather` saving rule (0016): record one weather_days row per
// rounded point per local day, from the NWS API, going forward only (no backfill
// before a rule exists). Run by the hourly insights sweep. weather_days has no user
// id; the point query selects locations only, so logs can't pair a user with a place.
// Logs counts only (never coordinates or user ids).
import { and, eq, gte, sql } from "drizzle-orm";
import { db } from "../../db/index.js";
import { weatherDays } from "../../db/schema.js";
import { weatherDatesDue, WEATHER_CATCHUP_DAYS } from "../insights/weather.js";
import { hourIn, todayIn } from "../userTime.js";
import { NwsClient } from "./nws.js";

/** Points handled per sweep (each costs ~1–4 requests at 1 s apart). */
export const MAX_POINTS_PER_SWEEP = 100;
/** A day that came back empty (or failed) is retried at most this often. */
export const RETRY_AFTER_MS = 6 * 3_600_000;

const log = (msg: string, fields: Record<string, string | number> = {}) => console.log(JSON.stringify({ level: "info", component: "weather", msg, ...fields }));

let client = new NwsClient();
const attempts = new Map<string, number>();

/** Tests: swap the client (mocked fetch) and clear the retry memory. */
export function setNwsClient(c: NwsClient): void {
  client = c;
  attempts.clear();
}

/** Distinct rounded points of users with an active weather rule, with the earliest such rule's start. No user ids. */
async function activePoints(): Promise<Array<{ lat: string; lon: string; since: string }>> {
  const r = await db.execute<{ lat: string; lon: string; since: string }>(sql`
    SELECT u.weather_lat::text AS lat, u.weather_lon::text AS lon, min(r.starts_on)::text AS since
    FROM saving_rules r JOIN users u ON u.id = r.user_id
    WHERE r.kind = 'weather' AND r.active AND u.deleted_at IS NULL
      AND u.weather_lat IS NOT NULL AND u.weather_lon IS NOT NULL
    GROUP BY u.weather_lat, u.weather_lon
    ORDER BY u.weather_lat, u.weather_lon
    LIMIT ${MAX_POINTS_PER_SWEEP}`);
  return r.rows;
}

/** Records due days for every active point. Returns { points, recorded, empty, failed }. */
export async function recordWeatherDays(now = new Date()): Promise<{ points: number; recorded: number; empty: number; failed: number }> {
  const points = await activePoints();
  let recorded = 0;
  let empty = 0;
  let failed = 0;
  for (const p of points) {
    const lat = Number(p.lat);
    const lon = Number(p.lon);
    try {
      const info = await client.point(lat, lon);
      const today = todayIn(info.timeZone, now);
      const floor = new Date(Date.parse(`${today}T00:00:00Z`) - WEATHER_CATCHUP_DAYS * 86_400_000).toISOString().slice(0, 10);
      const have = await db
        .select({ date: weatherDays.date })
        .from(weatherDays)
        .where(and(eq(weatherDays.lat2, p.lat), eq(weatherDays.lon2, p.lon), gte(weatherDays.date, floor)));
      const due = weatherDatesDue(p.since, today, hourIn(info.timeZone, now), new Set(have.map((h) => h.date)));
      for (const date of due) {
        const key = `${p.lat},${p.lon},${date}`;
        if (now.getTime() - (attempts.get(key) ?? -Infinity) < RETRY_AFTER_MS) continue;
        attempts.set(key, now.getTime());
        const d = await client.day(lat, lon, date);
        if (!d) {
          empty += 1;
          continue;
        }
        const r2 = (n: number | null) => (n === null ? null : n.toFixed(2));
        await db
          .insert(weatherDays)
          .values({ lat2: p.lat, lon2: p.lon, date, precipMm: r2(d.precipMm), snowMm: r2(d.snowMm), tmaxC: r2(d.tmaxC), tminC: r2(d.tminC), conditions: d.conditions })
          .onConflictDoNothing();
        attempts.delete(key);
        recorded += 1;
      }
    } catch (err) {
      failed += 1;
      // Never the coordinates: just the error class/status.
      log("point failed", { error: String((err as Error).message ?? err).replace(/-?\d+\.\d+/g, "#").slice(0, 120) });
    }
  }
  if (points.length) log("weather days", { points: points.length, recorded, empty, failed });
  // Drop retry memory for days that can no longer be fetched.
  for (const [k, t] of attempts) if (now.getTime() - t > 8 * 24 * 3_600_000) attempts.delete(k);
  return { points: points.length, recorded, empty, failed };
}
