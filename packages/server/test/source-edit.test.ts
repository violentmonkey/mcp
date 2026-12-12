import { describe, expect, it } from 'vitest';
import { MAX_REPLACEMENTS, planEdits } from '../src/source-edit';
import { MAX_SOURCE_LENGTH, SourceText } from '../src/source-text';

describe('exact substring edits', () => {
  it('distinguishes added blank lines, blank replacements and deletion for LF and CRLF', () => {
    for (const eol of ['\n', '\r\n', '\r']) {
      const source = new SourceText(`a${eol}b${eol}c${eol}`);
      for (const [old, replacement, expected] of [
        ['b', `b${eol}`, 'a\nb\n\nc\n'],
        ['b', '', 'a\n\nc\n'],
        [`b${eol}`, `b${eol}${eol}`, 'a\nb\n\nc\n'],
        [`b${eol}`, eol, 'a\n\nc\n'],
        [`b${eol}`, '', 'a\nc\n'],
        [`b${eol}`, `b${eol}${eol}${eol}`, 'a\nb\n\n\nc\n'],
      ]) {
        expect(planEdits(source, [{ old: old!, new: replacement! }]).code).toBe(expected);
      }
    }
  });

  it('normalizes source and edit line breaks without changing blank-line counts or EOF presence', () => {
    expect(planEdits(new SourceText('a\r\nb\r\nc'), [{ old: 'b\r\n', new: 'B\n\n' }]).code).toBe('a\nB\n\nc');
    for (const [replacement, expected] of [
      ['', ''], ['y', 'y'], ['y\n', 'y\n'], ['y\r\n', 'y\n'],
      ['y\n\n', 'y\n\n'], ['\n', '\n'], ['\r', '\n'],
    ]) {
      expect(planEdits(new SourceText('x'), [{ old: 'x', new: replacement! }]).code).toBe(expected);
    }
    expect(planEdits(new SourceText('x\n'), [{ old: 'x\n', new: 'y' }]).code).toBe('y');
    expect(planEdits(new SourceText('x\r'), [{ old: 'x\r', new: 'y\r' }]).code).toBe('y\n');
  });

  it('matches LF old across CRLF source and never introduces mixed line endings', () => {
    const source = new SourceText('a\r\nb\r\nc\r\n');
    expect(planEdits(source, [{ old: 'a\nb', new: 'A\r\nB' }]).code).toBe('A\nB\nc\n');
    expect(planEdits(source, [{ old: 'b', new: 'b1\nb2' }]).code).toBe('a\nb1\nb2\nc\n');
    expect(planEdits(source, [{ old: 'a\r\nb', new: 'A\rB' }]).code).toBe('A\nB\nc\n');
    const duplicates = new SourceText('a\r\na\n');
    expect(() => planEdits(duplicates, [{ old: 'a\r\n', new: 'x' }])).toThrow(/ambiguous/);
    expect(planEdits(duplicates, [{ old: 'a\r\n', new: 'x\r\n', replaceAll: true }]).code).toBe('x\nx\n');
  });

  it('supports edits within a line without whitespace normalization or fuzzy matching', () => {
    const source = new SourceText('const value = 10; // keep\n');
    expect(planEdits(source, [{ old: 'value = 10', new: 'value = 20' }]).code).toBe('const value = 20; // keep\n');
    expect(() => planEdits(source, [{ old: 'value=10', new: 'bad' }])).toThrow(/not found/);
    expect(planEdits(new SourceText('b\r\n'), [{ old: 'b\n', new: 'ok' }]).code).toBe('ok');
    expect(() => planEdits(source, [{ old: '', new: 'bad' }])).toThrow(/must not be empty/);
  });

  it('requires one exact occurrence unless replaceAll is explicitly enabled', () => {
    const source = new SourceText('x x x');
    for (const replaceAll of [undefined, false]) {
      expect(() => planEdits(source, [{ old: 'x', new: 'y', replaceAll }])).toThrow(/ambiguous/);
    }
    expect(planEdits(source, [{ old: 'x', new: 'y', replaceAll: true }]).code).toBe('y y y');
    expect(() => planEdits(source, [{ old: 'missing', new: 'y', replaceAll: true }])).toThrow(/not found/);
    expect(planEdits(source, [{ old: 'x x x', new: 'y' }]).code).toBe('y');
  });

  it('counts overlapping candidates as ambiguous but replaces all left-to-right nonoverlapping matches', () => {
    expect(() => planEdits(new SourceText('aaa'), [{ old: 'aa', new: 'x' }])).toThrow(/ambiguous/);
    expect(planEdits(new SourceText('aaaaa'), [{ old: 'aa', new: 'x', replaceAll: true }]).code).toBe('xxa');
    expect(planEdits(new SourceText('a'), [{ old: 'a', new: 'aa', replaceAll: true }]).code).toBe('aa');
  });

  it('plans every edit against the original source, regardless of input order', () => {
    const source = new SourceText('a b');
    expect(planEdits(source, [{ old: 'b', new: 'c' }, { old: 'a', new: 'b' }]).code).toBe('b c');
    expect(() => planEdits(source, [{ old: 'a', new: 'z' }, { old: 'z', new: 'c' }])).toThrow(/not found/);
    expect(planEdits(new SourceText('ab'), [{ old: 'a', new: 'A' }, { old: 'b', new: 'B' }]).code).toBe('AB');
    expect(source.code).toBe('a b');
  });

  it('rejects overlap, duplicate targets and collisions with expanded replacements', () => {
    const source = new SourceText('abc abc');
    for (const edits of [
      [{ old: 'abc a', new: 'x' }, { old: 'c abc', new: 'y' }],
      [{ old: 'abc a', new: 'x' }, { old: 'abc a', new: 'y' }],
      [{ old: 'a', new: 'x', replaceAll: true }, { old: 'abc a', new: 'y' }],
    ]) expect(() => planEdits(source, edits)).toThrow(/overlap/);
    expect(source.code).toBe('abc abc');
  });

  it('keeps quotes, backslashes, literal newline escapes, replacement tokens and markers literal', () => {
    const old = 'const s = "C:\\\\tmp\\\\n";';
    const replacement = "\"quoted\"\\literal\\n$&$`$'$$\n<<<<<<< SEARCH\n=======\n>>>>>>> REPLACE\n <literal>&lt;";
    const edits = JSON.parse(JSON.stringify([{ old, new: replacement }]));
    expect(planEdits(new SourceText(old + '\n'), edits).code).toBe(replacement + '\n');
    const marker = '[apply_id:token]';
    expect(planEdits(new SourceText(marker), [{ old: marker, new: 'literal' }]).code).toBe('literal');
  });

  it('preserves BOM, Unicode and distinct lone surrogates without extra decoding', () => {
    const source = new SourceText('\ufeff中文😀\ud800\r\nend');
    expect(planEdits(source, [{ old: '中文😀\ud800', new: '替换\ud801' }]).code).toBe('\ufeff替换\ud801\nend');
    expect(() => planEdits(source, [{ old: '中文😀\ud801', new: 'bad' }])).toThrow(/not found/);
  });

  it('handles long repeated prefixes without rescanning every candidate substring', () => {
    const source = new SourceText('a'.repeat(120_000) + 'b');
    expect(planEdits(source, [{ old: 'a'.repeat(60_000) + 'b', new: 'done' }]).code)
      .toBe('a'.repeat(60_000) + 'done');
  });

  it('bounds expanded replacement plans without silently dropping matches', () => {
    expect(planEdits(new SourceText('a'.repeat(MAX_REPLACEMENTS)), [
      { old: 'a', new: '', replaceAll: true },
    ]).code).toBe('');
    expect(() => planEdits(new SourceText('a'.repeat(MAX_REPLACEMENTS + 1)), [
      { old: 'a', new: '', replaceAll: true },
    ])).toThrow(/exceeds 100000 replacements/);
  });

  it('checks final source size before constructing an oversized expansion', () => {
    expect(() => planEdits(new SourceText('a'.repeat(100)), [
      { old: 'a', new: 'x'.repeat(100_000), replaceAll: true },
    ])).toThrow(/Source exceeds/);
    const large = 'x'.repeat(MAX_SOURCE_LENGTH);
    expect(planEdits(new SourceText('ab'), [{ old: 'a', new: large }, { old: 'b', new: '' }]).code).toBe(large);
  });

  it('agrees with direct literal substring semantics on exhaustive small inputs', () => {
    for (let length = 0; length <= 6; length++) {
      for (let bits = 0; bits < 2 ** length; bits++) {
        const text = Array.from({ length }, (_, i) => bits & (1 << i) ? 'a' : 'b').join('');
        const source = new SourceText(text);
        for (const old of ['a', 'b', 'aa', 'ab', 'ba', 'bb', 'aba', '$']) {
          const first = text.indexOf(old);
          const second = first < 0 ? -1 : text.indexOf(old, first + 1);
          if (first < 0 || second >= 0) {
            expect(() => planEdits(source, [{ old, new: '$&\n' }])).toThrow();
          } else {
            expect(planEdits(source, [{ old, new: '$&\n' }]).code)
              .toBe(text.slice(0, first) + '$&\n' + text.slice(first + old.length));
          }
          if (first < 0) {
            expect(() => planEdits(source, [{ old, new: '$&\n', replaceAll: true }])).toThrow(/not found/);
          } else {
            expect(planEdits(source, [{ old, new: '$&\n', replaceAll: true }]).code).toBe(text.split(old).join('$&\n'));
          }
        }
      }
    }
  });
});