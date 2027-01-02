/**
 * Blind-review masking. The review workflow must let a recruiter evaluate
 * a candidate without identity cues (name, contact, photo, school) while
 * keeping evidence spans usable. Spans are character offsets into the
 * document text, so masking replaces each masked character with `■` —
 * same length, offsets stay aligned, highlighting keeps working.
 *
 * Lives in core so both the API's read routes and the orchestrator's
 * scoring batch (which must feed the LLM masked text when blind review
 * is on) use the exact same masking.
 */

import { replaceRanges } from "./replace.js";

// Bounded to email's own limits (local part ≤ 64, domain ≤ 253, TLD ≤ 63)
// so matching stays linear: unbounded `+` let a long run such as "%%%…"
// start a full scan at every character, quadratic in the text length.
const EMAIL_RE = /[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,63}/gi;
const PHONE_RE = /(?:\+?\d{1,3}[\s.-]?)?(?:\(?\d{2,4}\)?[\s.-]?){2,4}\d{2,4}/g;
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s]+/gi;

/** Name heuristics: the first non-empty line up to ~48 chars. */
function nameLine(text: string): { start: number; end: number } | null {
  const lines = text.split("\n");
  let offset = 0;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.length > 0 && trimmed.length <= 48 && /[A-Za-z]/.test(trimmed)) {
      const relStart = line.indexOf(trimmed);
      return { start: offset + relStart, end: offset + relStart + trimmed.length };
    }
    offset += line.length + 1;
  }
  return null;
}

function matchRanges(text: string, re: RegExp): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  for (const m of text.matchAll(re)) {
    if (m.index !== undefined && m[0].length > 0)
      out.push({ start: m.index, end: m.index + m[0].length });
  }
  return out;
}

/** Emails, phone numbers and links. */
function contactRanges(text: string): Array<{ start: number; end: number }> {
  const ranges = [...matchRanges(text, EMAIL_RE), ...matchRanges(text, URL_RE)];
  // Phones after emails so an email's local part isn't double-consumed as
  // a phone number by the looser pattern.
  for (const range of matchRanges(text, PHONE_RE)) {
    const digits = text.slice(range.start, range.end).replace(/\D/g, "");
    if (digits.length >= 7 && digits.length <= 15) ranges.push(range);
  }
  return ranges;
}

/** Mask contact details only: for a part of a document, without its name. */
export function maskContacts(text: string): string {
  return replaceRanges(text, contactRanges(text), "■");
}

/**
 * Produce the blind-review view of a document: emails, phone numbers,
 * URLs, and the leading name line replaced by `■` blocks of identical
 * length. Character offsets are preserved, so evidence spans computed on
 * the unmasked text remain exactly aligned.
 */
export function blindView(text: string): string {
  const name = nameLine(text);
  return replaceRanges(text, name ? [...contactRanges(text), name] : contactRanges(text), "■");
}
