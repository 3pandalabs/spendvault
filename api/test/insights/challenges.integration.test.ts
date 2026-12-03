// Friend challenges (0015) on PGlite: create + invite (mocked mailer, no amounts
// in the email), explicit join by the invited email only, members-only reads
// (non-members → 404), percent-only progress from each member's own data,
// leave → member row deleted, owner-only delete, and the invite rate limit.
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { Mail } from "../../src/lib/mailer.js";

vi.hoisted(() => {
  process.env.DATABASE_URL = "postgres://pglite/test";
  process.env.JWT_SECRET = "test-secret-test-secret-test-secret";
  process.env.DATA_KEY = "0".repeat(64);
  process.env.WEB_ORIGIN = "https://spendvault.test";
  process.env.BILLING = "off";
  process.env.MAILER_URL = "";
  process.env.ANTHROPIC_API_KEY = "";
});

const sent: Mail[] = [];
vi.mock("../../src/lib/mailer.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../../src/lib/mailer.js")>();
  return {
    ...orig,
    sendMail: vi.fn(async (messages: Mail[]) => {
      sent.push(...messages);
      return { delivered: messages.length, failed: 0, skipped: 0 };
    }),
  };
});

vi.mock("../../src/db/index.js", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { drizzle } = await import("drizzle-orm/pglite");
  const schema = await import("../../src/db/schema.js");
  const client = new PGlite();
  const db = drizzle(client, { schema });
  return { db, pool: { end: async () => client.close() }, schema };
});

import Fastify, { type FastifyError } from "fastify";
import { serializerCompiler, validatorCompiler, type ZodTypeProvider } from "fastify-type-provider-zod";
import { migrate } from "drizzle-orm/pglite/migrator";
import { eq } from "drizzle-orm";
import { db } from "../../src/db/index.js";
import { accounts, challengeMembers, challenges, goalContributions, savingRules, savingsGoals, transactions, users } from "../../src/db/schema.js";
import { authPlugin } from "../../src/auth/plugin.js";
import { signAccessToken } from "../../src/auth/jwt.js";
import { DomainError } from "../../src/lib/errors.js";
import { resetInviteBudget } from "../../src/lib/challenges/db.js";
import { addDays } from "../../src/lib/insights/util.js";
import { todayFor } from "../../src/lib/userTime.js";
import { challengeRoutes } from "../../src/routes/challenges.js";

async function buildApp() {
  const app = Fastify({ logger: false }).withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  await app.register(authPlugin);
  app.setErrorHandler((err: FastifyError, _req, reply) => {
    if (err instanceof DomainError) return reply.code(err.status).send({ error: err.message, code: err.code });
    if (err.validation) return reply.code(400).send({ error: err.message || "invalid_request", code: "VALIDATION" });
    return reply.code(err.statusCode ?? 500).send({ error: String(err.message) });
  });
  await app.register(challengeRoutes);
  await app.ready();
  return app;
}

let n = 0;
async function makeUser(email: string, name: string) {
  n += 1;
  const [u] = await db.insert(users).values({ email, passwordHash: "x", displayName: name, inboundToken: `ch${n}${Date.now()}`, baseCurrency: "USD", timezone: "America/New_York" }).returning();
  return { id: u.id, auth: { authorization: `Bearer ${signAccessToken({ sub: u.id })}` } };
}

const today = todayFor({ timezone: "America/New_York" });
const tokenOf = (m: Mail) => decodeURIComponent(m.text.match(/challenges\/join\?t=([^\s]+)/)![1]);

let app: Awaited<ReturnType<typeof buildApp>>;
let ana: Awaited<ReturnType<typeof makeUser>>;
let ben: Awaited<ReturnType<typeof makeUser>>;
let cy: Awaited<ReturnType<typeof makeUser>>;
let anaGoal: string;
let cyGoal: string;
let noSpend: string;

beforeAll(async () => {
  await migrate(db as never, { migrationsFolder: "./drizzle" });
  app = await buildApp();
  ana = await makeUser("ana-ch@example.com", "Ana");
  ben = await makeUser("Ben-CH@example.com", "Ben");
  cy = await makeUser("cy-ch@example.com", "Cy");
  [{ id: anaGoal }] = await db.insert(savingsGoals).values({ userId: ana.id, name: "Secret goal name", targetAmount: "1000", currency: "USD" }).returning();
  await db.insert(goalContributions).values({ goalId: anaGoal, userId: ana.id, amount: "250", contributedOn: addDays(today, -5) });
  [{ id: cyGoal }] = await db.insert(savingsGoals).values({ userId: cy.id, name: "Cy goal", targetAmount: "100", currency: "USD" }).returning();
  // Ana: one coffee 3 days ago, groceries yesterday → spend-free except that one day.
  const [acct] = await db.insert(accounts).values({ userId: ana.id, institution: "chase", kind: "credit_card", last4: "3333", currency: "USD" }).returning();
  const rows = [
    { d: addDays(today, -3), merchant: "Blue Bottle", category: "dining", amount: "6.57" },
    { d: addDays(today, -1), merchant: "Kroger", category: "groceries", amount: "81.23" },
  ];
  for (const [i, r] of rows.entries()) {
    await db.insert(transactions).values({ userId: ana.id, accountId: acct.id, postedOn: r.d, descriptionRaw: r.merchant.toUpperCase(), merchant: r.merchant, amount: r.amount, currency: "USD", direction: "debit", category: r.category, fingerprint: `ch-${i}`, sourceKind: "manual" });
  }
  await db.insert(savingRules).values({ userId: ana.id, goalId: anaGoal, kind: "per_purchase", match: "Blue Bottle", amount: "2", startsOn: addDays(today, -10) });
});

const create = (who: { auth: Record<string, string> }, body: Record<string, unknown>) => app.inject({ method: "POST", url: "/challenges", headers: who.auth, payload: body });

describe("friend challenges", () => {
  it("validates create", async () => {
    const base = { name: "December no-spend", kind: "no_spend_days", target: 5, endsOn: addDays(today, 20), emails: [] };
    expect((await create(ana, { ...base, emails: ["ana-ch@example.com"] })).json().error).toBe("cannot_invite_self");
    expect((await create(ana, { ...base, endsOn: addDays(today, 91) })).json().error).toBe("invalid_dates");
    expect((await create(ana, { ...base, startsOn: addDays(today, -1) })).json().error).toBe("invalid_dates");
    expect((await create(ana, { ...base, target: 22 })).json().error).toBe("invalid_target");
    expect((await create(ana, { ...base, name: "x".repeat(61) })).statusCode).toBe(400);
    expect((await create(ana, { ...base, emails: Array.from({ length: 11 }, (_, i) => `p${i}@example.com`) })).statusCode).toBe(400);
    expect((await create(ana, { ...base, kind: "goal_percent", target: 50 })).json().error).toBe("goal_required");
    expect((await create(ana, { ...base, kind: "goal_percent", target: 50, goalId: cyGoal })).statusCode).toBe(404);
    expect(sent).toHaveLength(0);
  });

  it("creates and emails invites with a join link and no amounts", async () => {
    const res = await create(ana, { name: "December no-spend", kind: "no_spend_days", target: 5, endsOn: addDays(today, 20), emails: ["ben-ch@example.com", "dee-ch@example.com"] });
    expect(res.statusCode).toBe(201);
    const c = res.json();
    noSpend = c.id;
    expect(c).toMatchObject({ isOwner: true, status: "active", invitedCount: 2, startsOn: today });
    expect(c.members).toHaveLength(1);
    expect(c.invites.map((i: { email: string }) => i.email).sort()).toEqual(["ben-ch@example.com", "dee-ch@example.com"]);
    expect(sent.map((m) => m.to).sort()).toEqual(["ben-ch@example.com", "dee-ch@example.com"]);
    // The create response carries each pending invite's copyable link (the emailed one).
    for (const i of c.invites as Array<{ email: string; joinUrl: string }>) {
      const mail = sent.find((m) => m.to === i.email)!;
      expect(i.joinUrl).toBe(`https://pennyvault.3pandalabs.com/challenges/join?t=${encodeURIComponent(tokenOf(mail))}`);
    }
    for (const m of sent) {
      expect(m.text).toContain("https://pennyvault.3pandalabs.com/challenges/join?t=");
      expect(m.text).toContain("Ana");
      expect(m.text + m.html).not.toMatch(/[$₹]/);
      expect((m.text + m.html).toLowerCase()).not.toContain("invest");
    }
  });

  it("join: explicit, invited email only, once", async () => {
    const benMail = sent.find((m) => m.to === "ben-ch@example.com")!;
    expect((await app.inject({ method: "POST", url: "/challenges/join", headers: cy.auth, payload: { token: tokenOf(benMail) } })).json().error).toBe("wrong_account");
    expect((await app.inject({ method: "POST", url: "/challenges/join", headers: ben.auth, payload: { token: "not-a-real-token-at-all" } })).json().error).toBe("invalid_or_expired_token");
    const res = await app.inject({ method: "POST", url: "/challenges/join", headers: ben.auth, payload: { token: tokenOf(benMail) } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: noSpend, isOwner: false, invites: null, invitedCount: 1 });
    expect(res.json().members.map((m: { displayName: string }) => m.displayName).sort()).toEqual(["Ana", "Ben"]);
    expect((await app.inject({ method: "POST", url: "/challenges/join", headers: ben.auth, payload: { token: tokenOf(benMail) } })).statusCode).toBe(400); // used
  });

  it("invite links: owner only, null after create, rotate gives a new working link", async () => {
    const owner = (await app.inject({ method: "GET", url: `/challenges/${noSpend}`, headers: ana.auth })).json();
    expect(owner.invites).toHaveLength(1);
    const dee = owner.invites[0] as { memberId: string; email: string; joinUrl: string | null };
    expect(dee).toMatchObject({ email: "dee-ch@example.com", joinUrl: null }); // tokens are stored hashed
    const memberRes = await app.inject({ method: "GET", url: `/challenges/${noSpend}`, headers: ben.auth });
    expect(memberRes.json().invites).toBeNull();
    expect(memberRes.body).not.toContain("join?t=");

    const link = (who: { auth: Record<string, string> }, memberId: string) =>
      app.inject({ method: "POST", url: `/challenges/${noSpend}/invites/${memberId}/link`, headers: who.auth });
    expect((await link(ben, dee.memberId)).statusCode).toBe(404); // member, not owner
    expect((await link(cy, dee.memberId)).statusCode).toBe(404);
    const benRow = owner.members.find((m: { displayName: string }) => m.displayName === "Ben").memberId;
    expect((await link(ana, benRow)).statusCode).toBe(404); // already joined, not a pending invite
    const res = await link(ana, dee.memberId);
    expect(res.statusCode).toBe(200);
    const { joinUrl, memberId } = res.json();
    expect(memberId).toBe(dee.memberId);
    expect(joinUrl.startsWith("https://pennyvault.3pandalabs.com/challenges/join?t=")).toBe(true);
    const fresh = decodeURIComponent(joinUrl.split("?t=")[1]);
    const emailed = tokenOf(sent.find((m) => m.to === "dee-ch@example.com")!);
    expect(fresh).not.toBe(emailed);

    const deeUser = await makeUser("dee-ch@example.com", "Dee");
    const preview = (who: { auth: Record<string, string> }, t: string) =>
      app.inject({ method: "GET", url: `/challenges/preview?t=${encodeURIComponent(t)}`, headers: who.auth });
    expect((await preview(deeUser, emailed)).statusCode).toBe(404); // rotated away
    const ok = await preview(deeUser, fresh);
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ name: "December no-spend", kind: "no_spend_days", target: 5, startsOn: today, endsOn: addDays(today, 20), ownerDisplayName: "Ana", memberCount: 2 });
    expect(ok.body).not.toContain("Ben");
    expect(ok.body).not.toMatch(/percent|[$₹]/);
    expect((await preview(cy, fresh)).statusCode).toBe(404); // wrong email: same answer as a bad token
    expect((await preview(deeUser, "not-a-real-token-at-all")).statusCode).toBe(404);
    expect((await preview(deeUser, "x")).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: `/challenges/preview?t=${encodeURIComponent(fresh)}` })).statusCode).toBe(401);
  });

  it("non-members get 404 everywhere", async () => {
    expect((await app.inject({ method: "GET", url: `/challenges/${noSpend}`, headers: cy.auth })).statusCode).toBe(404);
    expect((await app.inject({ method: "POST", url: `/challenges/${noSpend}/leave`, headers: cy.auth })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/challenges/${noSpend}`, headers: cy.auth })).statusCode).toBe(404);
    expect((await app.inject({ method: "DELETE", url: `/challenges/${noSpend}`, headers: ben.auth })).statusCode).toBe(404); // member, not owner
    expect((await app.inject({ method: "GET", url: "/challenges", headers: cy.auth })).json()).toEqual({ items: [] });
  });

  it("progress is a percent + done from each member's own data, never amounts", async () => {
    await db.update(challenges).set({ startsOn: addDays(today, -10) }).where(eq(challenges.id, noSpend));
    const res = await app.inject({ method: "GET", url: `/challenges/${noSpend}`, headers: ben.auth });
    expect(res.statusCode).toBe(200);
    const members = res.json().members as Array<Record<string, unknown>>;
    for (const m of members) expect(Object.keys(m).sort()).toEqual(["displayName", "done", "isMe", "isOwner", "memberId", "percent"]);
    const a = members.find((m) => m.displayName === "Ana")!;
    const b = members.find((m) => m.displayName === "Ben")!;
    // Ana: 10 days (today-10 .. yesterday), one with a coffee → 9 ≥ 5.
    expect(a).toMatchObject({ percent: 100, done: true, isMe: false, isOwner: true });
    expect(b).toMatchObject({ percent: 0, done: false, isMe: true });
    for (const bad of ["6.57", "81.23", "Blue Bottle", "Kroger", "dining", "groceries", "Secret goal name", "250", "1000"]) expect(res.body).not.toContain(bad);
  });

  it("rule_hits and goal_percent", async () => {
    const hits = await create(ana, { name: "Coffee rule", kind: "rule_hits", target: 4, endsOn: addDays(today, 10), emails: [] });
    await db.update(challenges).set({ startsOn: addDays(today, -10) }).where(eq(challenges.id, hits.json().id));
    const h = (await app.inject({ method: "GET", url: `/challenges/${hits.json().id}`, headers: ana.auth })).json();
    expect(h.members[0]).toMatchObject({ percent: 25, done: false, isMe: true }); // 1 of 4 hits

    const goal = await create(ana, { name: "Halfway", kind: "goal_percent", target: 50, endsOn: addDays(today, 30), emails: [], goalId: anaGoal });
    expect(goal.statusCode).toBe(201);
    expect(goal.json().members[0]).toMatchObject({ percent: 50, done: false }); // 25% of the goal / 50% target
    expect(goal.body).not.toContain("Secret goal name");
  });

  it("leave deletes the member's row; the owner must delete instead", async () => {
    expect((await app.inject({ method: "POST", url: `/challenges/${noSpend}/leave`, headers: ana.auth })).json().error).toBe("owner_must_delete");
    expect((await app.inject({ method: "POST", url: `/challenges/${noSpend}/leave`, headers: ben.auth })).statusCode).toBe(204);
    expect(await db.select().from(challengeMembers).where(eq(challengeMembers.userId, ben.id))).toHaveLength(0);
    expect((await app.inject({ method: "GET", url: `/challenges/${noSpend}`, headers: ben.auth })).statusCode).toBe(404);
    const view = (await app.inject({ method: "GET", url: `/challenges/${noSpend}`, headers: ana.auth })).json();
    expect(view.members.map((m: { displayName: string }) => m.displayName)).toEqual(["Ana"]);
  });

  it("the owner deletes the challenge and every member row", async () => {
    expect((await app.inject({ method: "DELETE", url: `/challenges/${noSpend}`, headers: ana.auth })).statusCode).toBe(204);
    expect(await db.select().from(challengeMembers).where(eq(challengeMembers.challengeId, noSpend))).toHaveLength(0);
    expect((await app.inject({ method: "GET", url: `/challenges/${noSpend}`, headers: ana.auth })).statusCode).toBe(404);
    expect((await app.inject({ method: "GET", url: "/challenges", headers: ana.auth })).json().items).toHaveLength(2);
  });

  it("invite emails are rate-limited (20 / user / 24 h)", async () => {
    resetInviteBudget();
    const eve = await makeUser("eve-ch@example.com", "Eve");
    const emails = (k: number) => Array.from({ length: 10 }, (_, i) => `f${k}-${i}@example.com`);
    const base = { name: "Lots", kind: "no_spend_days", target: 3, endsOn: addDays(today, 7) };
    expect((await create(eve, { ...base, emails: emails(1) })).statusCode).toBe(201);
    expect((await create(eve, { ...base, emails: emails(2) })).statusCode).toBe(201);
    const third = await create(eve, { ...base, emails: ["one-more@example.com"] });
    expect(third.statusCode).toBe(429);
    expect(third.json().error).toBe("invite_limit_reached");
    expect((await create(eve, { ...base, emails: [] })).statusCode).toBe(201); // no invites → fine
  });
});
