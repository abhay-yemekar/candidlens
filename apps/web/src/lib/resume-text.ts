/** What the resume views mark in a text, and how the text is cut up for it. */

export interface Span {
  start: number;
  end: number;
}

export interface TextMarks {
  /** Quotes behind the scores. */
  evidence?: Span[];
  /** Parts a reader of the file can't see. */
  hidden?: Span[];
  /** Lines that read like instructions to the AI. */
  instructions?: Span[];
}

export interface TextPart {
  text: string;
  start: number;
  /** The whole quote this part is in; `opens` is true on its first part. */
  evidence: (Span & { opens: boolean }) | null;
  hidden: boolean;
  instruction: boolean;
}

/** Join overlapping spans so a mark never renders twice. */
export function mergeSpans(spans: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const s of [...spans].sort((a, b) => a.start - b.start)) {
    const last = out.at(-1);
    if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
    else out.push({ start: s.start, end: s.end });
  }
  return out;
}

/** Cut a text where any mark starts or ends. */
export function splitText(text: string, marks: TextMarks): TextPart[] {
  const within = (spans: readonly Span[] | undefined) =>
    mergeSpans(spans ?? [])
      .map((s) => ({ start: Math.max(0, s.start), end: Math.min(text.length, s.end) }))
      .filter((s) => s.end > s.start);
  const evidence = within(marks.evidence);
  const hidden = within(marks.hidden);
  const instructions = within(marks.instructions);
  const edges = [...evidence, ...hidden, ...instructions].flatMap((s) => [s.start, s.end]);
  const cuts = [...new Set([0, ...edges, text.length])].sort((a, b) => a - b);
  const at = (spans: Span[], start: number) =>
    spans.find((s) => s.start <= start && start < s.end) ?? null;

  return cuts.slice(0, -1).map((start, i) => {
    const quote = at(evidence, start);
    return {
      text: text.slice(start, cuts[i + 1]),
      start,
      evidence: quote && { ...quote, opens: quote.start === start },
      hidden: at(hidden, start) !== null,
      instruction: at(instructions, start) !== null,
    };
  });
}

const MAX_EXCERPT = 140;

/** What a reader gets for a character; Unicode tags become their letters. */
function readable(char: string): string {
  const code = char.codePointAt(0) ?? 0;
  if (code >= 0xe0020 && code <= 0xe007e) return String.fromCodePoint(code - 0xe0000);
  const undrawn = (code >= 0xe0000 && code <= 0xe01ef) || (code >= 0xfe00 && code <= 0xfe0f);
  return undrawn ? "" : char;
}

/**
 * A marked part as one short line. Unicode tags spell ASCII that no font
 * draws, so they are shown as the letters they stand for.
 */
export function excerpt(text: string, span: Span): string {
  const shown = Array.from(text.slice(span.start, span.end), readable)
    .join("")
    .replace(/\s+/g, " ")
    .trim();
  if (shown.length === 0) return "Characters no font draws";
  return shown.length > MAX_EXCERPT ? `${shown.slice(0, MAX_EXCERPT).trimEnd()}…` : shown;
}
