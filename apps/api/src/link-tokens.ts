/**
 * Share, candidate report and portal links: anyone who holds the address
 * can open them, so the token is stored hashed, like an API token, and
 * every link ends on its own.
 */

import { randomBytes } from "node:crypto";
import { z } from "zod";
import { hashToken } from "./routes/tokens.js";

/** How long a link works when its creator doesn't say. The schema's defaults match. */
export const LINK_DAYS = { share: 30, report: 90, portal: 30 } as const;

/** The lifetimes a recruiter can pick for a share or report link. */
export const LinkDaysSchema = z.union([z.literal(7), z.literal(30), z.literal(90)]);

const DAY_MS = 24 * 60 * 60 * 1000;

/** A new token, to be shown once, and the columns that are stored for it. */
export function mintLink(days: number): {
  token: string;
  stored: { tokenHash: string; expiresAt: Date };
} {
  const token = randomBytes(32).toString("base64url");
  return {
    token,
    stored: { tokenHash: hashToken(token), expiresAt: new Date(Date.now() + days * DAY_MS) },
  };
}

/** Why a link no longer opens (the 410's `error`), or null while it does. */
export function linkClosed(link: {
  revokedAt: Date | null;
  expiresAt: Date;
}): "revoked" | "expired" | null {
  if (link.revokedAt) return "revoked";
  return link.expiresAt.getTime() <= Date.now() ? "expired" : null;
}
