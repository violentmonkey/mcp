import { createHash } from 'node:crypto';
import { ToolCallError, ErrorCode } from '@violentmonkey/mcp-protocol';

export const MAX_SOURCE_LENGTH = 8_000_000;
export const MAX_OUTPUT_LENGTH = 100_000;

export function invalid(message: string): never {
  throw new ToolCallError(ErrorCode.InvalidParams, message);
}

export function conflict(message: string): never {
  throw new ToolCallError(409, message);
}

export interface LineRange {
  startLine: number;
  endLine: number;
}

export interface SourceEdit {
  start: number;
  end: number;
  content: string;
}

export function normalizeLineBreaks(text: string) {
  return text.replace(/\r\n?/g, '\n');
}

/** Offsets refer to LF-normalized UTF-16 text; the revision identifies the raw installed input. */
export class SourceText {
  readonly code: string;
  readonly revision: string;
  readonly starts: number[] = [0];
  readonly ends: number[] = [];

  constructor(code: string) {
    if (code.length > MAX_SOURCE_LENGTH) invalid(`Source exceeds ${MAX_SOURCE_LENGTH} UTF-16 units.`);
    // Keep the raw-source witness: normalization must not hide concurrent newline-only changes.
    this.revision = createHash('sha256').update(code, 'utf16le').digest('hex');
    code = normalizeLineBreaks(code);
    this.code = code;
    const newline = /\n/g;
    let match: RegExpExecArray | null;
    while ((match = newline.exec(code))) {
      this.ends.push(match.index);
      if (newline.lastIndex < code.length) this.starts.push(newline.lastIndex);
    }
    if (this.ends.length < this.starts.length) this.ends.push(code.length);
  }

  get lineCount() {
    return this.starts.length;
  }

  range({ startLine: start, endLine: end }: LineRange) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
      || start < 1 || end < start || end > this.lineCount) {
      invalid(`Invalid line range ${start}-${end}; source has ${this.lineCount} lines.`);
    }
    return { start: this.starts[start - 1]!, end: this.ends[end - 1]! };
  }

  interval(range: LineRange) {
    const { start } = this.range(range);
    return { start, end: this.starts[range.endLine] ?? this.code.length };
  }

  lineEdit(range: LineRange, content: string): SourceEdit {
    const { start, end } = this.interval(range);
    const old = this.code.slice(start, end);
    let replacement = normalizeLineBreaks(content);
    if (replacement && old.endsWith('\n') && !replacement.endsWith('\n')) replacement += '\n';
    return { start, end, content: replacement };
  }

  line(line: number) {
    const range = this.range({ startLine: line, endLine: line });
    return this.code.slice(range.start, range.end);
  }

  /** O(log L) offset lookup; repeated source prefixes are not rescanned. */
  position(offset: number) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > this.code.length) {
      invalid('Invalid source offset.');
    }
    let lo = 0;
    let hi = this.starts.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.starts[mid]! <= offset) lo = mid;
      else hi = mid;
    }
    return { line: lo + 1, column: offset - this.starts[lo]! };
  }

  numbered(range: LineRange) {
    this.range(range);
    const rows: string[] = [];
    let length = 0;
    for (let line = range.startLine; line <= range.endLine; line++) {
      const row = `${line} | ${this.line(line)}`;
      length += row.length + 1;
      if (length > MAX_OUTPUT_LENGTH) {
        invalid(`Requested output is too large. Source has ${this.lineCount} lines; read a smaller range.`);
      }
      rows.push(row);
    }
    return rows.join('\n');
  }

  /** Validate every original-coordinate edit before building one new source string. */
  replace(edits: SourceEdit[]) {
    const sorted = [...edits].sort((a, b) => a.start - b.start || a.end - b.end);
    let previous: SourceEdit | undefined;
    let length = this.code.length;
    for (const edit of sorted) {
      if (!Number.isSafeInteger(edit.start) || !Number.isSafeInteger(edit.end)
        || edit.start < 0 || edit.end < edit.start || edit.end > this.code.length) {
        invalid('Invalid replacement offsets.');
      }
      if (previous && (edit.start < previous.end || edit.start === previous.start)) {
        invalid('Replacement blocks overlap or share an insertion point.');
      }
      previous = edit;
      length += edit.content.length - (edit.end - edit.start);
    }
    if (length > MAX_SOURCE_LENGTH) invalid(`Source exceeds ${MAX_SOURCE_LENGTH} UTF-16 units.`);
    const parts: string[] = [];
    let cursor = 0;
    for (const edit of sorted) {
      parts.push(this.code.slice(cursor, edit.start), edit.content);
      cursor = edit.end;
    }
    parts.push(this.code.slice(cursor));
    return parts.join('');
  }
}
