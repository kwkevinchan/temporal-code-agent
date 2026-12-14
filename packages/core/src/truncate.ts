/**
 * Truncates long text while preserving both the head and tail so conclusions
 * and error details at the end are not lost.
 *
 * Operates on Unicode code points so surrogate pairs (emoji) are never split,
 * and contains no Node built-ins so it is safe inside Temporal workflows.
 */
export function truncateHeadTail(
  text: string,
  maxChars: number,
  options: { headRatio?: number } = {},
): string {
  if (maxChars <= 0) return '';
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;

  const headRatio = options.headRatio ?? 0.4;
  const markerFor = (omitted: number) => `\n... [省略 ${omitted} 字] ...\n`;

  // Converge on the exact omitted count including the marker's own length.
  let omitted = chars.length - maxChars + Array.from(markerFor(chars.length)).length;
  for (let i = 0; i < 4; i++) {
    const markerLen = Array.from(markerFor(omitted)).length;
    const keep = maxChars - markerLen;
    if (keep <= 0) {
      return chars.slice(-maxChars).join('');
    }
    const nextOmitted = chars.length - keep;
    if (nextOmitted === omitted) break;
    omitted = nextOmitted;
  }

  const marker = markerFor(omitted);
  const markerLen = Array.from(marker).length;
  const keep = maxChars - markerLen;
  if (keep <= 0) {
    return chars.slice(-maxChars).join('');
  }
  const headLen = Math.floor(keep * headRatio);
  const tailLen = keep - headLen;
  const head = headLen > 0 ? chars.slice(0, headLen).join('') : '';
  const tail = tailLen > 0 ? chars.slice(chars.length - tailLen).join('') : '';
  return `${head}${marker}${tail}`;
}
