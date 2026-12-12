import { Worker } from 'node:worker_threads';
import { describe, expect, it } from 'vitest';
import { SourceText } from '../src/source-text';
import { SourceSearch, regexWorkerProgram, type SearchResult } from '../src/source-search';

describe('LF-normalized source indexing', () => {
  it('normalizes mixed line endings while preserving BOM and Unicode without a phantom EOF line', () => {
    const source = new SourceText('\ufeff中文\r\n😀\rx\n');
    expect(source.code).toBe('\ufeff中文\n😀\nx\n');
    expect(source.lineCount).toBe(3);
    expect(source.numbered({ start_line: 2, end_line: 2 })).toBe('2 | 😀');
    expect(source.position(6)).toEqual({ line: 2, column: 2 });
    expect(source.replace([{ start: 4, end: 6, content: 'ok' }])).toBe('\ufeff中文\nok\nx\n');
  });

  it('normalizes line-range input and preserves its existing terminal newline convention', () => {
    const source = new SourceText('a\r\nb\r\nc');
    expect(source.replace([source.lineEdit({ start_line: 2, end_line: 2 }, 'B1\r\nB2')]))
      .toBe('a\nB1\nB2\nc');
    expect(source.replace([source.lineEdit({ start_line: 3, end_line: 3 }, 'C')])).toBe('a\nb\nC');
    expect(source.replace([source.lineEdit({ start_line: 3, end_line: 3 }, 'C\r\n')])).toBe('a\nb\nC\n');
  });

  it('rejects invalid ranges and preserves original coordinates for a whole batch', () => {
    const source = new SourceText('a\nb\nc');
    for (const range of [
      { start_line: 0, end_line: 1 }, { start_line: 2, end_line: 1 },
      { start_line: 1, end_line: 4 }, { start_line: 1.5, end_line: 2 },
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
    expect(() => source.numbered({ start_line: 1, end_line: 1 })).toThrow(/smaller line range/);
  });
});

describe('isolated source search', () => {
  it('supports inherited CommonJS and ES-module evaluation without dropping parent CLI flags', async () => {
    for (const execArgv of [[], ['--input-type=module']]) {
      const worker = new Worker(regexWorkerProgram, {
        eval: true, execArgv,
        workerData: { code: 'ok', pattern: 'ok', limit: 1, budget: 1000 },
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const result = await new Promise<SearchResult>((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('Worker mode test timed out.')), 2000);
          worker.once('message', resolve);
          worker.once('error', reject);
        });
        expect(result).toEqual({
          matches: [{ index: 0, end: 2, match: 'ok', groups: [] }], truncated: false,
        });
      } finally {
        clearTimeout(timer);
        await worker.terminate();
      }
    }
  });
  it('returns captures, offsets, literal matches and explicit result truncation', async () => {
    const search = new SourceSearch();
    try {
      expect(await search.run('ab Ab ab', { pattern: '(a)b', flags: 'i', max_results: 2 })).toEqual({
        matches: [
          { index: 0, end: 2, match: 'ab', groups: ['a'] },
          { index: 3, end: 5, match: 'Ab', groups: ['A'] },
        ], truncated: true,
      });
      expect((await search.run('x.y xay', { pattern: 'x.y', literal: true })).matches).toHaveLength(1);
      expect((await search.run('A\nb', { pattern: '/^b/m' })).matches[0]?.index).toBe(2);
      expect((await search.run('a', { pattern: 'a', max_results: 0 })).truncated).toBe(true);
    } finally { await search.close(); }
  });

  it('does not charge discarded lookahead text and bounds empty capture structure', async () => {
    const search = new SourceSearch();
    try {
      const code = 'a' + 'b'.repeat(100_001);
      expect(await search.run(code, { pattern: 'a|b+', max_results: 1 })).toMatchObject({
        matches: [{ match: 'a' }], truncated: true,
      });
      expect(await search.run(code, { pattern: 'b+', max_results: 0 })).toEqual({ matches: [], truncated: true });
      await expect(search.run('x'.repeat(1000), { pattern: '()'.repeat(2000), max_results: 1000 }))
        .rejects.toThrow(/output budget/);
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

  it('has no execution deadline and terminates active workers when closed', async () => {
    const search = new SourceSearch();
    let settled = false;
    const pending = search.run('a'.repeat(100_000) + '!', { pattern: '(a+)+$' }).then(
      () => { settled = true; return 'Unexpected completion'; },
      error => { settled = true; return String(error.message); },
    );
    try {
      await new Promise(resolve => setTimeout(resolve, 1200));
      expect(settled).toBe(false);
      expect((await search.run('ok', { pattern: 'ok' })).matches).toHaveLength(1);
    } finally {
      await search.close();
    }
    expect(await pending).toContain('Regex worker stopped before returning a result');
    await expect(search.run('ok', { pattern: 'ok' })).rejects.toThrow(/session is closed/);
  });
});