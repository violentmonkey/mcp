import { describe, expect, it } from 'vitest';
import { fixture } from './source-fixture';

describe('source tools over the actual MCP adapter', () => {
  it('returns one numbered text source with runtime identity, not duplicated JSON', async () => {
    const f = await fixture();
    const response = await f.call('scripts_get', { id: 1, startLine: 4, endLine: 5 });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toBeUndefined();
    expect(response.text).toContain('Script ID: 1\nName: Fixture\nEnabled: true\nRevision: ');
    expect(response.text).toContain('Lines: 4-5 of 5\n\n4 | const x = 1;\n5 | const x2 = 2;');
    const tool = (await f.client.listTools()).tools.find(tool => tool.name === 'scripts_get')!;
    expect(tool.outputSchema).toBeUndefined();
    expect((await f.call('scripts_get', { id: 1, startLine: 0 })).isError).toBe(true);
    expect((await f.call('scripts_get', { id: 1, startLine: 99 })).isError).toBe(true);
    expect((await f.call('scripts_get', { id: 1, extra: true })).isError).toBe(true);
  });

  it('advertises direct edits and revision-checked line ranges without an ID tool', async () => {
    const f = await fixture();
    const tools = new Map((await f.client.listTools()).tools.map(tool => [tool.name, tool]));
    expect(tools.has('gen_apply_id')).toBe(false);
    expect((await f.call('gen_apply_id', { id: 1, ranges: [{ startLine: 4, endLine: 4 }] })).isError).toBe(true);
    expect(tools.get('scripts_edit')?.description).toContain('Prefer a single direct call for short edits');
    expect(tools.get('scripts_edit')?.description).toContain('never guess');
    expect(tools.get('scripts_edit')?.description).toContain('expectedRevision');
    expect(tools.get('scripts_edit')?.description).toContain('For long ranges, use scripts_replace_lines');
    expect(tools.get('scripts_replace_lines')?.description).toContain('Requires expectedRevision from scripts_get');
    expect(tools.get('scripts_replace_lines')?.inputSchema.required).toContain('expectedRevision');
    expect(tools.get('scripts_get')?.description).toContain('By default, return the complete source');
    expect(f.writes).toEqual([]);
  });

  it('advertises structured edits only and rejects malformed or legacy edit inputs', async () => {
    const f = await fixture();
    const tool = (await f.client.listTools()).tools.find(tool => tool.name === 'scripts_edit')!;
    expect(Object.keys(tool.inputSchema.properties!)).toEqual(['id', 'expectedRevision', 'edits']);
    expect(tool.inputSchema.required).toEqual(['id', 'expectedRevision', 'edits']);
    expect(tool.description).toContain('Apply structured edits');
    expect(tool.description).toContain('new is literal');
    expect(tool.description).toContain('not earlier replacement results');
    const read = await f.call('scripts_get', { id: 1 });
    const expectedRevision = /Revision: ([a-f0-9]{64})/.exec(read.text)![1]!;
    for (const input of [
      { diff: 'legacy format' },
      { edits: [] },
      { edits: [{ old: '', new: 'x' }] },
      { edits: [{ old: 'const', new: 1 }] },
      { edits: [{ old: 'const' }] },
      { edits: [{ old: 'const', new: 'x', replaceAll: 'true' }] },
      { edits: [{ old: 'const', new: 'x', line: 4 }] },
      { edits: Array.from({ length: 101 }, () => ({ old: 'const', new: 'x' })) },
    ]) {
      expect((await f.call('scripts_edit', { id: 1, expectedRevision, ...input })).isError).toBe(true);
    }
    expect((await f.call('scripts_edit', {
      id: 1, edits: [{ old: 'const x = 1;', new: 'new' }],
    })).isError).toBe(true);
    expect(f.writes).toEqual([]);
  });

  it('reads and searches LF-normalized text while retaining a raw-source revision', async () => {
    const f = await fixture({ code: 'a\r\nb\r\nc\r\n' });
    const raw = f.code;
    const read = await f.call('scripts_get', { id: 1 });
    expect(read.text).toContain('1 | a\n2 | b\n3 | c');
    expect(read.text).not.toContain('\r');
    expect(f.code).toBe(raw);
    const found = await f.call('scripts_search', { id: 1, pattern: 'a\\nb' });
    expect(found.isError).not.toBe(true);
    expect(found.text).toContain('Match: 1:0-2:1');
    expect(found.text).toContain('Text: "a\\nb"');
    expect(found.text).not.toContain('\r');
    f.code = 'a\nb\nc\n';
    const normalizedRead = await f.call('scripts_get', { id: 1 });
    const revision = (text: string) => /Revision: ([a-f0-9]{64})/.exec(text)![1]!;
    expect(revision(normalizedRead.text)).not.toBe(revision(read.text));
    expect(f.writes).toEqual([]);
  });

  it('defaults to complete source and retains optional focused line ranges', async () => {
    const f = await fixture({ code: Array.from({ length: 1000 }, (_, i) => `line${i + 1}`).join('\n') });
    const first = await f.call('scripts_get', { id: 1 });
    expect(first.isError).not.toBe(true);
    expect(first.text).toContain('Lines: 1-1000 of 1000');
    expect(first.text).toContain('201 | line201');
    expect(first.text).toContain('1000 | line1000');
    expect((await f.call('scripts_get', { id: 1, startLine: 2, endLine: 3 })).text)
      .toContain('Lines: 2-3 of 1000\n\n2 | line2\n3 | line3');
    expect((await f.call('scripts_get', { id: 1, startLine: 999 })).text)
      .toContain('999 | line999\n1000 | line1000');
  });

  it('returns match locations in original coordinates and preserves capture values', async () => {
    const f = await fixture({ code: 'prefix\n😀 a1 a2\r\nlast\n' });
    const response = await f.call('scripts_search', { id: 1, pattern: '(a)(\\d)', maxResults: 1 });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toBeUndefined();
    expect(response.text).toContain('Match: 2:3-2:5');
    expect(response.text).toContain('Captures: ["a","1"]');
    expect(response.text).toContain('Truncated: true');
    expect(f.writes).toEqual([]);
  });

  it('returns the matches that fit and skips lines that are too long', async () => {
    const long = 'x;'.repeat(60_000);
    const f = await fixture({ code: `needle 1\n${long}needle 2\nneedle 3\n` });
    const response = await f.call('scripts_search', { id: 1, pattern: 'needle \\d' });
    expect(response.text).toContain('Matches returned: 3\nTruncated: false');
    expect(response.text).toContain(`Match: 2:${long.length}-2:${long.length + 8}`);
    expect(response.text).toContain('(lines omitted: too long)');
    expect(response.text).toContain('3 | needle 3');

    const many = await fixture({ code: ('x'.repeat(500) + '\n').repeat(1000) });
    const partial = await many.call('scripts_search', { id: 1, pattern: '^x', flags: 'm', maxResults: 1000 });
    expect(partial.isError).not.toBe(true);
    expect(partial.text).toContain('Truncated: true');
    expect(partial.text.length).toBeLessThanOrEqual(100_000);
    expect(Number(/Matches returned: (\d+)/.exec(partial.text)![1])).toBe(partial.text.match(/^Match: /gm)!.length);
  });

  it('searches complete source with context clamped to its boundaries', async () => {
    const f = await fixture({ code: 'hit first\nmiddle\nhit last\n' });
    const response = await f.call('scripts_search', {
      id: 1, pattern: '^hit.*$', flags: 'm', contextBefore: 20, contextAfter: 20,
    });
    expect(response.isError).not.toBe(true);
    expect(response.text).toContain('Matches returned: 2\nTruncated: false');
    expect(response.text).toContain('Match: 1:0-1:9');
    expect(response.text).toContain('Match: 3:0-3:8');
    expect(response.text).toContain('1 | hit first\n2 | middle\n3 | hit last');
    expect(f.writes).toEqual([]);
  });

  it('omits removed search inputs from the advertised schema and rejects them', async () => {
    const f = await fixture();
    const tool = (await f.client.listTools()).tools.find(tool => tool.name === 'scripts_search')!;
    expect(Object.keys(tool.inputSchema.properties!)).toEqual([
      'id', 'pattern', 'flags', 'literal', 'contextBefore', 'contextAfter', 'maxResults',
    ]);
    expect(tool.description).toContain('Search the complete source');
    for (const key of ['startLine', 'endLine', 'timeoutMs']) {
      expect((await f.call('scripts_search', { id: 1, pattern: '.', [key]: 1 })).isError).toBe(true);
    }
    expect(f.writes).toEqual([]);
  });

  it('requires a source revision for long line-range edits', async () => {
    const code = Array.from({ length: 500 }, (_, i) => `line${i + 1}`).join('\n');
    const f = await fixture({ code });
    const read = await f.call('scripts_get', { id: 1, startLine: 100, endLine: 400 });
    const blocks = [{ startLine: 100, endLine: 400, content: 'replacement' }];
    expect((await f.call('scripts_replace_lines', { id: 1, blocks })).isError).toBe(true);
    expect(f.writes).toEqual([]);
    const expectedRevision = /Revision: ([a-f0-9]{64})/.exec(read.text)![1]!;
    const result = await f.call('scripts_replace_lines', { id: 1, expectedRevision, blocks });
    expect(result.isError).not.toBe(true);
    expect(f.code).toBe(code.split('\n').slice(0, 99).join('\n') + '\nreplacement\n' +
      code.split('\n').slice(400).join('\n'));
    expect(f.writes).toHaveLength(1);
  });

  it('does not enable derived tools when scripts_get is unsupported', async () => {
    const f = await fixture();
    f.connectExtension(['scripts_write']);
    const names = (await f.client.listTools()).tools.map(tool => tool.name);
    expect(names).not.toContain('scripts_edit');
    expect(names).not.toContain('scripts_replace_lines');
    expect(names).not.toContain('scripts_search');
    expect((await f.call('scripts_search', { id: 1, pattern: '.' })).isError).toBe(true);
  });

  it('keeps discovery available in read-only mode without source mutations', async () => {
    const f = await fixture({ readonly: true });
    const names = (await f.client.listTools()).tools.map(tool => tool.name);
    expect(names).toContain('scripts_get');
    expect(names).toContain('scripts_search');
    expect(names).not.toContain('scripts_write');
    expect(names).not.toContain('scripts_edit');
    expect(names).not.toContain('scripts_replace_lines');
    expect((await f.call('scripts_replace_lines', { id: 1, expectedRevision: 'a'.repeat(64), blocks: [
      { startLine: 1, endLine: 1, content: 'x' },
    ] })).isError).toBe(true);
    expect(f.writes).toEqual([]);
  });
});
