// 0016: NWS client with a mocked fetch: /points → observation stations →
// observations for one local day, the required User-Agent, /points caching, the
// next station when the nearest has no data, and the gap between requests.
import { describe, expect, it } from "vitest";
import { NWS_USER_AGENT, NwsClient, NwsError, type FetchLike } from "../../src/lib/weather/nws.js";

type Call = { url: string; headers: Record<string, string> };

function fakeNws(opts: { emptyStations?: string[]; status?: number } = {}) {
  const calls: Call[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, headers: init.headers });
    const u = new URL(url);
    const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body });
    if (opts.status) return { ok: false, status: opts.status, json: async () => ({}) };
    if (u.pathname.startsWith("/points/")) return json({ properties: { timeZone: "America/New_York", observationStations: "https://api.weather.gov/gridpoints/OKX/33,35/stations" } });
    if (u.pathname.endsWith("/stations")) return json({ features: [{ properties: { stationIdentifier: "KNYC" } }, { properties: { stationIdentifier: "KLGA" } }, { properties: { stationIdentifier: "KJFK" } }] });
    const m = u.pathname.match(/^\/stations\/(\w+)\/observations$/);
    if (m) {
      if (opts.emptyStations?.includes(m[1])) return json({ features: [] });
      return json({
        features: [
          { properties: { timestamp: "2026-12-02T04:51:00+00:00", textDescription: "Rain", temperature: { unitCode: "wmoUnit:degC", value: 20 }, precipitationLastHour: { unitCode: "wmoUnit:mm", value: 9 } } }, // previous local day
          { properties: { timestamp: "2026-12-02T14:51:00+00:00", textDescription: "Light Rain", temperature: { unitCode: "wmoUnit:degC", value: 8 }, precipitationLastHour: { unitCode: "wmoUnit:mm", value: 1.5 } } },
          { properties: { timestamp: "2026-12-02T20:51:00+00:00", textDescription: "Cloudy", temperature: { unitCode: "wmoUnit:degC", value: 11 }, precipitationLastHour: { unitCode: "wmoUnit:mm", value: null } } },
        ],
      });
    }
    return { ok: false, status: 404, json: async () => ({}) };
  };
  return { calls, fetchImpl };
}

function client(f: FetchLike) {
  const sleeps: number[] = [];
  let t = 1_000_000;
  const c = new NwsClient(f, async (ms) => {
    sleeps.push(ms);
    t += ms;
  }, () => t);
  return { c, sleeps };
}

describe("NwsClient", () => {
  it("points → stations → observations for the local day, with the User-Agent", async () => {
    const { calls, fetchImpl } = fakeNws();
    const { c, sleeps } = client(fetchImpl);
    const d = await c.day(40.71, -74.0, "2026-12-02");
    expect(d).toEqual({ date: "2026-12-02", precipMm: 1.5, snowMm: 0, tmaxC: 11, tminC: 8, conditions: "rain" });
    expect(calls.map((x) => new URL(x.url).pathname)).toEqual(["/points/40.71,-74", "/gridpoints/OKX/33,35/stations", "/stations/KNYC/observations"]);
    for (const x of calls) {
      expect(x.headers["User-Agent"]).toBe("PennyVault (3pandas@3pandalabs.com)");
      expect(x.headers.Accept).toBe("application/geo+json");
    }
    expect(NWS_USER_AGENT).toBe("PennyVault (3pandas@3pandalabs.com)");
    const q = new URL(calls[2].url).searchParams;
    expect(q.get("start")).toBe("2026-12-02T05:00:00.000Z");
    expect(q.get("end")).toBe("2026-12-03T05:00:00.000Z");
    // Sequential with a gap between requests.
    expect(sleeps.length).toBe(2);
    expect(sleeps.every((ms) => ms > 0 && ms <= 1000)).toBe(true);
  });

  it("caches /points and stations per point", async () => {
    const { calls, fetchImpl } = fakeNws();
    const { c } = client(fetchImpl);
    await c.day(40.71, -74.0, "2026-12-01");
    await c.day(40.71, -74.0, "2026-12-02");
    expect(calls.filter((x) => x.url.includes("/points/")).length).toBe(1);
    expect(calls.filter((x) => x.url.endsWith("/stations")).length).toBe(1);
  });

  it("next station when the nearest has nothing; none with data → null", async () => {
    const a = fakeNws({ emptyStations: ["KNYC"] });
    expect((await client(a.fetchImpl).c.day(40.71, -74.0, "2026-12-02"))?.tmaxC).toBe(11);
    expect(a.calls.map((x) => new URL(x.url).pathname).slice(-2)).toEqual(["/stations/KNYC/observations", "/stations/KLGA/observations"]);
    const b = fakeNws({ emptyStations: ["KNYC", "KLGA"] });
    expect(await client(b.fetchImpl).c.day(40.71, -74.0, "2026-12-02")).toBeNull();
    expect(b.calls.some((x) => x.url.includes("KJFK"))).toBe(false); // at most 2 stations
  });

  it("HTTP errors throw NwsError (no coordinates in the message)", async () => {
    const { fetchImpl } = fakeNws({ status: 503 });
    const err = await client(fetchImpl).c.day(40.71, -74.0, "2026-12-02").catch((e) => e);
    expect(err).toBeInstanceOf(NwsError);
    expect(err.status).toBe(503);
    expect(err.message).not.toMatch(/40\.71|74/);
  });
});
