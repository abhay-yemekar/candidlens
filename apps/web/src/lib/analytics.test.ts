/**
 * Session replay must stay off in code, whatever the PostHog project
 * setting says: the app's screens show candidates' resumes.
 */

import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

const { init } = vi.hoisted(() => ({ init: vi.fn() }));
vi.mock("posthog-js", () => ({ default: { __loaded: false, init, capture: vi.fn() } }));

describe("initPostHog", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    init.mockClear();
  });

  it("never records sessions and never autocaptures", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "phc_test");
    const { initPostHog } = await import("./analytics");
    initPostHog();
    expect(init).toHaveBeenCalledWith(
      "phc_test",
      expect.objectContaining({ disable_session_recording: true, autocapture: false }),
    );
  });

  it("never sends the address of a link that opens without an account", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "phc_test");
    const { initPostHog } = await import("./analytics");
    initPostHog();
    const options = init.mock.calls[0]?.[1];
    const token = randomBytes(32).toString("base64url");
    const sent = options.before_send({
      uuid: "1",
      event: "$pageview",
      properties: {
        $current_url: `https://candidlens.test/portal/${token}`,
        $pathname: `/portal/${token}`,
      },
      $set_once: { $initial_current_url: `https://candidlens.test/share/${token}?from=mail` },
    });
    expect(JSON.stringify(sent)).not.toContain(token);
    expect(sent.properties.$pathname).toBe("/portal/[link]");
    expect(sent.$set_once.$initial_current_url).toBe(
      "https://candidlens.test/share/[link]?from=mail",
    );
    // The flags request does not pass through before_send.
    expect(options.advanced_disable_flags).toBe(true);
  });

  it("does nothing without a key", async () => {
    vi.stubEnv("NEXT_PUBLIC_POSTHOG_KEY", "");
    const { initPostHog } = await import("./analytics");
    initPostHog();
    expect(init).not.toHaveBeenCalled();
  });
});
