-- Hand-written. KEEP THIS IDEMPOTENT: migrations run on every container start.
-- Mirrors src/db/schema.ts (0016, PennyVault batch 3B: `weather` saving rule,
-- US only, data from the National Weather Service API). Math in
-- src/lib/insights/weather.ts + savingRules.ts; the worker job in
-- src/lib/weather/record.ts. (0015 is taken by another branch.)
--
-- The user's weather place: lat/lon rounded to 2 decimals (~1 km) + a city name.
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "weather_lat" numeric(5,2);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "weather_lon" numeric(6,2);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "weather_place" text;--> statement-breakpoint
-- weather rules: rain | snow | temp_above | temp_below; threshold in °F (temp only).
ALTER TABLE "saving_rules" ADD COLUMN IF NOT EXISTS "condition" text;--> statement-breakpoint
ALTER TABLE "saving_rules" ADD COLUMN IF NOT EXISTS "threshold" numeric(6,2);--> statement-breakpoint
-- One observed day per rounded point (shared by every user at that point; no user id).
CREATE TABLE IF NOT EXISTS "weather_days" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "lat2" numeric(5,2) NOT NULL,
  "lon2" numeric(6,2) NOT NULL,
  "date" date NOT NULL,
  "precip_mm" numeric(7,2),
  "snow_mm" numeric(7,2),
  "tmax_c" numeric(5,2),
  "tmin_c" numeric(5,2),
  "conditions" text,
  "fetched_at" timestamptz DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "weather_days_point_date" ON "weather_days" ("lat2", "lon2", "date");
