import { describe, expect, it } from 'vitest';
import { fixture } from './source-fixture';

describe('source tools over the actual MCP adapter', () => {
  it('returns one numbered text source with runtime identity, not duplicated JSON', async () => {
    const f = await fixture();
    const response = await f.call('scripts_get', { id: 1, start_line: 4, end_line: 5 });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toBeUndefined();
    expect(response.text).toContain('Script ID: 1\nEnabled: true\nRevision: ');
    expect(response.text).toContain('Lines: 4-5 of 5\n\n4 | const x = 1;\n5 | const x2 = 2;');
    const tool = (await f.client.listTools()).tools.find(tool => tool.name === 'scripts_get')!;
    expect(tool.outputSchema).toBeUndefined();
    expect((await f.call('scripts_get', { id: 1, start_line: 0 })).isError).toBe(true);
    expect((await f.call('scripts_get', { id: 1, start_line: 99 })).isError).toBe(true);
    expect((await f.call('scripts_get', { id: 1, extra: true })).isError).toBe(true);
  });

  it('advertises direct edits and revision-checked line ranges without an ID tool', async () => {
    const f = await fixture();
    const tools = new Map((await f.client.listTools()).tools.map(tool => [tool.name, tool]));
    expect(tools.has('gen_apply_id')).toBe(false);
    expect((await f.call('gen_apply_id', { id: 1, ranges: [{ start_line: 4, end_line: 4 }] })).isError).toBe(true);
    expect(tools.get('apply_diff')?.description).toContain('Prefer a single direct call for short edits');
    expect(tools.get('apply_diff')?.description).toContain('never guess');
    expect(tools.get('apply_diff')?.description).toContain('expected_revision');
    expect(tools.get('apply_diff')?.description).toContain('For long ranges, use line_replace');
    expect(tools.get('line_replace')?.description).toContain('Requires expected_revision from scripts_get');
    expect(tools.get('line_replace')?.inputSchema.required).toContain('expected_revision');
    expect(tools.get('scripts_get')?.description).toContain('By default, return the complete source');
    expect(f.writes).toEqual([]);
  });

  it('advertises structured edits only and rejects malformed or legacy edit inputs', async () => {
    const f = await fixture();
    const tool = (await f.client.listTools()).tools.find(tool => tool.name === 'apply_diff')!;
    expect(Object.keys(tool.inputSchema.properties!)).toEqual(['id', 'expected_revision', 'edits']);
    expect(tool.inputSchema.required).toEqual(['id', 'expected_revision', 'edits']);
    expect(tool.description).toContain('Apply structured edits');
    expect(tool.description).toContain('new is literal');
    expect(tool.description).toContain('not earlier replacement results');
    const read = await f.call('scripts_get', { id: 1 });
    const expected_revision = /Revision: ([a-f0-9]{64})/.exec(read.text)![1]!;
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
      expect((await f.call('apply_diff', { id: 1, expected_revision, ...input })).isError).toBe(true);
    }
    expect((await f.call('apply_diff', {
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
    const found = await f.call('regex_search', { id: 1, pattern: 'a\\nb' });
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
    expect((await f.call('scripts_get', { id: 1, start_line: 2, end_line: 3 })).text)
      .toContain('Lines: 2-3 of 1000\n\n2 | line2\n3 | line3');
    expect((await f.call('scripts_get', { id: 1, start_line: 999 })).text)
      .toContain('999 | line999\n1000 | line1000');
  });

  it('returns match locations in original coordinates and preserves capture values', async () => {
    const f = await fixture({ code: 'prefix\n😀 a1 a2\r\nlast\n' });
    const response = await f.call('regex_search', { id: 1, pattern: '(a)(\\d)', max_results: 1 });
    expect(response.isError).not.toBe(true);
    expect(response.structuredContent).toBeUndefined();
    expect(response.text).toContain('Match: 2:3-2:5');
    expect(response.text).toContain('Captures: ["a","1"]');
    expect(response.text).toContain('Truncated: true');
    expect(f.writes).toEqual([]);
  });

  it('searches complete source with context clamped to its boundaries', async () => {
    const f = await fixture({ code: 'hit first\nmiddle\nhit last\n' });
    const response = await f.call('regex_search', {
      id: 1, pattern: '^hit.*$', flags: 'm', context_before: 20, context_after: 20,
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
    const tool = (await f.client.listTools()).tools.find(tool => tool.name === 'regex_search')!;
    expect(Object.keys(tool.inputSchema.properties!)).toEqual([
      'id', 'pattern', 'flags', 'literal', 'context_before', 'context_after', 'max_results',
    ]);
    expect(tool.description).toContain('Search the complete source');
    expect(tool.description).toContain('No execution timeout is imposed');
    for (const key of ['start_line', 'end_line', 'timeout_ms']) {
      expect((await f.call('regex_search', { id: 1, pattern: '.', [key]: 1 })).isError).toBe(true);
    }
    expect(f.writes).toEqual([]);
  });

  it('requires a source revision for long line-range edits', async () => {
    const code = Array.from({ length: 500 }, (_, i) => `line${i + 1}`).join('\n');
    const f = await fixture({ code });
    const read = await f.call('scripts_get', { id: 1, start_line: 100, end_line: 400 });
    const blocks = [{ start_line: 100, end_line: 400, content: 'replacement' }];
    expect((await f.call('line_replace', { id: 1, blocks })).isError).toBe(true);
    expect(f.writes).toEqual([]);
    const expected_revision = /Revision: ([a-f0-9]{64})/.exec(read.text)![1]!;
    const result = await f.call('line_replace', { id: 1, expected_revision, blocks });
    expect(result.isError).not.toBe(true);
    expect(f.code).toBe(code.split('\n').slice(0, 99).join('\n') + '\nreplacement\n' +
      code.split('\n').slice(400).join('\n'));
    expect(f.writes).toHaveLength(1);
  });

  it('does not enable derived tools when scripts_get is unsupported', async () => {
    const f = await fixture();
    f.connectExtension(['scripts_write']);
    const names = (await f.client.listTools()).tools.map(tool => tool.name);
    expect(names).not.toContain('apply_diff');
    expect(names).not.toContain('line_replace');
    expect(names).not.toContain('regex_search');
    expect((await f.call('regex_search', { id: 1, pattern: '.' })).isError).toBe(true);
  });

  it('keeps discovery available in read-only mode without source mutations', async () => {
    const f = await fixture({ readonly: true });
    const names = (await f.client.listTools()).tools.map(tool => tool.name);
    expect(names).toContain('scripts_get');
    expect(names).toContain('regex_search');
    expect(names).not.toContain('scripts_write');
    expect(names).not.toContain('apply_diff');
    expect(names).not.toContain('line_replace');
    expect((await f.call('line_replace', { id: 1, expected_revision: 'a'.repeat(64), blocks: [
      { start_line: 1, end_line: 1, content: 'x' },
    ] })).isError).toBe(true);
    expect(f.writes).toEqual([]);
  });
});