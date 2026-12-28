/**
 * Rate limits that hold across server instances: each request is counted
 * in Postgres, in one statement, so parallel requests can't all slip in
 * under the limit. When the database does not count (it is down, or the
 * migration is still to run), this process counts for itself, so a limit
 * never disappears and never locks people out.
 *
 * Kept apart from the package's index, which starts Better Auth on import:
 * the public pages count requests without loading it.
 */

import { createHmac } from "node:crypto";
import { inArray, lt, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { resolveAuthSecret } from "./auth-secret.js";
import { rateLimits } from "./schema/rate-limits.js";

export interface RateDecision {
  allowed: boolean;
  /** Seconds until the count starts again. */
  retryAfter: number;
}

/** Counts one request against `key`; allows `limit` of them per window. */
export type CountRequest = (key: string, limit: number, windowMs: number) => Promise<RateDecision>;

/** Ended rows removed at a time, whenever a new window starts. */
const SWEEP = 200;

const windows = new Map<string, { count: number; resetsAt: number }>();

/** Counts for this process only. */
export const countInMemory: CountRequest = async (key, limit, windowMs) => {
  const now = Date.now();
  let current = windows.get(key);
  if (!current || current.resetsAt <= now) {
    if (windows.size > 10_000) {
      for (const [k, w] of windows) if (w.resetsAt <= now) windows.delete(k);
    }
    current = { count: 0, resetsAt: now + windowMs };
    windows.set(key, current);
  }
  current.count += 1;
  return {
    allowed: current.count <= limit,
    retryAfter: Math.max(1, Math.ceil((current.resetsAt - now) / 1000)),
  };
};

export function createRateLimiter<TSchema extends Record<string, unknown>>(
  db: NodePgDatabase<TSchema>,
): CountRequest {
  const countInDatabase = databaseCounter(db);
  return async (key, limit, windowMs) => {
    try {
      return await countInDatabase(key, limit, windowMs);
    } catch (err) {
      // The cause names the problem; the error itself quotes the query.
      const cause = err instanceof Error ? (err.cause ?? err) : err;
      console.error(
        "rate-limit: the database did not count, so this instance does:",
        cause instanceof Error ? cause.message : String(cause),
      );
      return countInMemory(key, limit, windowMs);
    }
  };
}

function databaseCounter<TSchema extends Record<string, unknown>>(
  db: NodePgDatabase<TSchema>,
): CountRequest {
  return async (key, limit, windowMs) => {
    const over = sql`${rateLimits.resetsAt} <= now()`;
    const [row] = await db
      .insert(rateLimits)
      .values({ key, count: 1, resetsAt: sql`now() + ${windowMs} * interval '1 millisecond'` })
      .onConflictDoUpdate({
        target: rateLimits.key,
        set: {
          count: sql`case when ${over} then 1 else ${rateLimits.count} + 1 end`,
          resetsAt: sql`case when ${over} then excluded.resets_at else ${rateLimits.resetsAt} end`,
        },
      })
      .returning({
        count: rateLimits.count,
        retryAfter: sql<number>`ceil(extract(epoch from ${rateLimits.resetsAt} - now()))::int`,
      });
    if (!row) throw new Error("the rate limit was not counted");

    if (row.count === 1) {
      // Rows another request holds are skipped: two sweeps never wait for
      // each other, or for a count.
      const ended = db
        .select({ key: rateLimits.key })
        .from(rateLimits)
        .where(lt(rateLimits.resetsAt, sql`now()`))
        .limit(SWEEP)
        .for("update", { skipLocked: true });
      await db.delete(rateLimits).where(inArray(rateLimits.key, ended));
    }
    return { allowed: row.count <= limit, retryAfter: Math.max(1, row.retryAfter) };
  };
}

/** The same count with a small pool of its own, for code that has no database handle. */
export function connectRateLimiter(databaseUrl: string): CountRequest {
  return createRateLimiter(
    drizzle(new Pool({ connectionString: databaseUrl, max: 2, connectionTimeoutMillis: 5_000 })),
  );
}

/**
 * `text` (an IP address, say) as a key that can't be turned back: there are
 * few enough addresses to guess them all from a plain hash.
 */
export function privateRateKey(text: string): string {
  return createHmac("sha256", resolveAuthSecret(process.env)).update(text).digest("base64url");
}
