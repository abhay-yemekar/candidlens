import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { maskSecretLinks, maskSecretLinksIn } from "./secret-links.js";

const token = randomBytes(32).toString("base64url");
const id = "3f2b8c1e-7a44-4d0b-9c55-0d6f1a2b3c4d";

describe("maskSecretLinks", () => {
  it.each(["share", "report", "portal"])("hides the token of a %s link", (kind) => {
    expect(maskSecretLinks(`/${kind}/${token}`)).toBe(`/${kind}/[link]`);
    expect(maskSecretLinks(`/api/${kind}/${token}`)).toBe(`/api/${kind}/[link]`);
    expect(maskSecretLinks(`GET https://candidlens.test/${kind}/${token}?a=1#top`)).toBe(
      `GET https://candidlens.test/${kind}/[link]?a=1#top`,
    );
  });

  it("hides the token of the emailed sign-in links", () => {
    expect(
      maskSecretLinks("/api/auth/reset-password/Zk3vQ9sLx0aTn7bWc2dEf5gH?callbackURL=%2F"),
    ).toBe("/api/auth/reset-password/[link]?callbackURL=%2F");
    expect(maskSecretLinks(`/reset-password?token=${token}`)).toBe("/reset-password?token=[link]");
    expect(maskSecretLinks("/api/auth/verify-email?a=1&token=eyJh.eyJl.c2ln&b=2")).toBe(
      "/api/auth/verify-email?a=1&token=[link]&b=2",
    );
  });

  it("hides a token inside an encoded URL", () => {
    expect(maskSecretLinks(`/signin?next=%2Fshare%2F${token}`)).toBe(
      "/signin?next=%2Fshare%2F[link]",
    );
  });

  it("hides every token in one text", () => {
    expect(maskSecretLinks(`/share/${token} then /report/${token}`)).toBe(
      "/share/[link] then /report/[link]",
    );
  });

  it("keeps database ids, route patterns and ordinary pages", () => {
    for (const path of [
      `/api/jobs/${id}/share/${id}`,
      `/api/jobs/${id}/candidates/${id}/report/${id}`,
      "/api/report/:token",
      "/share",
      "/docs/ats-integration",
      "/reset-password",
    ]) {
      expect(maskSecretLinks(path)).toBe(path);
    }
  });

  it("does not take a token that starts like an id for one", () => {
    expect(maskSecretLinks(`/share/${id}-abcdef`)).toBe("/share/[link]");
  });
});

describe("maskSecretLinksIn", () => {
  it("reaches nested strings and leaves the input alone", () => {
    const event = {
      name: "$pageview",
      count: 2,
      properties: { $pathname: `/share/${token}`, seen: [`/report/${token}`, null] },
    };
    const masked = maskSecretLinksIn(event);
    expect(JSON.stringify(masked)).not.toContain(token);
    expect(masked).toEqual({
      name: "$pageview",
      count: 2,
      properties: { $pathname: "/share/[link]", seen: ["/report/[link]", null] },
    });
    expect(event.properties.$pathname).toContain(token);
  });

  it("copes with a loop and passes class instances through", () => {
    const at = new Date();
    const loop: Record<string, unknown> = { at, url: `/share/${token}` };
    loop["self"] = loop;
    const masked = maskSecretLinksIn(loop);
    expect(masked["url"]).toBe("/share/[link]");
    expect(masked["at"]).toBe(at);
    expect(masked["self"]).toBe(masked);
  });
});
