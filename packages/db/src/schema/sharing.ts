import { sql } from "drizzle-orm";
import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { user } from "../../auth-schema.js";
import { jobs } from "./jobs.js";

/**
 * Public, read-only share links for a job's scored report.
 *
 * A link grants exactly the snapshot a recruiter chooses to publish:
 * per-candidate overall + criterion scores + evidence text excerpts.
 * No resumes, no contact info, no demographics — the token is the only
 * credential, revocation is instant (row delete / revokedAt set), and every
 * link expires.
 */
export const shareLinks = pgTable(
  "share_links",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    /** SHA-256 of the opaque 256-bit token, the sole credential for the public report. */
    tokenHash: text("token_hash").notNull(),
    /** Optional friendly label shown on the public page. */
    title: text("title"),
    /** When the link stops working by itself. */
    expiresAt: timestamp("expires_at", { withTimezone: true })
      .notNull()
      .default(sql`now() + interval '30 days'`),
    /** null = active; a timestamp marks when/why it was revoked. */
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    /** Retry-audit / analytics: how many times the public report was read. */
    readCount: integer("read_count").notNull().default(0),
  },
  (t) => [
    uniqueIndex("share_links_token_hash_idx").on(t.tokenHash),
    index("share_links_job_idx").on(t.jobId),
  ],
);
