/**
 * Blind review must not send who the candidate is to the browser, on any
 * route that takes `?blind=1` (#275). Each test reads the whole JSON, so a
 * field nobody looks at on screen counts too. Skips unless DATABASE_URL is
 * set (never skips on CI).
 */
import { createMockModel, type EmbeddingModel, type LanguageModel } from "@candidlens/core";
import { auth, candidates, createDb, type Database } from "@candidlens/db";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { createIndexer } from "../src/indexing.js";
import { deleteOrgCompletely } from "./helpers.js";

const DATABASE_URL = process.env["DATABASE_URL"] ?? "";
const available = DATABASE_URL.length > 0;
const allowSkip = !process.env["CI"];
const STAMP = Date.now();
const KEYS = ["c1", "c2", "c3", "c4", "c5"];

const PRIYA = [
  "PRIYA SHARMA",
  "priya.sharma@example.com | +1 415 555 0142 | https://priyasharma.example.dev",
  "Location: Pune, India",
  "https://github.com/priya-codes",
  "",
  "SUMMARY",
  "Backend engineer. Write to priya.sharma@example.com or call +1 415 555 0142.",
  "",
  "EXPERIENCE",
  "Backend Engineer - Acme Corp - Mar 2019 - May 2024",
  "- Built payment APIs in Python for card and bank transfers.",
  "",
  "EDUCATION",
  "BSc Statistics - State University - 2018",
  "",
  "SKILLS",
  "Python, PostgreSQL, Kubernetes",
].join("\n");

const SAM = [
  "SAM BAKER",
  "sam.baker@example.com",
  "",
  "EXPERIENCE",
  "Head Pastry Chef - Crumb Bakery - 2019 - Present",
  "- Designed seasonal dessert menus.",
  "",
  "SKILLS",
  "Pastry, Menus",
].join("\n");

/** Anything of Priya's that names or reaches them, in any letter case. */
const IDENTITY = /priya|sharma|555.?0142/i;
const QUOTE = "Write to priya.sharma@example.com or call +1 415 555 0142.";

/** One dimension per topic, as in search.int.test.ts, and one for the name. */
const TOPICS = [/payment|python/i, /pastry|dessert/i, /priya|sharma/i];
const embedder = {
  specificationVersion: "v4",
  provider: "test",
  modelId: "topic-embedder",
  maxEmbeddingsPerCall: 100,
  supportsParallelCalls: true,
  doEmbed: async ({ values }: { values: string[] }) => ({
    embeddings: values.map((text) => {
      const v = Array.from({ length: 768 }, () => 0);
      TOPICS.forEach((topic, i) => {
        if (topic.test(text)) v[i] = 1;
      });
      v[767] = 1;
      return v;
    }),
    warnings: [],
  }),
} as unknown as EmbeddingModel;

let db: Database;
/** Scores and searches by keyword; the other two answer Ask. */
let app: ReturnType<typeof createApp>;
let askApp: ReturnType<typeof createApp>;
let askSemanticApp: ReturnType<typeof createApp>;
let askCalls: Array<{ prompt: string }> = [];
let cookie = "";
let orgId = "";
let jobId = "";
let priyaId = "";
let runId = "";

async function get<T>(path: string, on = app): Promise<T> {
  const res = await on.request(path, { headers: { cookie } });
  expect(res.status).toBe(200);
  return (await res.json()) as T;
}

async function post<T>(path: string, body: unknown, status: number, on = app): Promise<T> {
  const res = await on.request(path, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(status);
  return (await res.json()) as T;
}

async function upload(name: string, text: string): Promise<string> {
  const form = new FormData();
  form.append("file", new File([text], name, { type: "text/plain" }));
  const res = await askSemanticApp.request(`/api/jobs/${jobId}/candidates`, {
    method: "POST",
    headers: { cookie },
    body: form,
  });
  expect(res.status).toBe(201);
  return ((await res.json()) as { candidateId: string }).candidateId;
}

interface Detail {
  candidate: Record<string, unknown> & { parsed: Record<string, unknown> };
  documents: Array<{ rawText: string }>;
  decisions: Array<{ reason: string }>;
}
interface Hits {
  hits: Array<{ candidateId: string }>;
}
interface RunDetail {
  candidates: Array<{
    candidateId: string;
    criteria: Array<{
      id: string;
      rationale: string;
      overrideReason: string | null;
      evidence: Array<{ startOffset: number; endOffset: number; quotedText: string }>;
    }>;
  }>;
}

beforeAll(async () => {
  if (!available) return;
  db = createDb(DATABASE_URL);
  const scorer = createMockModel({
    args: {
      criteria: KEYS.map((key) => ({
        key,
        score: 3,
        confidence: 0.9,
        rationale:
          "Priya Sharma built payment APIs. Priya can be reached at priya.sharma@example.com.",
        quote: QUOTE,
      })),
    },
  }).model as unknown as LanguageModel;
  const answerer = createMockModel({
    args: { answer: "One candidate built payment APIs.", usedChunkIds: [], confidence: "medium" },
  });
  askCalls = answerer.calls;
  const indexer = createIndexer(db, embedder);
  app = createApp({ db, llm: scorer });
  askApp = createApp({ db, llm: answerer.model as never });
  askSemanticApp = createApp({ db, llm: answerer.model as never, indexer });

  const signUp = await auth.api.signUpEmail({
    body: {
      name: "Blind Tester",
      email: `blind-${STAMP}@example.com`,
      password: "Str0ng-Passw0rd!123",
    },
    returnHeaders: true,
  });
  cookie = signUp.headers.get("set-cookie")?.split(";")[0] ?? "";
  const org = await auth.api.createOrganization({
    body: { name: "Blind Org", slug: `blind-${STAMP}` },
    headers: new Headers({ cookie }),
  });
  orgId = org.id;
  await auth.api.setActiveOrganization({
    body: { organizationId: orgId },
    headers: new Headers({ cookie }),
  });

  // Scored on the unmasked text, so quotes and reasons can name the person:
  // reading the results blind has to hide that as well.
  const { job } = await post<{ job: { id: string } }>(
    "/api/jobs",
    { title: "Engineer", description: "Python, PostgreSQL", blindReviewDefault: false },
    201,
  );
  jobId = job.id;
  const rubric = {
    version: 1,
    key: "blind-eng",
    title: "Engineer",
    criteria: KEYS.map((key) => ({
      key,
      title: key,
      weight: 1,
      scale: [0, 1, 2, 3, 4, 5].map((n) => ({ label: String(n), description: `level ${n}` })),
      doNotUse: [],
    })),
    exclusions: [],
  };
  await post(`/api/jobs/${jobId}/rubrics`, { rubric }, 201);

  priyaId = await upload("priya-sharma.txt", PRIYA);
  const { summary } = await post<{ summary: { runId: string } }>(
    `/api/jobs/${jobId}/score`,
    {},
    200,
  );
  runId = summary.runId;
  // After the run: the scorer's canned reason is about Priya.
  await upload("sam-baker.txt", SAM);
  await post(
    `/api/jobs/${jobId}/decisions`,
    { candidateId: priyaId, stage: "shortlisted", reason: "Priya has the payments background." },
    201,
  );
});

afterAll(async () => {
  if (!available || !orgId) return;
  await deleteOrgCompletely(db, orgId);
});

describe.skipIf(!available && allowSkip)("blind review", () => {
  it("returns the profile without who the candidate is", async () => {
    const path = `/api/jobs/${jobId}/candidates/${priyaId}`;
    const open = (await get<Detail>(path)).candidate;
    // The profile has all of it, so the blind one isn't empty by accident.
    expect(open.parsed).toMatchObject({
      name: "PRIYA SHARMA",
      email: "priya.sharma@example.com",
      phone: expect.stringContaining("555 0142"),
      location: "Pune, India",
      website: "https://priyasharma.example.dev",
      profiles: [{ network: "github", username: "priya-codes" }],
      summary: expect.stringContaining("priya.sharma@example.com"),
    });

    const blind = await get<Detail>(`${path}?blind=1`);
    expect(JSON.stringify(blind)).not.toMatch(IDENTITY);
    expect(JSON.stringify(blind.candidate)).not.toContain("Pune");
    // What is left is what a reviewer judges, dates included.
    const { work, education, skills, certifications, language, languageTag } = open.parsed;
    expect(work).toMatchObject([{ startDate: expect.any(String), endDate: expect.any(String) }]);
    expect(blind.candidate.parsed).toEqual({
      summary: expect.stringMatching(/^Backend engineer\. Write to ■+ or call \+?■+\.$/),
      work,
      education,
      skills,
      certifications,
      language,
      languageTag,
    });
  });

  it("leaves out a profile field nobody has judged safe yet", async () => {
    const [row] = await db.select().from(candidates).where(eq(candidates.id, priyaId));
    const parsed = { ...row?.parsed, pronouns: "she/her", skills: ["Python", "priya@example.com"] };
    await db
      .update(candidates)
      .set({ parsed, piiMasked: { name: "Priya Sharma" } })
      .where(eq(candidates.id, priyaId));
    try {
      const path = `/api/jobs/${jobId}/candidates/${priyaId}`;
      const blind = await get<Detail>(`${path}?blind=1`);
      expect(blind.candidate.parsed).not.toHaveProperty("pronouns");
      expect(JSON.stringify(blind)).not.toMatch(IDENTITY);
      expect((await get<Detail>(path)).candidate.parsed).toEqual(parsed);

      const masked = ["Python", "■".repeat("priya@example.com".length)];
      expect(await get(`${path}/skills?blind=1`)).toMatchObject({ skills: masked });
      expect(await get(`${path}/skills`)).toMatchObject({ skills: parsed.skills });
      const pool = JSON.stringify(await get("/api/talent-pool?blind=1"));
      expect(pool).toContain("Python");
      expect(pool).not.toMatch(IDENTITY);
    } finally {
      await db
        .update(candidates)
        .set({ parsed: row?.parsed, piiMasked: null })
        .where(eq(candidates.id, priyaId));
    }
  });

  it("is also on with blind=true, the other documented value", async () => {
    for (const path of [
      `/api/jobs/${jobId}/candidates`,
      `/api/jobs/${jobId}/candidates/${priyaId}`,
      `/api/jobs/${jobId}/candidates/${priyaId}/skills`,
      `/api/jobs/${jobId}/review`,
      `/api/jobs/${jobId}/runs/${runId}`,
      `/api/jobs/${jobId}/search?q=payment`,
      "/api/talent-pool",
    ]) {
      const query = path.includes("?") ? "&blind=true" : "?blind=true";
      expect(JSON.stringify(await get(path + query)), path).not.toMatch(IDENTITY);
    }
    const file = await app.request(`/api/jobs/${jobId}/candidates/${priyaId}/resume?blind=true`, {
      headers: { cookie },
    });
    expect(file.status).toBe(404);
  });

  it("hides the person in quotes, reasons and notes", async () => {
    const path = `/api/jobs/${jobId}/runs/${runId}`;
    const before = (await get<RunDetail>(path)).candidates.find((c) => c.candidateId === priyaId);
    const scoreId = before?.criteria[0]?.id ?? "";
    const override = await app.request(`/api/jobs/${jobId}/scores/${scoreId}`, {
      method: "PATCH",
      headers: { cookie, "content-type": "application/json" },
      body: JSON.stringify({ score: 4, reason: "Spoke to Priya about payments." }),
    });
    expect(override.status).toBe(200);

    const criterion = async (query: string) =>
      (await get<RunDetail>(path + query)).candidates
        .find((c) => c.candidateId === priyaId)
        ?.criteria.find((s) => s.id === scoreId);
    const open = await criterion("");
    const blind = await criterion("?blind=1");
    expect(open?.evidence[0]?.quotedText).toBe(QUOTE);
    expect(open?.overrideReason).toBe("Spoke to Priya about payments.");
    expect(JSON.stringify(blind)).not.toMatch(IDENTITY);
    expect(blind?.rationale).toMatch(/^■+ ■+ built payment APIs\. ■+ can be reached at ■+\.$/);
    expect(blind?.overrideReason).toBe("Spoke to ■■■■■ about payments.");
    // The quote is the same stretch of the masked resume.
    const { documents } = await get<Detail>(`/api/jobs/${jobId}/candidates/${priyaId}?blind=1`);
    const quote = blind?.evidence[0];
    expect(quote?.quotedText).toMatch(/^Write to ■+ or call/);
    expect(quote?.quotedText).toBe(
      documents[0]?.rawText.slice(quote?.startOffset, quote?.endOffset),
    );

    const review = await get<{ decisionHistory: Array<{ reason: string }> }>(
      `/api/jobs/${jobId}/review?blind=1`,
    );
    expect(review.decisionHistory[0]?.reason).toBe("■■■■■ has the payments background.");
    expect(JSON.stringify(review)).not.toMatch(IDENTITY);
  });

  it("doesn't find anyone by name or contact details", async () => {
    const ids = async (q: string, query: string, on: typeof app) =>
      (
        await get<Hits>(`/api/jobs/${jobId}/search?q=${encodeURIComponent(q)}${query}`, on)
      ).hits.map((h) => h.candidateId);
    for (const on of [app, askSemanticApp]) {
      for (const q of ["Priya Sharma", "sharma", "priya.sharma@example.com"]) {
        expect(await ids(q, "", on), q).toEqual([priyaId]);
        expect(await ids(q, "&blind=1", on), q).toEqual([]);
      }
      // Work is still found, alone and next to a name.
      expect(await ids("payment", "&blind=1", on)).toEqual([priyaId]);
      expect(await ids("Sharma payment", "&blind=1", on)).toEqual([priyaId]);
    }
  });

  it("keeps names and contact details from the model that answers", async () => {
    const ask = (question: string, query: string, on: typeof app) =>
      post<{ answer: string | null }>(`/api/jobs/${jobId}/ask${query}`, { question }, 200, on);
    for (const on of [askApp, askSemanticApp]) {
      const question = "Who built payment APIs, and how do I reach them?";
      await ask(question, "", on);
      expect(askCalls.at(-1)?.prompt).toContain("priya.sharma@example.com");
      await ask(question, "?blind=1", on);
      expect(askCalls.at(-1)?.prompt).toContain("Built payment APIs");
      expect(askCalls.at(-1)?.prompt).not.toMatch(IDENTITY);
    }
    // A question about a person picks no resume, so no citation gives them away.
    const calls = askCalls.length;
    expect((await ask("Priya Sharma?", "?blind=1", askApp)).answer).toBeNull();
    expect((await ask("Priya Sharma?", "?blind=1", askSemanticApp)).answer).toBeNull();
    expect(askCalls).toHaveLength(calls);
  });
});
