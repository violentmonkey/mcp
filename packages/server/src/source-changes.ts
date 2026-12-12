import { MAX_OUTPUT_LENGTH, SourceText, type LineRange, type SourceEdit } from './source-text';

/** Number affected final lines without diffing or re-reading the saved script. */
export function formatChangedLines(
  before: SourceText,
  after: SourceText,
  edits: SourceEdit[],
  budget = MAX_OUTPUT_LENGTH,
) {
  if (before.code === after.code) return 'Changed lines: none (text unchanged after LF normalization).';
  const ranges: LineRange[] = [];
  let delta = 0;
  for (const edit of [...edits].sort((a, b) => a.start - b.start || a.end - b.end)) {
    const start = edit.start + delta;
    const end = start + edit.content.length;
    delta += edit.content.length - (edit.end - edit.start);
    if (before.code.slice(edit.start, edit.end) === edit.content) continue;
    const first = after.position(start).line;
    const lastPosition = after.position(end);
    // A complete-line replacement does not also change the next untouched line.
    const nextUntouchedLine = end > start && end < after.code.length
      && lastPosition.column === 0 && before.position(edit.end).column === 0;
    const last = Math.max(first, lastPosition.line - (nextUntouchedLine ? 1 : 0));
    const previous = ranges[ranges.length - 1];
    if (previous && first <= previous.endLine + 1) previous.endLine = Math.max(previous.endLine, last);
    else ranges.push({ startLine: first, endLine: last });
  }

  const header = 'Changed lines (new line numbers; deletions include nearby context):\n';
  const truncated = '\nChanged lines truncated: true';
  const rows: string[] = [];
  let remaining = Math.max(0, budget - header.length - truncated.length);
  for (const range of ranges) {
    if (rows.length) {
      if (remaining < 4) return header + rows.join('\n') + truncated;
      rows.push('...');
      remaining -= 4;
    }
    for (let line = range.startLine; line <= range.endLine; line++) {
      const prefix = `${line} | `;
      const { start, end } = after.range({ startLine: line, endLine: line });
      const available = remaining - (rows.length ? 1 : 0);
      const length = prefix.length + end - start;
      if (length > available) {
        if (available >= prefix.length) rows.push(prefix + after.code.slice(start, start + available - prefix.length));
        return header + rows.join('\n') + truncated;
      }
      rows.push(prefix + after.code.slice(start, end));
      remaining -= length + (rows.length > 1 ? 1 : 0);
    }
  }
  return header + rows.join('\n');
}