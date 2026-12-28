/**
 * Share, candidate report and portal links end on their own, and only a
 * hash of their token is stored. Skips unless DATABASE_URL is set.
 */

import {
  auditLog,
  candidateReportLinks,
  candidates,
  createDb,
  demographics,
  portalLinks,
  scoringRuns,
  shareLinks,
} from "@candidlens/db";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createOtherTenant, deleteOrgCompletely } from "./helpers.js";

const DATABASE_URL = process.env["DATABASE_URL"] ?? "";
const available = DATABASE_URL.length > 0;
const allowSkip = !process.env["CI"]; // On CI these suites must never silently skip — fail loudly instead

const DAY_MS = 24 * 60 * 60 * 1000;

type Kind = "share" | "report" | "portal";
const KINDS: Array<[Kind, number]> = [
  ["share", 30],
  ["report", 90],
  ["portal", 30],
];
const TABLES = { share: shareLinks, report: candidateReportLinks, portal: portalLinks };

let db: ReturnType<typeof createDb>;
let app: ReturnType<typeof createApp>;
let tenant: Awaited<ReturnType<typeof createOtherTenant>>;
let candidateId = "";

interface Link {
  id: string;
  token: string;
  expiresAt: string;
}

function path(kind: Kind): string {
  const job = `/api/jobs/${tenant.jobId}`;
  if (kind === "share") return `${job}/share`;
  if (kind === "report") return `${job}/candidates/${candidateId}/report`;
  return `${job}/portal/${candidateId}`;
}

async function create(kind: Kind, body: Record<string, unknown> = {}): Promise<Response> {
  return app.request(path(kind), {
    method: "POST",
    headers: { ...tenant.headers, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function newLink(kind: Kind, body: Record<string, unknown> = {}): Promise<Link> {
  const res = await create(kind, body);
  expect(res.status).toBe(201);
  return ((await res.json()) as { link: Link }).link;
}

async function open(kind: Kind, token: string): Promise<{ status: number; error?: string }> {
  const res = await app.request(`/api/${kind}/${token}`);
  const { error } = (await res.json()) as { error?: string };
  return { status: res.status, ...(error === undefined ? {} : { error }) };
}

async function expire(kind: Kind, id: string): Promise<void> {
  await db
    .update(TABLES[kind])
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(TABLES[kind].id, id));
}

function daysFromNow(iso: string): number {
  return Math.round((new Date(iso).getTime() - Date.now()) / DAY_MS);
}

beforeAll(async () => {
  if (!available) return;
  db = createDb(DATABASE_URL);
  app = createApp({ db, llm: null });
  tenant = await createOtherTenant(app, "link-expiry");
  const [candidate] = await db
    .insert(candidates)
    .values({ jobId: tenant.jobId, contentHash: "link-expiry" })
    .returning({ id: candidates.id });
  candidateId = candidate?.id ?? "";
  // A finished run, so a report link may be made and a share link opens.
  await db.insert(scoringRuns).values({
    jobId: tenant.jobId,
    rubricVersion: 1,
    modelId: "mock",
    promptHash: "mock",
    seed: 0,
    status: "completed",
    finishedAt: new Date(),
  });
});

afterAll(async () => {
  if (!available || !tenant) return;
  await deleteOrgCompletely(db, tenant.orgId);
});

describe.skipIf(!available && allowSkip)("links that expire", () => {
  it.each(KINDS)("a %s link works for %i days by default", async (kind, days) => {
    const link = await newLink(kind);
    expect(daysFromNow(link.expiresAt)).toBe(days);

    const list = await app.request(
      kind === "portal" ? `/api/jobs/${tenant.jobId}/portal` : path(kind),
      {
        headers: tenant.headers,
      },
    );
    const { links } = (await list.json()) as { links: Link[] };
    expect(links.find((l) => l.id === link.id)?.expiresAt).toBe(link.expiresAt);
  });

  it.each(["share", "report"] as const)("a recruiter picks a %s link's lifetime", async (kind) => {
    const link = await newLink(kind, { expiresInDays: 7 });
    expect(daysFromNow(link.expiresAt)).toBe(7);
    for (const expiresInDays of [0, 8, 3650, "30"]) {
      expect((await create(kind, { expiresInDays })).status).toBe(400);
    }

    const audited = await db
      .select({ payload: auditLog.payload })
      .from(auditLog)
      .where(
        and(eq(auditLog.orgId, tenant.orgId), sql`${auditLog.payload}->>'linkId' = ${link.id}`),
      );
    expect(audited[0]?.payload["expiresAt"]).toBe(link.expiresAt);
  });

  it.each(KINDS)("a %s link is stored without its token", async (kind) => {
    const link = await newLink(kind);
    const { rows } = await db.execute(
      sql`select row_to_json(t)::text as stored from ${TABLES[kind]} t where id = ${link.id}`,
    );
    expect(String(rows[0]?.["stored"])).toContain(link.id);
    expect(String(rows[0]?.["stored"])).not.toContain(link.token);
  });

  it.each(KINDS)("a %s link closes when its time is over", async (kind) => {
    const link = await newLink(kind);
    // The report holds no scores for this candidate; what matters is that
    // the link itself is accepted.
    expect((await open(kind, link.token)).status).not.toBe(410);

    await expire(kind, link.id);
    expect(await open(kind, link.token)).toEqual({ status: 410, error: "expired" });
  });

  it.each(["report", "portal"] as const)(
    "a new %s link closes the open one and leaves an expired one expired",
    async (kind) => {
      const old = await newLink(kind);
      await expire(kind, old.id);
      const second = await newLink(kind);
      await newLink(kind);
      expect(await open(kind, old.token)).toEqual({ status: 410, error: "expired" });
      expect(await open(kind, second.token)).toEqual({ status: 410, error: "revoked" });
    },
  );

  it("saves nothing from a form sent after the portal link expired", async () => {
    const link = await newLink("portal");
    await expire("portal", link.id);
    const res = await app.request(`/api/portal/${link.token}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ answers: [{ dimension: "gender", value: "woman" }] }),
    });
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ ok: false, error: "expired" });
    const saved = await db
      .select()
      .from(demographics)
      .where(eq(demographics.candidateId, candidateId));
    expect(saved).toHaveLength(0);
  });

  it("says revoked, not expired, for a link that was turned off", async () => {
    const link = await newLink("share");
    const del = await app.request(`${path("share")}/${link.id}`, {
      method: "DELETE",
      headers: tenant.headers,
    });
    expect(del.status).toBe(200);
    await expire("share", link.id);
    expect(await open("share", link.token)).toEqual({ status: 410, error: "revoked" });
  });

  it("opens a link the previous version made while the upgrade was running", async () => {
    // That version knows only the `token` column.
    const token = "made-by-the-version-before-hashing";
    await db.execute(
      sql`insert into portal_links (candidate_id, token) values (${candidateId}, ${token})`,
    );
    expect((await open("portal", token)).status).toBe(200);
  });
});
