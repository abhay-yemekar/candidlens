/**
 * Limits for the public tools that call the model without an account. The
 * web app loads this as a small bundle of its own (see
 * scripts/build-embed.mjs), so its pages don't start the whole API.
 *
 * Counts live in Postgres and hold across server instances. Without a
 * database (the web container of Docker Compose has none, and no model
 * either), each instance counts for itself.
 */

import {
  type CountRequest,
  connectRateLimiter,
  countInMemory,
  privateRateKey,
} from "@candidlens/db/rate-limit";

const HOUR_MS = 60 * 60 * 1000;

/** Runs per hour: for one visitor, and for everyone together, which caps the model's cost. */
export const PUBLIC_LIMITS = {
  demo: { visitor: 20, everyone: 400 },
  "self-check": { visitor: 10, everyone: 120 },
  "cover-letter": { visitor: 5, everyone: 120 },
  "interview-practice": { visitor: 15, everyone: 120 },
} as const;

export type PublicTool = keyof typeof PUBLIC_LIMITS;

/** Which limit was reached, and the seconds until it starts again. */
export interface LimitReached {
  by: "visitor" | "everyone";
  retryAfter: number;
}

/**
 * Count one run. The visitor's own limit comes first, so somebody who is
 * over it can't use up everyone else's runs by trying again.
 */
export async function countPublicRun(
  count: CountRequest,
  tool: PublicTool,
  visitor: string,
): Promise<LimitReached | null> {
  const limits = PUBLIC_LIMITS[tool];
  const own = await count(`${tool}:${visitor}`, limits.visitor, HOUR_MS);
  if (!own.allowed) return { by: "visitor", retryAfter: own.retryAfter };
  const all = await count(`${tool}:everyone`, limits.everyone, HOUR_MS);
  return all.allowed ? null : { by: "everyone", retryAfter: all.retryAfter };
}

/** Development reloads this module; one connection pool is enough. */
const shared = globalThis as typeof globalThis & { __candidlensPublicLimiter?: CountRequest };

/** Count this request against its tool's limits: null while it may run. */
export async function limitPublicRun(
  tool: PublicTool,
  request: { headers: Headers },
): Promise<LimitReached | null> {
  const address = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const url = process.env["DATABASE_URL"]?.trim();
  if (!url) return countPublicRun(countInMemory, tool, address);
  shared.__candidlensPublicLimiter ??= connectRateLimiter(url);
  return countPublicRun(shared.__candidlensPublicLimiter, tool, privateRateKey(address));
}
