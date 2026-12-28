import { describe, expect, it } from "vitest";
import { linkDate, linkState } from "./links";

const now = Date.parse("2026-12-28T12:00:00Z");

describe("linkState", () => {
  it("is active until the moment it expires", () => {
    expect(linkState({ revokedAt: null, expiresAt: "2026-12-28T12:00:01Z" }, now)).toBe("active");
    expect(linkState({ revokedAt: null, expiresAt: "2026-12-28T12:00:00Z" }, now)).toBe("expired");
  });

  it("stays revoked after its time is over", () => {
    const link = { revokedAt: "2026-12-01T00:00:00Z", expiresAt: "2026-12-02T00:00:00Z" };
    expect(linkState(link, now)).toBe("revoked");
  });
});

describe("linkDate", () => {
  it("shows the year", () => {
    expect(linkDate("2027-01-23T12:00:00Z")).toBe("23 Jan 2027");
  });
});
