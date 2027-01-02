// LOCAL ONLY (no Docker, no prod): the full API on in-memory PGlite, all migrations, plus the
// fabricated demo user from seed.ts (jordan.lee@example.com / demo-password-123, USD). Used for
// Play Store screenshots (android/PLAY_LISTING.md shot list).
//   cd api && npx vitest run --config localdev/vitest.localdev.ts     # serves :8080 until killed
//   cd web && NEXT_PUBLIC_API_URL=http://localhost:8080 npx next dev --webpack -p 3000
//   PWMOD=<path to playwright@1.49 package> SCROLL='{"2":1278,"3":140,"4":290,"5":1105,"6":740}' \
//     node api/localdev/shoot.cjs <out dir>                          # 432x768 @2.5x = 1080x1920 PNGs
// The clock is frozen at FAKE_TODAY (default 2026-12-29) so "this month" has data; shoot.cjs
// fakes the browser clock to match. Mailer, AI, deals and Temporal are all off.
import { describe, it, vi } from "vitest";

vi.hoisted(() => {
  process.env.DATABASE_URL = "postgres://pglite/local";
  process.env.JWT_SECRET = "local-dev-secret-local-dev-secret";
  process.env.DATA_KEY = "1".repeat(64);
  process.env.WEB_ORIGIN = "http://localhost:3000";
  process.env.CORS_ORIGINS = "http://localhost:3000";
  process.env.PORT = "8080";
  process.env.BILLING = "off";
  process.env.MAILER_URL = "";
  process.env.SMTP_USER = "";
  process.env.SMTP_PASS = "";
  process.env.NEW_USER_ALERT_EMAIL = "off";
  process.env.ANTHROPIC_API_KEY = "";
  process.env.PROCESS_INLINE = "true";
  process.env.DEALS_ENABLED = "off";
  process.env.API_ORIGIN = "http://localhost:8080";
});

vi.mock("../src/db/index.js", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("../src/db/schema.js");
  const client = new PGlite();
  const db = drizzle(client, { schema });
  return { db, pool: { end: async () => client.close() }, schema };
});

const TODAY = process.env.FAKE_TODAY ?? "2026-12-29";

describe("local dev server", () => {
  it("serves until killed", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(`${TODAY}T17:00:00Z`), shouldAdvanceTime: true });
    const { migrate } = await import("drizzle-orm/pglite/migrator");
    const { db } = await import("../src/db/index.js");
    await migrate(db as never, { migrationsFolder: "./drizzle" });
    await import("../src/index.js");
    // wait for listen
    for (let i = 0; i < 100; i++) {
      try {
        const r = await fetch("http://127.0.0.1:8080/health");
        if (r.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 200));
    }
    const res = await fetch("http://127.0.0.1:8080/auth/signup", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "jordan.lee@example.com", password: "demo-password-123", displayName: "Jordan Lee", baseCurrency: "USD" }),
    });
    const body = (await res.json()) as { user: { id: string } };
    const { seed } = await import("./seed.js");
    await seed(body.user.id, TODAY);
    console.log("LOCALDEV READY");
    await new Promise(() => {});
  }, 24 * 3600 * 1000);
});
