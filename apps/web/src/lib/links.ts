/** Share, candidate report and portal links, as the recruiter's screens show them. */

export type LinkDays = 7 | 30 | 90;

export const LINK_DAYS: readonly LinkDays[] = [7, 30, 90];

export type LinkState = "active" | "expired" | "revoked";

/** A link works until it is revoked or its time is over, whichever comes first. */
export function linkState(
  link: { revokedAt: string | null; expiresAt: string },
  now: number = Date.now(),
): LinkState {
  if (link.revokedAt) return "revoked";
  return new Date(link.expiresAt).getTime() <= now ? "expired" : "active";
}

/** "23 Jan 2027": with the year, since a link can outlive this one. */
export function linkDate(iso: string): string {
  return new Date(iso).toLocaleDateString("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
}
