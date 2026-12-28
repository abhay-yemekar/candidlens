/**
 * The API runs inside the web app (hosted) or at its own address (Docker
 * Compose). Links and session checks must follow NEXT_PUBLIC_API_URL: the
 * web container's own copy of the API has no database.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

function setup(apiUrl: string, authUrl?: string) {
  vi.stubEnv("NEXT_PUBLIC_API_URL", apiUrl);
  vi.stubEnv("NEXT_PUBLIC_AUTH_BASE_URL", authUrl);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe.each([
  ["at its own address", "http://localhost:4000", "http://localhost:4000"],
  ["inside the web app", "", ""],
])("with the API %s", (_where, apiUrl, origin) => {
  it("builds the download links", async () => {
    setup(apiUrl);
    const { auditExportUrl, interviewKitHtmlUrl, resumeFileUrl } = await import("./api");
    expect(auditExportUrl("j1")).toBe(`${origin}/api/jobs/j1/audit-export.csv`);
    expect(resumeFileUrl("j1", "c1")).toBe(`${origin}/api/jobs/j1/candidates/c1/resume`);
    expect(interviewKitHtmlUrl("j1", "r1", "c1")).toBe(
      `${origin}/api/jobs/j1/runs/r1/interview-kit.html?candidate=c1`,
    );
  });

  it("reads the fresh track from the API", async () => {
    setup(apiUrl);
    const fetchMock = vi.fn(async () => Response.json({ user: { track: "candidate" } }));
    vi.stubGlobal("fetch", fetchMock);
    const { fetchFreshTrack } = await import("./auth-client");
    expect(await fetchFreshTrack()).toBe("candidate");
    expect(fetchMock).toHaveBeenCalledWith(`${origin}/api/auth/get-session`, {
      credentials: "include",
    });
  });
});

describe("fetchFreshTrack", () => {
  it("uses the sign-in address when it differs from the API's", async () => {
    setup("http://localhost:4000", "http://localhost:4001");
    const fetchMock = vi.fn(async () => Response.json(null));
    vi.stubGlobal("fetch", fetchMock);
    const { fetchFreshTrack } = await import("./auth-client");
    expect(await fetchFreshTrack()).toBeNull();
    expect(fetchMock).toHaveBeenCalledWith(
      "http://localhost:4001/api/auth/get-session",
      expect.anything(),
    );
  });

  it("is null when the session can't be read", async () => {
    setup("");
    const { fetchFreshTrack } = await import("./auth-client");
    vi.stubGlobal("fetch", async () => new Response(null, { status: 500 }));
    expect(await fetchFreshTrack()).toBeNull();
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("network");
    });
    expect(await fetchFreshTrack()).toBeNull();
  });
});
