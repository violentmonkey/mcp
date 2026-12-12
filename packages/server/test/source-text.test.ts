import { describe, expect, it } from 'vitest';
import { SourceText } from '../src/source-text';
import { SourceSearch } from '../src/source-search';

describe('LF-normalized source indexing', () => {
  it('normalizes mixed line endings while preserving BOM and Unicode without a phantom EOF line', () => {
    const source = new SourceText('\ufeff中文\r\n😀\rx\n');
    expect(source.code).toBe('\ufeff中文\n😀\nx\n');
    expect(source.lineCount).toBe(3);
    expect(source.numbered({ startLine: 2, endLine: 2 })).toBe('2 | 😀');
    expect(source.position(6)).toEqual({ line: 2, column: 2 });
    expect(source.replace([{ start: 4, end: 6, content: 'ok' }])).toBe('\ufeff中文\nok\nx\n');
  });

  it('normalizes line-range input and preserves its existing terminal newline convention', () => {
    const source = new SourceText('a\r\nb\r\nc');
    expect(source.replace([source.lineEdit({ startLine: 2, endLine: 2 }, 'B1\r\nB2')]))
      .toBe('a\nB1\nB2\nc');
    expect(source.replace([source.lineEdit({ startLine: 3, endLine: 3 }, 'C')])).toBe('a\nb\nC');
    expect(source.replace([source.lineEdit({ startLine: 3, endLine: 3 }, 'C\r\n')])).toBe('a\nb\nC\n');
  });

  it('rejects invalid ranges and preserves original coordinates for a whole batch', () => {
    const source = new SourceText('a\nb\nc');
    for (const range of [
      { startLine: 0, endLine: 1 }, { startLine: 2, endLine: 1 },
      { startLine: 1, endLine: 4 }, { startLine: 1.5, endLine: 2 },
    ]) expect(() => source.range(range)).toThrow(/Invalid line range/);
    expect(source.replace([
      { start: 4, end: 5, content: 'CCC' }, { start: 0, end: 1, content: 'AAA' },
    ])).toBe('AAA\nb\nCCC');
    expect(() => source.replace([
      { start: 0, end: 3, content: '' }, { start: 2, end: 4, content: '' },
    ])).toThrow(/overlap/);
    expect(() => source.replace([
      { start: 0, end: 0, content: 'a' }, { start: 0, end: 0, content: 'b' },
    ])).toThrow(/insertion/);
    expect(source.code).toBe('a\nb\nc');
  });

  it('does not collapse distinct lone surrogates into one revision', () => {
    expect(new SourceText('\ud800').revision).not.toBe(new SourceText('\ud801').revision);
    expect(new SourceText('x\n').code).toBe(new SourceText('x\r\n').code);
    expect(new SourceText('x\n').revision).not.toBe(new SourceText('x\r\n').revision);
    expect(new SourceText('').lineCount).toBe(1);
  });

  it('rejects excessive output instead of silently trimming source', () => {
    const source = new SourceText('x'.repeat(100_001));
    expect(() => source.numbered({ startLine: 1, endLine: 1 })).toThrow(/Source has 1 lines; read a smaller range/);
  });
});

describe('isolated source search', () => {
  it('returns captures, offsets, literal matches and explicit result truncation', async () => {
    const search = new SourceSearch();
    try {
      expect(await search.run('ab Ab ab', { pattern: '(a)b', flags: 'i', maxResults: 2 })).toEqual({
        matches: [
          { index: 0, end: 2, match: 'ab', groups: ['a'] },
          { index: 3, end: 5, match: 'Ab', groups: ['A'] },
        ], truncated: true,
      });
      expect((await search.run('x.y xay', { pattern: 'x.y', literal: true })).matches).toHaveLength(1);
      expect((await search.run('A\nb', { pattern: '/^b/m' })).matches[0]?.index).toBe(2);
      expect((await search.run('a', { pattern: 'a', maxResults: 0 })).truncated).toBe(true);
    } finally { await search.close(); }
  });

  it('does not charge discarded lookahead text and bounds empty capture structure', async () => {
    const search = new SourceSearch();
    try {
      const code = 'a' + 'b'.repeat(100_001);
      expect(await search.run(code, { pattern: 'a|b+', maxResults: 1 })).toMatchObject({
        matches: [{ match: 'a' }], truncated: true,
      });
      expect(await search.run(code, { pattern: 'b+', maxResults: 0 })).toEqual({ matches: [], truncated: true });
      const captures = await search.run('x'.repeat(1000), { pattern: '()'.repeat(2000), maxResults: 1000 });
      expect(captures.truncated).toBe(true);
      expect(captures.matches.length).toBeGreaterThan(0);
      await expect(search.run(code, { pattern: 'b+' })).rejects.toThrow(/output budget/);
    } finally { await search.close(); }
  });

  it('advances empty Unicode matches without looping or splitting a surrogate pair', async () => {
    const search = new SourceSearch();
    try {
      const result = await search.run('😀', { pattern: '(?:)', flags: 'u' });
      expect(result.matches.map(m => m.index)).toEqual([0, 2]);
      await expect(search.run('x', { pattern: '[' })).rejects.toThrow();
      await expect(search.run('x', { pattern: '.', flags: 'ii' })).rejects.toThrow(/Flags/);
    } finally { await search.close(); }
  });

  it('matches literal braces', async () => {
    const search = new SourceSearch();
    try {
      const { matches } = await search.run('aa\na{2}', { pattern: 'a{2}', literal: true });
      expect(matches.map(m => m.match)).toEqual(['a{2}']);
      expect((await search.run('if (x) {', { pattern: 'if (x) {', literal: true, flags: 'u' })).matches).toHaveLength(1);
    } finally { await search.close(); }
  });

  describe('slow patterns', () => {
    const code = 'a'.repeat(100_000) + '!';
    const slow = { pattern: '(a+)+$' };

    it('stops at the deadline', async () => {
      const search = new SourceSearch(300);
      try {
        await expect(search.run(code, slow)).rejects.toThrow(/timed out after 0.3 s/);
      } finally { await search.close(); }
    });

    it('frees its slot when cancelled', async () => {
      const search = new SourceSearch();
      const controller = new AbortController();
      try {
        const pending = Array.from({ length: 4 }, () => search.run(code, slow, controller.signal));
        const settled = Promise.allSettled(pending);
        await expect(search.run('ok', { pattern: 'ok' })).rejects.toThrow(/Too many concurrent/);
        controller.abort();
        for (const result of await settled) {
          expect(result).toMatchObject({ status: 'rejected', reason: { message: 'Search was cancelled.' } });
        }
        expect((await search.run('ok', { pattern: 'ok' })).matches).toHaveLength(1);
      } finally { await search.close(); }
    });

    it('stops when the search session closes', async () => {
      const search = new SourceSearch();
      const pending = expect(search.run(code, slow)).rejects.toThrow(/stopped before returning/);
      await search.close();
      await pending;
      await expect(search.run('ok', { pattern: 'ok' })).rejects.toThrow(/session is closed/);
    });
  });
});
