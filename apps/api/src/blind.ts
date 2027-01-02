/**
 * What blind review may send to the browser. The masking itself is in
 * @candidlens/core (packages/core/src/mask/), so the orchestrator's
 * scoring batch masks a resume the same way the read routes do. This file
 * applies it to everything else a response holds: the parsed profile, the
 * reasons people and the AI wrote, and search.
 */
import {
  blindView,
  type HiddenText,
  maskContacts,
  storedHiddenText,
  visibleText,
} from "@candidlens/core";
import { candidates } from "@candidlens/db";
import { sql } from "drizzle-orm";
import type { Context } from "hono";
import type { AppEnv } from "./types.js";

type Json = Record<string, unknown>;

/** Whether the caller asked for blind review: `?blind=1` or `?blind=true`. */
export function isBlind(c: Context<AppEnv>): boolean {
  const value = c.req.query("blind");
  return value === "1" || value === "true";
}

/**
 * The profile fields a blind reviewer sees. A list of what to show, not of
 * what to hide, so a field the parser learns later stays out until someone
 * adds it here.
 */
const SHOWN_PROFILE_FIELDS = [
  "summary",
  "work",
  "education",
  "skills",
  "certifications",
  "language",
  "languageTag",
];

/** ISO dates, which look like phone numbers to the mask. */
const DATE_FIELDS = new Set(["startDate", "endDate"]);

function maskStrings(value: unknown): unknown {
  if (typeof value === "string") return maskContacts(value);
  if (Array.isArray(value)) return value.map(maskStrings);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [key, DATE_FIELDS.has(key) ? v : maskStrings(v)]),
  );
}

/** The parsed profile without who the candidate is or how to reach them. */
export function blindProfile(parsed: Json | null): Json | null {
  if (parsed === null) return null;
  return Object.fromEntries(
    SHOWN_PROFILE_FIELDS.filter((key) => key in parsed).map((key) => [
      key,
      maskStrings(parsed[key]),
    ]),
  );
}

/**
 * The blind view of a document that may have hidden text. The name is the
 * first line a reader sees, so it is looked for in the visible text: a
 * hidden line above it must not be masked in its place. The hidden parts
 * stay readable, without contact details.
 */
export function blindDocument(rawText: string, hidden: readonly HiddenText[]): string {
  const masked = blindView(visibleText(rawText, hidden));
  const parts: string[] = [];
  let at = 0;
  for (const { start, end } of hidden) {
    parts.push(masked.slice(at, start), maskContacts(rawText.slice(start, end)));
    at = end;
  }
  parts.push(masked.slice(at));
  return parts.join("");
}

/** What blind search and Ask read of a resume: no identity, no hidden text. */
export function blindSearchText(rawText: string, layoutMeta: Json | null): string {
  return blindView(visibleText(rawText, storedHiddenText(layoutMeta)?.spans ?? []));
}

/** The candidate's name as the parser read it, for a query on `candidates`. */
export const candidateName = sql<string | null>`${candidates.parsed}->>'name'`;

/** A word in any script, with its combining marks. */
const WORD_RE = /[\p{L}\p{M}]{2,}/gu;

/** Replace every part of these names, in any letter case. */
function replaceNames(
  text: string,
  names: ReadonlyArray<string | null>,
  replacement: (word: string) => string,
): string {
  const parts = new Set(names.flatMap((name) => name?.toLowerCase().match(WORD_RE) ?? []));
  return text.replace(WORD_RE, (word) =>
    parts.has(word.toLowerCase()) ? replacement(word) : word,
  );
}

/**
 * A reason or note about the candidate, without contact details and
 * without any part of their name: people write "Priya" where the resume
 * has "PRIYA SHARMA". A name that is also a word ("Will") hides the word
 * too, which is better than showing the name.
 */
export function blindNote(note: string, name: string | null): string {
  return replaceNames(maskContacts(note), [name], (word) => "■".repeat(word.length));
}

/**
 * A blind query for the search index, without the names of the job's
 * candidates and without contact details. The index was made from unmasked
 * resumes, so a name would find its owner, and that says who the hit is.
 * Empty when nothing else was asked.
 */
export function blindQuery(query: string, names: ReadonlyArray<string | null>): string {
  const rest = replaceNames(maskContacts(query).replace(/■+/g, " "), names, () => " ")
    .replace(/\s+/g, " ")
    .trim();
  return /[\p{L}\p{N}]/u.test(rest) ? rest : "";
}
