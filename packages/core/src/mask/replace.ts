/**
 * Overwrite ranges of a text with one character each, keeping line breaks
 * and the length. Ranges count UTF-16 units, as every offset here does:
 * regex matches, `slice` and the evidence spans.
 */
export function replaceRanges(
  text: string,
  ranges: ReadonlyArray<{ start: number; end: number }>,
  fill: string,
): string {
  if (ranges.length === 0) return text;
  const units = text.split("");
  for (const range of ranges) {
    const end = Math.min(range.end, units.length);
    for (let i = Math.max(0, range.start); i < end; i += 1) {
      if (units[i] !== "\n" && units[i] !== "\r") units[i] = fill;
    }
  }
  return units.join("");
}
