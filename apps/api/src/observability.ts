/**
 * Structured logging (pino) + Langfuse LLM tracing, both no-ops until
 * configured. Observability must never make the product harder to run:
 * with no env vars set, the logger writes pretty lines to stdout and the
 * tracer returns null, and callers skip it.
 */

import { maskSecretLinksIn } from "@candidlens/core/secret-links";
import * as Sentry from "@sentry/node";
import { Langfuse, type LangfuseTraceClient } from "langfuse";
import pino from "pino";

const isDev = process.env["NODE_ENV"] !== "production";

const HIDDEN = "[hidden]";

/**
 * Drizzle ends a failed query's message with `params:` and every value of
 * the query: resume text, emails, link tokens. The query itself is enough
 * to find the bug, so the values are taken out of the error (and of the
 * errors it wraps) before anything logs or reports it.
 */
function hideQueryValues(err: unknown): void {
  const values: string[] = [];
  const chain: Error[] = [];
  for (let e = err; e instanceof Error && !chain.includes(e); e = e.cause) {
    chain.push(e);
    const query = e as { params?: unknown };
    if (Array.isArray(query.params)) {
      values.push(`\nparams: ${String(query.params)}`);
      query.params = [HIDDEN];
    }
  }
  for (const e of chain) {
    for (const value of values) {
      e.message = e.message.replaceAll(value, `\nparams: ${HIDDEN}`);
      if (e.stack) e.stack = e.stack.replaceAll(value, `\nparams: ${HIDDEN}`);
    }
  }
}

function loggedError(err: unknown): unknown {
  if (!(err instanceof Error)) return maskSecretLinksIn(err);
  hideQueryValues(err);
  return maskSecretLinksIn({ ...pino.stdSerializers.err(err) });
}

/** Applied to every line, so no caller can log a working link by mistake. */
export const logPrivacy = {
  formatters: { log: (line: Record<string, unknown>) => maskSecretLinksIn(line) },
  serializers: { err: loggedError },
};

/** Shared structured logger. JSON in production, pretty in dev. */
export const logger = pino({
  level: process.env["LOG_LEVEL"] ?? "info",
  ...logPrivacy,
  ...(isDev ? { transport: { target: "pino-pretty", options: { singleLine: true } } } : {}),
});

// ---------- Sentry error tracking (no-op without SENTRY_DSN) ----------

/** Exported for the test that reads what really goes over the wire. */
export function sentryOptions(dsn: string): Sentry.NodeOptions {
  return {
    dsn,
    environment: process.env["NODE_ENV"] ?? "development",
    ...(process.env["RELEASE"] ? { release: process.env["RELEASE"] } : {}),
    // Sentry v11 replaced `sendDefaultPii` with granular `dataCollection`, and
    // its new default is far more permissive (cookies, HTTP bodies, DB query
    // data, GenAI I/O). Resumes hold candidate PII, so keep v10's
    // restrictive posture by setting the baseline explicitly — do not remove.
    dataCollection: {
      userInfo: false,
      cookies: false,
      httpHeaders: {
        request: { deny: ["forwarded", "-ip", "remote-", "via", "-user"] },
        response: { deny: ["forwarded", "-ip", "remote-", "via", "-user"] },
      },
      httpBodies: [],
      urlQueryParams: { deny: ["forwarded", "-ip", "remote-", "via", "-user"] },
      genAI: { inputs: false, outputs: false },
      databaseQueryData: false,
      queues: false,
      graphQL: { document: false, variables: false },
    },
    tracesSampleRate: 0.1,
    // Every envelope passes here: errors, their breadcrumbs, request spans
    // and the headers around them, whichever hooks the SDK runs for each.
    transport: (options) => {
      const transport = Sentry.makeNodeTransport(options);
      return { ...transport, send: (envelope) => transport.send(maskSecretLinksIn(envelope)) };
    },
    // captureException below hides these first; this is for the errors the
    // SDK catches by itself.
    beforeSend: (event) => {
      for (const exception of event.exception?.values ?? []) {
        const query = exception.value?.match(/^[\s\S]*?Failed query: [\s\S]*?\nparams: /)?.[0];
        if (query === undefined) continue;
        exception.value = query + HIDDEN;
        // A resume line such as "at Initech since 2019" parses as a frame.
        const frames = exception.stacktrace?.frames?.filter((frame) => frame.lineno !== undefined);
        if (exception.stacktrace && frames) exception.stacktrace.frames = frames;
      }
      return event;
    },
  };
}

/**
 * Initialize Sentry when SENTRY_DSN is set. Safe to call unconditionally:
 * without a DSN this is a no-op and captureException just logs.
 */
export function initSentry(): void {
  const dsn = process.env["SENTRY_DSN"];
  if (!dsn) return;
  Sentry.init(sentryOptions(dsn));
  logger.info("sentry.initialized");
}

/**
 * Report an error to Sentry with request context. When Sentry is not
 * configured this falls back to the structured logger so nothing is lost.
 */
export function captureException(err: unknown, ctx: Record<string, unknown> = {}): void {
  hideQueryValues(err);
  if (process.env["SENTRY_DSN"]) {
    Sentry.captureException(err, { extra: ctx });
  }
  logger.error({ err, ...ctx }, "error.captured");
}

/** Flush pending Sentry events; call on shutdown. */
export async function flushSentry(timeoutMs = 2000): Promise<boolean> {
  if (!process.env["SENTRY_DSN"]) return true;
  return Sentry.flush(timeoutMs);
}

// ---------- Langfuse LLM tracing ----------

let langfuse: Langfuse | null = null;

function langfuseClient(): Langfuse | null {
  if (langfuse !== null) return langfuse;
  const publicKey = process.env["LANGFUSE_PUBLIC_KEY"];
  const secretKey = process.env["LANGFUSE_SECRET_KEY"];
  if (!publicKey || !secretKey) return null;
  langfuse = new Langfuse({
    publicKey,
    secretKey,
    ...(process.env["LANGFUSE_BASE_URL"] ? { baseUrl: process.env["LANGFUSE_BASE_URL"] } : {}),
  });
  return langfuse;
}

export interface TraceHandle {
  trace: LangfuseTraceClient;
  /** Flush + release. Call when the traced unit of work ends. */
  end: () => Promise<void>;
}

/**
 * Start a trace for a named unit of work (e.g. a scoring batch or a
 * single scoring run). Returns null when Langfuse is not configured —
 * callers skip tracing entirely.
 */
export function startTrace(
  name: string,
  metadata: Record<string, unknown> = {},
): TraceHandle | null {
  const client = langfuseClient();
  if (!client) return null;
  const trace = client.trace({
    name,
    metadata,
    ...(process.env["RELEASE"] ? { release: process.env["RELEASE"] } : {}),
  });
  return {
    trace,
    end: async () => {
      await client.shutdownAsync();
      langfuse = null;
    },
  };
}

/** True when LLM tracing is active (exposed for health/debug endpoints). */
export function tracingEnabled(): boolean {
  return langfuseClient() !== null;
}
