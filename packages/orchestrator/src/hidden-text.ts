import {
  documentText,
  extractDocument,
  type HiddenText,
  hiddenTextCheck,
  storedHiddenText,
} from "@candidlens/core";
import { type Database, documents } from "@candidlens/db";
import { eq, sql } from "drizzle-orm";

/** File names for the stored types, for formats without a signature. */
const NAME_BY_MIME: Record<string, string> = {
  "text/plain": "resume.txt",
  "text/markdown": "resume.md",
};

/**
 * The parts of a stored resume that a reader can't see. The check runs at
 * upload; a resume from before it is checked here, from its stored file,
 * and the result is saved for the next time.
 *
 * A resume that can't be checked is still scored: a problem with this must
 * not cost a candidate their score.
 */
export async function hiddenTextOf(
  db: Database,
  doc: { documentId: string; rawText: string; layoutMeta: Record<string, unknown> | null },
): Promise<HiddenText[]> {
  const stored = storedHiddenText(doc.layoutMeta);
  if (stored) return stored.spans;

  const check = await checkStoredFile(db, doc);
  try {
    await db
      .update(documents)
      .set({
        layoutMeta: sql`coalesce(${documents.layoutMeta}, '{}'::jsonb) || ${JSON.stringify({ hiddenText: check })}::jsonb`,
      })
      .where(eq(documents.id, doc.documentId));
  } catch {
    // Not saved: the next run checks again.
  }
  return check.spans;
}

async function checkStoredFile(db: Database, doc: { documentId: string; rawText: string }) {
  try {
    const [file] = await db
      .select({ bytes: documents.fileBytes, mime: documents.fileMime })
      .from(documents)
      .where(eq(documents.id, doc.documentId))
      .limit(1);
    if (!file?.bytes) return hiddenTextCheck([], false);
    const bytes = new Uint8Array(Buffer.from(file.bytes, "base64"));
    const extracted = await extractDocument(bytes, NAME_BY_MIME[file.mime ?? ""] ?? "resume");
    const { text, hiddenText } = documentText(extracted);
    // The positions only fit the stored text if it reads the same today.
    if (text !== doc.rawText) return hiddenTextCheck([], false);
    return hiddenTextCheck(hiddenText, extracted.hiddenTextChecked);
  } catch {
    return hiddenTextCheck([], false);
  }
}
