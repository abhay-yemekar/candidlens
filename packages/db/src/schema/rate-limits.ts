import { index, integer, pgTable, text, timestamp } from "drizzle-orm/pg-core";

/**
 * Request counts for rate limits, shared by every server instance. A row
 * lives as long as its window; see rate-limit.ts. A key never holds an IP
 * address, only a keyed hash of one.
 */
export const rateLimits = pgTable(
  "rate_limits",
  {
    key: text("key").primaryKey(),
    count: integer("count").notNull(),
    /** When the window ends and the count starts again. */
    resetsAt: timestamp("resets_at", { withTimezone: true }).notNull(),
  },
  (t) => [index("rate_limits_resets_idx").on(t.resetsAt)],
);
