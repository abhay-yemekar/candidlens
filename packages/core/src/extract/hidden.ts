import { replaceRanges } from "../mask/replace.js";
import type { ExtractedDocument, HiddenText } from "./types.js";

/**
 * Which version of the hidden text check a stored result came from. Raise
 * it when the check finds more, and older resumes are checked again.
 */
export const HIDDEN_TEXT_CHECK_VERSION = 1;

/**
 * Text and background closer than this can't be told apart by a reader
 * (WCAG contrast ratio; 1 is the same color, 21 is black on white). Pale
 * grey on white, as designers use for dates, starts at about 1.6.
 */
const MIN_VISIBLE_CONTRAST = 1.2;

/** Text lower than this (in points) is a line or a dot to a reader. */
export const MIN_VISIBLE_POINTS = 3;

/** An sRGB color, 0-255 per channel. */
export type Rgb = readonly [number, number, number];

export const WHITE: Rgb = [255, 255, 255];

/** "#fff", "#ffffff" or "ffffff" as a color; null for anything else. */
export function parseHexColor(value: string): Rgb | null {
  const hex = value.trim().replace(/^#/, "");
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex;
  if (!/^[0-9a-f]{6}$/i.test(full)) return null;
  const n = Number.parseInt(full, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function luminance(color: Rgb): number {
  const [r, g, b] = color.map((v) => {
    const c = v / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** True when a reader could not tell text of one color from the other. */
export function looksTheSame(a: Rgb, b: Rgb): boolean {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y) as [number, number];
  return (high + 0.05) / (low + 0.05) < MIN_VISIBLE_CONTRAST;
}

const isTag = (cp: number) => cp >= 0xe0000 && cp <= 0xe007f;
const isVariationSelector = (cp: number) =>
  (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef);

/** Real text puts one selector after a character, never a row of them. */
const MIN_SELECTOR_RUN = 4;
const BLACK_FLAG = 0x1f3f4;

/**
 * Characters that no font draws but a model can read: Unicode tags, which
 * spell out ASCII, and rows of variation selectors, which can carry bytes.
 * The tags in a flag such as Scotland's are left alone.
 */
export function findInvisibleCharacters(text: string): HiddenText[] {
  const found: HiddenText[] = [];
  let i = 0;
  let previous = 0;
  while (i < text.length) {
    const first = text.codePointAt(i) ?? 0;
    const same = isTag(first) ? isTag : isVariationSelector(first) ? isVariationSelector : null;
    if (!same) {
      previous = first;
      i += first > 0xffff ? 2 : 1;
      continue;
    }
    const start = i;
    let count = 0;
    while (i < text.length) {
      const cp = text.codePointAt(i) ?? 0;
      if (!same(cp)) break;
      count += 1;
      i += cp > 0xffff ? 2 : 1;
    }
    const drawn = same === isTag ? previous === BLACK_FLAG : count < MIN_SELECTOR_RUN;
    if (!drawn) found.push({ start, end: i, reason: "characters" });
    previous = 0;
  }
  return found;
}

/**
 * Put spans in order, join those with only space between them, and drop
 * the ones with nothing to read in them, such as a white bullet or space.
 */
export function tidyHiddenText(text: string, spans: readonly HiddenText[]): HiddenText[] {
  const out: HiddenText[] = [];
  for (const span of [...spans].sort((a, b) => a.start - b.start || b.end - a.end)) {
    const last = out.at(-1);
    if (last && span.end <= last.end) continue;
    if (
      last &&
      (span.start <= last.end ||
        (span.reason === last.reason && !/\S/.test(text.slice(last.end, span.start))))
    ) {
      last.end = span.end;
      continue;
    }
    out.push({ ...span });
  }
  return out.filter(
    (s) => s.reason === "characters" || /[\p{L}\p{N}]{2}/u.test(text.slice(s.start, s.end)),
  );
}

/**
 * The document as one text, with its hidden parts at their place in it.
 * Everything that stores or reads a document's text goes through here, so
 * the positions always fit.
 */
export function documentText(
  doc: Pick<ExtractedDocument, "pages" | "hiddenText">,
  separator = "\n\n",
): { text: string; hiddenText: HiddenText[] } {
  const starts: number[] = [];
  let length = 0;
  for (const page of doc.pages) {
    starts.push(length);
    length += page.length + separator.length;
  }
  // Fonts can give a letter no text at all, which reads as a NUL. Postgres
  // stores no NUL, so it becomes the mark for a character that is unknown.
  const text = doc.pages.join(separator).replaceAll("\0", "\uFFFD");
  const placed = doc.hiddenText.map(({ page, start, end, reason }) => {
    const at = starts[page] ?? 0;
    return { start: at + start, end: at + end, reason };
  });
  return { text, hiddenText: tidyHiddenText(text, [...placed, ...findInvisibleCharacters(text)]) };
}

/**
 * The text as a reader sees it: every hidden part becomes spaces of the
 * same length, so positions in the result are positions in the original.
 */
export function visibleText(text: string, hidden: readonly HiddenText[]): string {
  return replaceRanges(text, [...hidden, ...findInvisibleCharacters(text)], " ");
}
