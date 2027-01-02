// LOCAL ONLY: store screenshots of the local web app (see server.run.ts for the steps).
const { chromium } = require(process.env.PWMOD);
const OUT = process.argv[2];
const only = process.argv[3] ? process.argv[3].split(",").map(Number) : null;
const WEB = "http://localhost:3000";
const API = "http://localhost:8080";
(async () => {
  const login = await (await fetch(`${API}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "jordan.lee@example.com", password: "demo-password-123" }) })).json();
  const rl = await (await fetch(`${API}/receipts`, { headers: { authorization: `Bearer ${login.accessToken}` } })).json();
  const rid = (rl.items ?? rl.receipts ?? [])[0]?.id;
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: +(process.env.VW||432), height: +(process.env.VH||768) }, deviceScaleFactor: +(process.env.DPR||2.5), isMobile: true, hasTouch: true, timezoneId: "America/New_York", colorScheme: "dark",
    userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36" });
  await ctx.addInitScript(([a, r]) => { localStorage.setItem("sv_access_token", a); localStorage.setItem("sv_refresh_token", r); }, [login.accessToken, login.refreshToken]);
  await ctx.addInitScript(() => { const st = document.createElement("style"); st.textContent = "nextjs-portal{display:none!important}"; document.addEventListener("DOMContentLoaded", () => document.head.appendChild(st)); });
  const page = await ctx.newPage();
  await page.clock.install({ time: new Date("2026-12-29T12:00:00-05:00") });
  page.on("console", (m) => { if (m.type() === "error") console.log("console:", m.text().slice(0, 200)); });
  const shots = [[1, "/dashboard?source=twa"], [2, "/transactions?source=twa"], [3, `/receipts/detail?id=${rid}&source=twa`], [4, "/cards?source=twa"], [5, "/goals?source=twa"], [6, "/subscriptions?source=twa"]];
  const scroll = JSON.parse(process.env.SCROLL || "{}");
  for (const [n, path] of shots) {
    if (only && !only.includes(n)) continue;
    await page.goto(WEB + path, { waitUntil: "networkidle", timeout: 180000 });
    await page.waitForTimeout(+(process.env.WAIT||6000));
    if (scroll[n] != null) {
      if (typeof scroll[n] === "number") await page.evaluate((y) => { window.scrollTo(0, y); }, scroll[n]);
      else await page.locator(scroll[n]).first().evaluate((el) => { el.scrollIntoView({ block: "start" }); });
      await page.waitForTimeout(800);
    }
    await page.screenshot({ path: `${OUT}/screenshot-${n}.png` });
    if (process.env.FULL) await page.screenshot({ path: `${OUT}/full-${n}.png`, fullPage: true });
    console.log("shot", n, path);
  }
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
