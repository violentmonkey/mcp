import { describe, expect, it } from 'vitest';
import { formatChangedLines } from '../src/source-changes';
import { planEdits, type LiteralEdit } from '../src/source-edit';
import { SourceText } from '../src/source-text';

function preview(code: string, edits: LiteralEdit[], budget?: number) {
  const before = new SourceText(code);
  const plan = planEdits(before, edits);
  const after = new SourceText(plan.code);
  const text = formatChangedLines(before, after, plan.edits, budget);
  for (const match of text.matchAll(/^(\d+) \| (.*)$/gm)) {
    if (!text.includes('truncated: true')) expect(match[2]).toBe(after.line(+match[1]!));
  }
  return text;
}

describe('changed-line previews', () => {
  it('returns full final lines for inline edits and merges multiple edits on one line', () => {
    const text = preview('const x = 1; const y = 2;\n', [{ old: '1', new: '10' }, { old: '2', new: '20' }]);
    expect(text).toContain('1 | const x = 10; const y = 20;');
    expect(text.match(/^1 \| /gm)).toHaveLength(1);
  });

  it('accounts for earlier inserted lines even when edits arrive out of order', () => {
    const text = preview('a\nb\nc\nd\n', [{ old: 'd', new: 'D' }, { old: 'b\n', new: 'B1\nB2\n' }]);
    expect(text).toContain('2 | B1\n3 | B2\n...\n5 | D');
    expect(text).not.toContain('4 | c');
  });

  it('does not include the untouched following line after complete-line replacement', () => {
    const text = preview('a\nb\nc\n', [{ old: 'b\n', new: 'B1\nB2\n' }]);
    expect(text).toContain('2 | B1\n3 | B2');
    expect(text).not.toContain('4 | c');
  });

  it('includes the moved suffix when an inline replacement splits a line', () => {
    expect(preview('abcd', [{ old: 'ab', new: 'x\n' }])).toContain('1 | x\n2 | cd');
    expect(preview('abcd', [{ old: 'b', new: 'B1\nB2' }])).toContain('1 | aB1\n2 | B2cd');
  });

  it('shows the joined final line when a line break is removed', () => {
    expect(preview('a\nb', [{ old: '\n', new: '' }])).toContain('1 | ab');
  });

  it('provides deletion anchors at the next line, EOF and empty source', () => {
    const middle = preview('a\nb\nc\n', [{ old: 'b\n', new: '' }]);
    expect(middle).toContain('deletions include nearby context');
    expect(middle).toContain('2 | c');
    expect(preview('a\nb\n', [{ old: 'b\n', new: '' }])).toContain('1 | a');
    expect(preview('a', [{ old: 'a', new: '' }])).toMatch(/\n1 \| $/);
  });

  it('reports final line numbers for expanded replaceAll edits', () => {
    expect(preview('x\nkeep\nx\n', [{ old: 'x', new: 'Y\nZ', replaceAll: true }]))
      .toContain('1 | Y\n2 | Z\n...\n4 | Y\n5 | Z');
  });

  it('omits unchanged edit entries and explicitly reports text no-ops', () => {
    const text = preview('a\nb\nc\n', [{ old: 'a', new: 'a' }, { old: 'c', new: 'C' }]);
    expect(text).toContain('3 | C');
    expect(text).not.toContain('1 | a');
    expect(preview('a\r\nb', [{ old: 'b', new: 'b' }])).toBe('Changed lines: none (text unchanged after LF normalization).');
  });

  it('numbers LF-normalized Unicode and trailing blank lines', () => {
    expect(preview('a\r\nb\r\nc', [{ old: 'b', new: '😀\r\n\r\n' }]))
      .toContain('2 | 😀\n3 | \n4 | ');
  });

  it('supports insertion into the empty display line for scripts_replace_lines', () => {
    const before = new SourceText('');
    const edit = before.lineEdit({ startLine: 1, endLine: 1 }, 'first\nsecond\n');
    const after = new SourceText(before.replace([edit]));
    expect(formatChangedLines(before, after, [edit])).toContain('1 | first\n2 | second');
  });

  it('bounds long lines and many rows with an explicit truncation notice', () => {
    const long = preview('x', [{ old: 'x', new: 'a'.repeat(1000) }], 200);
    expect(long.length).toBeLessThanOrEqual(200);
    expect(long).toContain('1 | a');
    expect(long).toContain('Changed lines truncated: true');
    const many = preview('x', [{ old: 'x', new: 'a\n'.repeat(1000) }], 200);
    expect(many.length).toBeLessThanOrEqual(200);
    expect(many).toContain('1 | a\n2 | a');
    expect(many).toContain('Changed lines truncated: true');
  });
});