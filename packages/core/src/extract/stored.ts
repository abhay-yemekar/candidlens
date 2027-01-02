import { z } from "zod";
import { HIDDEN_TEXT_CHECK_VERSION } from "./hidden.js";
import type { HiddenText } from "./types.js";

/** The hidden text check as saved with a document (`layoutMeta.hiddenText`). */
export interface HiddenTextCheck {
  version: number;
  /** False when some of the file could not be checked. */
  complete: boolean;
  /** Positions in the document's stored text. */
  spans: HiddenText[];
}

const checkSchema = z.object({
  version: z.number(),
  complete: z.boolean(),
  spans: z.array(
    z.object({
      start: z.number().int().nonnegative(),
      end: z.number().int().positive(),
      reason: z.enum(["color", "tiny", "not_shown", "characters"]),
    }),
  ),
});

export function hiddenTextCheck(spans: HiddenText[], complete: boolean): HiddenTextCheck {
  return { version: HIDDEN_TEXT_CHECK_VERSION, complete, spans };
}

/** The saved check; null when there is none, or one from an older version. */
export function storedHiddenText(
  layoutMeta: Record<string, unknown> | null | undefined,
): HiddenTextCheck | null {
  const parsed = checkSchema.safeParse(layoutMeta?.["hiddenText"]);
  return parsed.success && parsed.data.version >= HIDDEN_TEXT_CHECK_VERSION ? parsed.data : null;
}
