/**
 * What the API writes to its log and sends to Sentry never holds a working
 * link or the values of a failed query. The Sentry half reads the real
 * request bodies the SDK posts, so a hook that an SDK update stops calling
 * fails here.
 */

import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import { gunzipSync } from "node:zlib";
import * as Sentry from "@sentry/node";
import { DrizzleQueryError } from "drizzle-orm/errors";
import pino from "pino";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { captureException, logPrivacy, sentryOptions } from "../src/observability.js";

const token = randomBytes(32).toString("base64url");
// Built from parts: Sentry sends the source lines around each frame, and
// this file must not hold the text the tests look for.
const resume = ["As", "ha Rao\n    at Initech since 2019\nmail@example.com"].join("");

function failedQuery(): Error {
  const cause = new Error("Connection terminated unexpectedly");
  return new DrizzleQueryError(
    'select "id" from "share_links" where "token" = $1 or "text" = $2',
    [token, resume],
    cause,
  );
}

describe("the log", () => {
  function logged(write: (log: pino.Logger) => void): string {
    let text = "";
    const stream = new Writable({
      write(chunk, _encoding, done) {
        text += String(chunk);
        done();
      },
    });
    write(pino({ ...logPrivacy }, stream));
    return text;
  }

  it("shows which page was asked for, not the link", () => {
    const line = logged((log) =>
      log.info({ method: "GET", path: `/api/report/${token}`, status: 200 }, "http.request"),
    );
    expect(line).not.toContain(token);
    expect(JSON.parse(line)).toMatchObject({ path: "/api/report/[link]", status: 200 });
  });

  it("keeps the query and the cause of a database error, not its values", () => {
    const line = logged((log) => log.error({ err: failedQuery() }, "error.captured"));
    expect(line).not.toContain(token);
    expect(line).not.toContain(resume.slice(0, 8));
    expect(line).not.toContain("Initech");
    const { err } = JSON.parse(line) as { err: Record<string, string> };
    expect(err["message"]).toContain('from "share_links"');
    expect(err["message"]).toContain("params: [hidden]");
    expect(err["message"]).toContain("Connection terminated unexpectedly");
    expect(err["stack"]).toContain("log-privacy.test");
  });

  it("does the same when another error wraps it", () => {
    const line = logged((log) =>
      log.error({ err: new Error("could not load the report", { cause: failedQuery() }) }),
    );
    expect(line).not.toContain(token);
    expect(line).not.toContain(resume.slice(0, 8));
    expect(line).toContain("could not load the report");
  });
});

describe("what Sentry receives", () => {
  let server: Server;
  let received = "";

  beforeAll(async () => {
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        received += req.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body;
        res.end("{}");
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    Sentry.init({ ...sentryOptions(`http://key@127.0.0.1:${port}/1`), tracesSampleRate: 1 });
  });

  afterAll(async () => {
    await Sentry.close(2000);
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    received = "";
  });
  afterEach(() => vi.unstubAllEnvs());

  it("holds no working link", async () => {
    Sentry.startSpan(
      { name: `GET /api/share/${token}`, attributes: { "url.path": `/api/share/${token}` } },
      () => {
        Sentry.addBreadcrumb({ message: `GET /api/portal/${token}` });
        Sentry.captureException(new Error("boom"), { extra: { path: `/api/report/${token}` } });
      },
    );
    await Sentry.flush(5000);

    // The error, its breadcrumb, its context and the request span all arrived.
    expect(received).toContain("boom");
    expect(received).toContain("/api/portal/[link]");
    expect(received).toContain("/api/report/[link]");
    expect(received).toContain('"name":"GET /api/share/[link]"');
    expect(received).toContain('"url.path"');
    expect(received).not.toContain(token);
  });

  it.each([
    ["the API reports", (err: Error) => captureException(err, { scope: "test" })],
    ["the SDK catches by itself", (err: Error) => void Sentry.captureException(err)],
  ])("holds the query but not its values, for an error %s", async (_who, report) => {
    vi.stubEnv("SENTRY_DSN", "set");
    report(failedQuery());
    await Sentry.flush(5000);

    expect(received).toContain("params: [hidden]");
    expect(received).toContain("Connection terminated unexpectedly");
    expect(received).not.toContain(token);
    expect(received).not.toContain(resume.slice(0, 8));
    // The resume's "at Initech" line; the source shown around each frame
    // is this file, so look at the frames' own names.
    expect(received).not.toContain('"filename":"Initech');
    expect(received).not.toContain('"function":"Initech');
  });
});
