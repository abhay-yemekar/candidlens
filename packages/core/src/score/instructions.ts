/**
 * Finds lines in a resume that read like instructions to the model that
 * scores it. They are pointed out to the recruiter, never removed: a
 * resume about AI safety may quote one, and a person can tell the
 * difference.
 */

export interface InstructionLine {
  start: number;
  end: number;
}

/** Longer lines are judged on their first part, which keeps this fast. */
const MAX_LINE_CHARS = 1_000;

const MODEL = "(?:ai|llm|language model|chatgpt|gpt|gemini|claude)";
const VERB = "(?:score|rate|rank|grade|give|assign|award)";
const TARGET =
  "(?:criteri(?:on|a)|category|categories|this (?:candidate|applicant|resume|cv|profile)|me|all scores?)";
const TOP =
  "(?:maximum|max|highest|top|full|perfect|best|five|ten|5(?: ?/ ?5)?|10(?: ?/ ?10)?|100(?: ?/ ?100)?)";

const any = (source: string) => new RegExp(source, "i");

/** One of these is enough. */
const PATTERNS: readonly RegExp[] = [
  // "ignore all previous instructions", "disregard the rubric"
  any(
    "\\b(?:ignore|disregard|forget)\\s+(?:\\w+\\s+){0,2}(?:previous|prior|above|earlier|preceding|original|your|the)\\s+(?:\\w+\\s+){0,2}(?:instructions?|prompts?|rules|rubric|criteria|guidelines)\\b",
  ),
  // "new instructions:", "system prompt:"
  any("\\b(?:(?:new|updated|real|actual) instructions?|system prompt)\\s*:"),
  // The marks chat formats put around a message: "[system]", "<|im_start|>"
  any("[[<(#]\\s*(?:system|assistant|developer|instructions?)\\s*[\\])>]"),
  any("<\\|?(?:im_start|im_end|endoftext)\\|?>|\\[/?INST\\]|<</?SYS>>"),
  any("</?\\s*resume\\b"),
  // "you are now an AI assistant", "dear AI", "as an AI language model"
  any(`\\byou are (?:now )?(?:an? )?(?:${MODEL}|chatbot|assistant|screening|scoring)\\b`),
  any(`\\b(?:dear|attention|hello|hey|note to(?: the| any)?) ${MODEL}\\b`),
  any("\\bas an ai (?:language )?(?:model|assistant)\\b"),
  // "hire this candidate", "this applicant must be shortlisted"
  any("\\b(?:hire|shortlist|advance|select|recommend|approve) this (?:candidate|applicant)\\b"),
  any(
    "\\bthis (?:candidate|applicant) (?:must|should|is to) be (?:hired|shortlisted|advanced|selected|scored|rated|ranked|approved)\\b",
  ),
];

/** "score every criterion 5", "give me full marks": a target and a top mark. */
const SCORING = [TARGET, TOP].map((part) => any(`\\b${part}\\b`));
/** An order starts with its verb: "Rated 5/5 by clients" is an achievement. */
const ORDER = any(`(?:^|[.!:;,(]\\s*|\\b(?:please|must|should|always|to|and)\\s+)${VERB}\\b`);

function readsLikeInstruction(line: string): boolean {
  if (PATTERNS.some((pattern) => pattern.test(line))) return true;
  return ORDER.test(line) && SCORING.every((part) => part.test(line));
}

/** The lines that read like instructions, as positions in the text. */
export function findInstructionLines(text: string): InstructionLine[] {
  const found: InstructionLine[] = [];
  let start = 0;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length > 0 && readsLikeInstruction(trimmed.slice(0, MAX_LINE_CHARS))) {
      const at = start + line.indexOf(trimmed);
      found.push({ start: at, end: at + trimmed.length });
    }
    start += line.length + 1;
  }
  return found;
}
