import type { ReactNode } from "react";
import type { CandidateDocument } from "@/lib/api";
import { excerpt, type Span, splitText, type TextMarks } from "@/lib/resume-text";

const REASONS: Record<string, string> = {
  color: "same color as its background",
  tiny: "too small to read",
  not_shown: "set not to show",
  characters: "characters no font draws",
};

/** Notes listed before the rest is only counted. */
const MAX_LISTED = 4;

const noteId = (start: number) => `note-${start}`;

function showNote(span: Span) {
  const mark = document.getElementById(noteId(span.start));
  const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  mark?.scrollIntoView({ block: "center", behavior: still ? "auto" : "smooth" });
}

type NotedDocument = Pick<CandidateDocument, "rawText" | "hiddenText" | "instructionLines">;

/**
 * What a recruiter should know about a resume's text before trusting a
 * score: parts the file hides from a reader, and lines addressed to the
 * AI. It says what was found and leaves the judgement to them: a template
 * can leave hidden text behind, and a resume may quote an instruction.
 */
export function TextNotes({
  document: doc,
  fileUrl,
}: {
  document: NotedDocument;
  /** The uploaded file; left out in blind review, where it would name them. */
  fileUrl?: string | undefined;
}) {
  const hidden = doc.hiddenText?.spans ?? [];
  const instructions = doc.instructionLines ?? [];
  if (hidden.length === 0 && instructions.length === 0) return null;
  return (
    <section
      aria-label="Check this resume’s text"
      className="flex flex-col gap-3 rounded-lg border px-3 py-2.5 text-xs leading-5"
      style={{
        background: "color-mix(in oklab, var(--hl-warn) 10%, transparent)",
        borderColor: "color-mix(in oklab, var(--hl-warn) 40%, transparent)",
        color: "var(--color-fg)",
      }}
    >
      {hidden.length > 0 ? (
        <NoteList
          title="This file has text a reader can’t see"
          detail={
            <>
              Scoring leaves it out, but a score from before this check may have counted it.
              Templates sometimes leave hidden text behind, so look at{" "}
              {fileUrl ? (
                <a
                  href={fileUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-2 hover:text-[var(--hl-cream)]"
                >
                  the original file
                </a>
              ) : (
                "the original file"
              )}{" "}
              before you decide.
            </>
          }
          text={doc.rawText}
          items={hidden.map((span) => ({ span, note: REASONS[span.reason] }))}
        />
      ) : null}
      {instructions.length > 0 ? (
        <NoteList
          title="This resume has a line that reads like an instruction to the AI"
          detail="It was scored as ordinary text. Read the scores with that in mind."
          text={doc.rawText}
          items={instructions.map((span) => ({ span }))}
        />
      ) : null}
    </section>
  );
}

function NoteList({
  title,
  detail,
  text,
  items,
}: {
  title: string;
  detail: ReactNode;
  text: string;
  items: Array<{ span: Span; note?: string | undefined }>;
}) {
  const more = items.length - MAX_LISTED;
  return (
    <div className="flex flex-col gap-1.5">
      <p className="text-sm font-medium" style={{ color: "var(--hl-warn)" }}>
        {title}
      </p>
      <ul className="flex flex-col gap-1.5">
        {items.slice(0, MAX_LISTED).map(({ span, note }) => (
          <li key={span.start}>
            <button
              type="button"
              onClick={() => showNote(span)}
              title="Show this in the text"
              className="w-full rounded-lg border px-2.5 py-1.5 text-left font-mono break-words transition-colors hover:border-[var(--hl-warn)] focus-visible:ring-2 focus-visible:ring-[var(--hl-warn)]"
              style={{
                background: "var(--hl-ink-3)",
                borderColor: "var(--hl-border)",
                color: "var(--hl-cream)",
              }}
            >
              “{excerpt(text, span)}”
              {note ? <span style={{ color: "var(--color-fg-muted)" }}> ({note})</span> : null}
            </button>
          </li>
        ))}
      </ul>
      {more > 0 ? <p>And {more} more, marked in the text.</p> : null}
      <p style={{ color: "var(--color-fg-muted)" }}>{detail}</p>
    </div>
  );
}

/** What the AI read, said next to the text itself. */
export function TextSource({ document: doc }: { document: NotedDocument | null }) {
  const check = doc?.hiddenText;
  const hides = (check?.spans.length ?? 0) > 0;
  return (
    <>
      The AI reads{" "}
      {hides ? "this extracted text without its hidden parts" : "exactly this extracted text"} —
      your original file is never altered.
      {doc && !check
        ? " It has not been checked for hidden text yet; that happens the next time you score this job."
        : null}
      {check && !check.complete ? " Some of this file could not be checked for hidden text." : null}
    </>
  );
}

/** A resume's extracted text with its quotes and notes marked. */
export function ResumeText({
  document: doc,
  evidence = [],
  focus = null,
  className = "",
}: {
  document: NotedDocument;
  evidence?: Span[];
  /** Id of the quote being pointed at. */
  focus?: string | null;
  className?: string;
}) {
  const marks: TextMarks = {
    evidence,
    hidden: doc.hiddenText?.spans ?? [],
    instructions: doc.instructionLines ?? [],
  };
  const notes = new Set(
    [...(marks.hidden ?? []), ...(marks.instructions ?? [])].map((s) => s.start),
  );
  return (
    <pre
      role="region"
      className={`overflow-auto whitespace-pre-wrap break-words rounded-xl p-3 font-mono text-xs leading-5 ${className}`}
      style={{ background: "var(--hl-ink-2)", color: "var(--color-fg)" }}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: WCAG scrollable regions must be keyboard-focusable (axe-verified)
      tabIndex={0}
      aria-label="Extracted resume text, scrollable"
    >
      {splitText(doc.rawText, marks).map((part) => {
        const quote = part.evidence ? `ev-${part.evidence.start}-${part.evidence.end}` : null;
        const pointed = quote !== null && focus === quote;
        const id = part.evidence?.opens && quote ? quote : undefined;
        const text = quote ? (
          <mark
            id={id}
            style={{
              background: pointed
                ? "var(--hl-accent)"
                : "color-mix(in oklab, var(--hl-accent) 24%, transparent)",
              color: pointed ? "var(--hl-ink)" : "inherit",
              borderRadius: 3,
              transition: "background 0.25s var(--ease-spring, ease)",
            }}
          >
            {part.text}
          </mark>
        ) : (
          part.text
        );
        if (!part.hidden && !part.instruction) return <span key={part.start}>{text}</span>;
        return (
          <mark
            key={part.start}
            id={notes.has(part.start) ? noteId(part.start) : undefined}
            title={
              part.hidden
                ? "A reader of the file can’t see this"
                : "Reads like an instruction to the AI"
            }
            style={{
              background: "color-mix(in oklab, var(--hl-warn) 14%, transparent)",
              color: "inherit",
              borderBottom: "1px dashed var(--hl-warn)",
            }}
          >
            {text}
          </mark>
        );
      })}
    </pre>
  );
}
