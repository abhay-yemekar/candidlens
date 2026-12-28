/**
 * Rate limits that hold across server instances: the count itself, the
 * public tools' limits, and Better Auth's sign-in limit, which must use the
 * same table. Skips unless DATABASE_URL is set.
 */

import { randomUUID } from "node:crypto";
import { auth, createDb, rateLimits } from "@candidlens/db";
import { connectRateLimiter, createRateLimiter, privateRateKey } from "@candidlens/db/rate-limit";
import { eq, inArray, like, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { countPublicRun, limitPublicRun, PUBLIC_LIMITS } from "../src/public-limits.js";

const DATABASE_URL = process.env["DATABASE_URL"] ?? "";
const available = DATABASE_URL.length > 0;
const allowSkip = !process.env["CI"]; // On CI these suites must never silently skip — fail loudly instead

const HOUR_MS = 3_600_000;
const RUN = `test-${randomUUID()}`;

let db: ReturnType<typeof createDb>;

beforeAll(() => {
  if (available) db = createDb(DATABASE_URL);
});

afterAll(async () => {
  if (available) await db.delete(rateLimits).where(like(rateLimits.key, `${RUN}%`));
});

describe.skipIf(!available && allowSkip)("counting requests", () => {
  it("allows exactly the limit when requests arrive together on two servers", async () => {
    const servers = [connectRateLimiter(DATABASE_URL), connectRateLimiter(DATABASE_URL)];
    const answers = await Promise.all(
      Array.from({ length: 20 }, (_, i) => servers[i % 2]?.(`${RUN}:together`, 5, HOUR_MS)),
    );
    expect(answers.filter((a) => a?.allowed)).toHaveLength(5);
    const refused = answers.find((a) => a?.allowed === false);
    expect(refused?.retryAfter).toBeGreaterThan(3500);
    expect(refused?.retryAfter).toBeLessThanOrEqual(3600);
  });

  it("starts again when the window ends, and clears ended rows", async () => {
    const count = createRateLimiter(db);
    const key = `${RUN}:window`;
    await count(`${RUN}:ended`, 1, HOUR_MS);
    expect((await count(key, 1, HOUR_MS)).allowed).toBe(true);
    expect((await count(key, 1, HOUR_MS)).allowed).toBe(false);

    await db
      .update(rateLimits)
      .set({ resetsAt: sql`now() - interval '1 second'` })
      .where(inArray(rateLimits.key, [key, `${RUN}:ended`]));
    expect((await count(key, 1, HOUR_MS)).allowed).toBe(true);
    // Another test may be holding the row for a moment; the next one takes it.
    await vi.waitFor(async () => {
      await count(`${RUN}:next-${randomUUID()}`, 1, HOUR_MS);
      const left = await db
        .select()
        .from(rateLimits)
        .where(eq(rateLimits.key, `${RUN}:ended`));
      expect(left).toHaveLength(0);
    });
  });

  it("still limits, on this server alone, when the database does not count", async () => {
    const complaint = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const count = createRateLimiter(drizzle("postgres://nobody:nothing@127.0.0.1:1/none"));
    const answers = [];
    for (let i = 0; i < 3; i++) answers.push((await count(`${RUN}:down`, 2, HOUR_MS)).allowed);
    expect(answers).toEqual([true, true, false]);
    expect(complaint).toHaveBeenCalledTimes(3);
    expect(JSON.stringify(complaint.mock.calls)).not.toContain(RUN);
    complaint.mockRestore();
  });
});

describe.skipIf(!available && allowSkip)("the public tools", () => {
  it("stops one visitor without using up everyone else's runs", async () => {
    const real = createRateLimiter(db);
    const seen: string[] = [];
    const count: typeof real = (key, limit, windowMs) => {
      seen.push(key);
      return real(`${RUN}:${key}`, limit, windowMs);
    };
    const { visitor } = PUBLIC_LIMITS["cover-letter"];
    for (let i = 0; i < visitor; i++) {
      expect(await countPublicRun(count, "cover-letter", "one")).toBeNull();
    }
    expect(await countPublicRun(count, "cover-letter", "one")).toMatchObject({ by: "visitor" });
    // The refused run was not added to the shared count.
    expect(seen.filter((key) => key === "cover-letter:everyone")).toHaveLength(visitor);
    expect(await countPublicRun(count, "cover-letter", "two")).toBeNull();
  });

  it("stops everyone when the tool's runs for the hour are gone", async () => {
    const real = createRateLimiter(db);
    const count: typeof real = (key, limit, windowMs) =>
      real(`${RUN}:busy:${key}`, limit, windowMs);
    const { everyone } = PUBLIC_LIMITS["interview-practice"];
    await db.insert(rateLimits).values({
      key: `${RUN}:busy:interview-practice:everyone`,
      count: everyone,
      resetsAt: new Date(Date.now() + HOUR_MS),
    });
    expect(await countPublicRun(count, "interview-practice", "new")).toMatchObject({
      by: "everyone",
    });
  });

  it("stores no address", async () => {
    const address = "203.0.113.77";
    const headers = new Headers({ "x-forwarded-for": `${address}, 10.0.0.1` });
    const key = `demo:${privateRateKey(address)}`;
    await db.delete(rateLimits).where(eq(rateLimits.key, key));
    expect(await limitPublicRun("demo", { headers })).toBeNull();
    const stored = await db.select().from(rateLimits).where(eq(rateLimits.key, key));
    expect(stored).toMatchObject([{ count: 1 }]);
    const all = await db.select({ key: rateLimits.key }).from(rateLimits);
    expect(JSON.stringify(all)).not.toContain(address);
    await db.delete(rateLimits).where(eq(rateLimits.key, key));
  });
});

describe("a web container without a database", () => {
  it("counts for itself and needs no secret", async () => {
    vi.stubEnv("DATABASE_URL", "");
    vi.stubEnv("BETTER_AUTH_SECRET", "");
    vi.stubEnv("NODE_ENV", "production");
    try {
      const headers = new Headers({ "x-forwarded-for": RUN });
      const answers = [];
      for (let i = 0; i <= PUBLIC_LIMITS["cover-letter"].visitor; i++) {
        answers.push(await limitPublicRun("cover-letter", { headers }));
      }
      expect(answers.slice(0, -1).every((a) => a === null)).toBe(true);
      expect(answers.at(-1)).toMatchObject({ by: "visitor" });
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe.skipIf(!available && allowSkip)("sign-in", () => {
  it("counts attempts in the database, for any server", async () => {
    const context = await auth.$context;
    // Better Auth limits in production only; the setup here is the app's own.
    const was = context.rateLimit.enabled;
    context.rateLimit.enabled = true;
    const address = `198.51.100.${1 + Math.floor(Math.random() * 250)}`;
    const attempt = () =>
      auth.handler(
        new Request(new URL("/api/auth/sign-in/email", context.baseURL), {
          method: "POST",
          headers: { "content-type": "application/json", "x-forwarded-for": address },
          body: JSON.stringify({ email: "nobody@candidlens.test", password: "wrong-password" }),
        }),
      );
    try {
      const statuses = [];
      for (let i = 0; i < 4; i++) statuses.push((await attempt()).status);
      expect(statuses.slice(0, 3)).not.toContain(429);
      expect(statuses[3]).toBe(429);

      // Another server would find the same count.
      const rows = await db.select().from(rateLimits).where(like(rateLimits.key, "auth:%"));
      expect(rows.some((row) => row.count === 4)).toBe(true);
      expect(JSON.stringify(rows)).not.toContain(address);
    } finally {
      context.rateLimit.enabled = was;
    }
  });
});
