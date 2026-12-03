// US National Weather Service API client (api.weather.gov) for the `weather`
// saving rule (0016). No key; public-domain data; a User-Agent is required.
// No env/db: `fetch` and `sleep` are injected so tests run offline.
// Polite by design: one request at a time with a gap, /points cached per point.
// Only rounded coordinates are ever sent; never a user id. Logs nothing itself.
import { aggregateObservations, localDayRange, type NwsObservation, type WeatherDay } from "../insights/weather.js";

export const NWS_BASE = "https://api.weather.gov";
export const NWS_USER_AGENT = "PennyVault (3pandas@3pandalabs.com)";
/** Gap between two requests. */
export const NWS_GAP_MS = 1_000;
/** /points answers (grid, zone, stations URL) change rarely; NWS asks to re-check now and then. */
export const POINTS_TTL_MS = 7 * 24 * 3_600_000;
/** Stations to try per day (nearest first) when the nearest has no observations. */
export const MAX_STATIONS = 2;

export type FetchLike = (url: string, init: { headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export class NwsError extends Error {
  constructor(
    readonly status: number,
    readonly path: string,
  ) {
    super(`nws ${status} ${path}`);
  }
}

type PointInfo = { timeZone: string; stationsUrl: string; stations: string[] | null; at: number };

/** "39.70" → "39.7": the form /points expects without a redirect. */
export const coord = (n: number) => String(Math.round(n * 100) / 100);

export class NwsClient {
  private last = 0;
  private points = new Map<string, PointInfo>();

  constructor(
    private readonly fetchImpl: FetchLike = fetch as unknown as FetchLike,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    private readonly now: () => number = Date.now,
    private readonly gapMs = NWS_GAP_MS,
  ) {}

  private async get(url: string): Promise<unknown> {
    const wait = this.last + this.gapMs - this.now();
    if (wait > 0) await this.sleep(wait);
    this.last = this.now();
    const res = await this.fetchImpl(url, { headers: { "User-Agent": NWS_USER_AGENT, Accept: "application/geo+json" } });
    this.last = this.now();
    if (!res.ok) throw new NwsError(res.status, new URL(url).pathname.split("/").slice(0, 2).join("/"));
    return res.json();
  }

  /** /points/{lat},{lon}: the point's time zone and its observation-stations URL (cached). */
  async point(lat: number, lon: number): Promise<PointInfo> {
    const key = `${coord(lat)},${coord(lon)}`;
    const hit = this.points.get(key);
    if (hit && this.now() - hit.at < POINTS_TTL_MS) return hit;
    const body = (await this.get(`${NWS_BASE}/points/${key}`)) as { properties?: { timeZone?: string; observationStations?: string } };
    const p = body?.properties;
    if (!p?.timeZone || !p.observationStations) throw new NwsError(502, "/points");
    const info: PointInfo = { timeZone: p.timeZone, stationsUrl: p.observationStations, stations: null, at: this.now() };
    this.points.set(key, info);
    return info;
  }

  /** Station ids near the point, nearest first (cached with the point). */
  async stations(info: PointInfo): Promise<string[]> {
    if (info.stations) return info.stations;
    const body = (await this.get(info.stationsUrl)) as { features?: Array<{ properties?: { stationIdentifier?: string } }> };
    info.stations = (body?.features ?? []).map((f) => f.properties?.stationIdentifier).filter((s): s is string => typeof s === "string" && /^[A-Za-z0-9]+$/.test(s));
    return info.stations;
  }

  /** Observations at a station in [start, end). */
  async observations(stationId: string, start: string, end: string): Promise<NwsObservation[]> {
    const q = new URLSearchParams({ start, end, limit: "500" });
    const body = (await this.get(`${NWS_BASE}/stations/${encodeURIComponent(stationId)}/observations?${q}`)) as { features?: Array<{ properties?: NwsObservation }> };
    return (body?.features ?? []).map((f) => f.properties).filter((p): p is NwsObservation => Boolean(p));
  }

  /**
   * One local day at a point: /points → stations → that day's observations (nearest
   * station with any; up to MAX_STATIONS). null = no observations (no row, no hit).
   */
  async day(lat: number, lon: number, date: string): Promise<WeatherDay | null> {
    const info = await this.point(lat, lon);
    const { start, end } = localDayRange(date, info.timeZone);
    for (const s of (await this.stations(info)).slice(0, MAX_STATIONS)) {
      const [a, b] = [Date.parse(start), Date.parse(end)];
      const inDay = (await this.observations(s, start, end)).filter((o) => {
        const t = Date.parse(o.timestamp ?? "");
        return t >= a && t < b;
      });
      const d = aggregateObservations(date, inDay);
      if (d) return d;
    }
    return null;
  }
}
