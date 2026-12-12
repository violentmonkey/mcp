import { describe, expect, it } from 'vitest';
import { fixture } from './source-fixture';

const revision = (text: string) => /Revision: ([a-f0-9]{64})/.exec(text)![1]!;

describe('server-rechecked source saves through the original extension API', () => {
  it('validates all original-coordinate line blocks then dispatches one existing scripts_write', async () => {
    const f = await fixture();
    const before = f.code;
    const read = await f.call('scripts_get', { id: 1 });
    const result = await f.call('scripts_replace_lines', {
      id: 1, expectedRevision: revision(read.text),
      blocks: [
        { startLine: 5, endLine: 5, content: 'const x2 = 20;' },
        { startLine: 4, endLine: 4, content: 'const x = 10;' },
      ],
    });
    expect(result.isError).not.toBe(true);
    expect(result.text).toContain('Status: saved');
    expect(result.text).toContain('Tab reload: not requested');
    expect(f.writes).toEqual([{ id: 1, code: before.replace('= 1;', '= 10;').replace('= 2;', '= 20;') }]);
    expect(result.text).toContain('Save guard: pre-save re-read only; not atomic');
    expect(f.code).toContain('const x = 10;\nconst x2 = 20;');
    expect(result.text).toContain('4 | const x = 10;\n5 | const x2 = 20;');
  });

  it('rejects stale revisions, overlap, missing or malformed later blocks before dispatch', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const original = f.code;
    const expectedRevision = revision(read.text);
    for (const blocks of [
      [{ startLine: 4, endLine: 5, content: 'x' }, { startLine: 5, endLine: 5, content: 'y' }],
      [{ startLine: 4, endLine: 4, content: 'x' }, { startLine: 100, endLine: 100, content: 'y' }],
      [{ startLine: 4, endLine: 4, content: 'x' }, { startLine: 5, content: 'y' }],
    ]) expect((await f.call('scripts_replace_lines', { id: 1, expectedRevision, blocks })).isError).toBe(true);
    expect((await f.call('scripts_edit', {
      id: 1, expectedRevision, edits: [{ old: 'const x = 1;', new: 'ok' }, { old: 'missing', new: 'bad' }],
    })).isError).toBe(true);
    f.code += '// changed externally\n';
    for (const name of ['scripts_edit', 'scripts_replace_lines']) {
      expect((await f.call(name, {
        id: 1, expectedRevision,
        ...name === 'scripts_edit'
          ? { edits: [{ old: 'const x = 1;', new: 'bad' }] }
          : { blocks: [{ startLine: 4, endLine: 4, content: 'bad' }] },
      })).text).toContain('revision changed');
    }
    expect(f.writes).toEqual([]);
    expect(f.code).toBe(original + '// changed externally\n');
  });

  it('saves an exact literal no-op without requiring temporary IDs', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const result = await f.call('scripts_edit', {
      id: 1, expectedRevision: revision(read.text), edits: [{ old: 'const x = 1;', new: 'const x = 1;' }],
    });
    expect(result.text).toContain('Changed: false');
    expect(result.isError).not.toBe(true);
    expect(f.writes).toHaveLength(1);
  });

  it('allows a corrected batch after failed planning without writing the failed batch', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const expectedRevision = revision(read.text);
    const edit = { old: 'const x = 1;', new: 'const x = 3;' };
    expect((await f.call('scripts_edit', {
      id: 1, expectedRevision, edits: [edit, { old: 'absent', new: 'bad' }],
    })).isError).toBe(true);
    expect(f.writes).toHaveLength(0);
    expect((await f.call('scripts_edit', { id: 1, expectedRevision, edits: [edit] })).isError).not.toBe(true);
    expect(f.writes).toHaveLength(1);
  });

  it('rejects in-flight edits if the extension reconnects even with equal source', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const epoch = f.session.epoch;
    // Replace the connection during the final pre-save read.
    f.control.beforeRead = count => { if (count === 3) f.connectExtension(); };
    const result = await f.call('scripts_edit', {
      id: 1, expectedRevision: revision(read.text), edits: [{ old: 'const x = 1;', new: 'new' }],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('connection was replaced');
    expect(f.session.epoch).toBeGreaterThan(epoch);
    expect(f.writes).toEqual([]);
    await expect(f.session.callTool('scripts_write', { id: 1, code: 'bad' }, epoch)).rejects.toThrow(/connection changed/);
  });

  it('works with the original extension response and sends no new extension fields', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const result = await f.call('scripts_edit', {
      id: 1, expectedRevision: revision(read.text), edits: [{ old: 'const x = 1;', new: 'const x = 3;' }],
    });
    expect(result.isError).not.toBe(true);
    expect(f.writes).toHaveLength(1);
    expect(Object.keys(f.writes[0] as object).sort()).toEqual(['code', 'id']);
  });

  it('rejects source changes discovered by the final pre-save re-read', async () => {
    for (const name of ['scripts_edit', 'scripts_replace_lines']) {
      const f = await fixture();
      const read = await f.call('scripts_get', { id: 1 });
      const external = f.code + '// external\n';
      // One public read, then edit-planning read, then final pre-save read.
      f.control.beforeRead = count => { if (count === 3) f.code = external; };
      const result = await f.call(name, {
        id: 1, expectedRevision: revision(read.text),
        ...name === 'scripts_edit'
          ? { edits: [{ old: 'const x = 1;', new: 'new' }] }
          : { blocks: [{ startLine: 4, endLine: 4, content: 'new' }] },
      });
      expect(result.isError).toBe(true);
      expect(result.text).toContain('changed during edit planning');
      expect(f.code).toBe(external);
      expect(f.writes).toEqual([]);
    }
  });

  it('explicitly acknowledges the accepted concurrent overwrite window after final re-read', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const planned = f.code.replace('const x = 1;', 'const x = 9;');
    f.control.beforeWrite = () => { f.code += '// concurrent browser edit\n'; };
    const result = await f.call('scripts_replace_lines', {
      id: 1, expectedRevision: revision(read.text), blocks: [{ startLine: 4, endLine: 4, content: 'const x = 9;' }],
    });
    expect(result.isError).not.toBe(true);
    expect(result.text).toContain('not atomic');
    expect(f.code).toBe(planned);
    expect(f.writes).toHaveLength(1);
  });

  it('blocks simultaneous edits of the same script while a no-op save is pending', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    let release!: () => void;
    f.control.delayWrite = new Promise<void>(resolve => { release = resolve; });
    const args = {
      id: 1, expectedRevision: revision(read.text), edits: [{ old: 'const x = 1;', new: 'const x = 1;' }],
    };
    const first = f.call('scripts_edit', args);
    const second = await f.call('scripts_edit', args);
    expect(second.isError).toBe(true);
    expect(second.text).toContain('in progress');
    release();
    expect((await first).isError).not.toBe(true);
    expect(f.writes).toHaveLength(1);
  });

  it('reports uncertain feedback without automatically replaying a dispatched save', async () => {
    const f = await fixture();
    const read = await f.call('scripts_get', { id: 1 });
    const args = {
      id: 1, expectedRevision: revision(read.text), edits: [{ old: 'const x = 1;', new: 'const x = 3;' }],
    };
    f.control.failAfterWrite = true;
    const result = await f.call('scripts_edit', args);
    expect(result.isError).toBe(true);
    expect(result.text).toContain('outcome may be uncertain');
    expect(result.text).toContain('Re-read before any retry');
    expect(f.code).toContain('const x = 3;');
    expect(f.writes).toHaveLength(1);
  });

  it('persists both reviewer blank-line examples exactly through the actual MCP adapter', async () => {
    for (const eol of ['\n', '\r\n']) {
      for (const [replacement, expected] of [
        [`b${eol}`, 'a\nb\n\nc\n'],
        ['', 'a\n\nc\n'],
      ]) {
        const f = await fixture({ code: `a${eol}b${eol}c${eol}` });
        const read = await f.call('scripts_get', { id: 1 });
        const result = await f.call('scripts_edit', {
          id: 1, expectedRevision: revision(read.text), edits: [{ old: 'b', new: replacement! }],
        });
        expect(result.isError).not.toBe(true);
        expect(result.text).toContain('Changed: true');
        expect(f.code).toBe(expected);
        expect(f.writes).toEqual([{ id: 1, code: expected }]);
        const after = await f.call('scripts_get', { id: 1 });
        expect(revision(result.text)).toBe(revision(after.text));
      }
    }
  });

  it('round-trips JSON quotes, backslashes and literal replacement tokens without extra unescaping', async () => {
    const old = 'const s = "C:\\\\tmp\\\\n";';
    const replacement = "\"quoted\"\\literal\\n$&$`$'$$\r\n";
    const f = await fixture({ code: old });
    const read = await f.call('scripts_get', { id: 1 });
    const result = await f.call('scripts_edit', JSON.parse(JSON.stringify({
      id: 1, expectedRevision: revision(read.text), edits: [{ old, new: replacement }],
    })));
    expect(result.isError).not.toBe(true);
    expect(f.code).toBe("\"quoted\"\\literal\\n$&$`$'$$\n");
    expect(f.writes).toHaveLength(1);
  });

  it('normalizes CRLF source and inputs before matching and saves only LF for both edit tools', async () => {
    for (const input of [
      { edits: [{ old: 'a\nb', new: 'a1\r\nb1' }], expected: 'a1\nb1\nc\n' },
      { edits: [{ old: 'b', new: 'b1\nb2' }], expected: 'a\nb1\nb2\nc\n' },
      { blocks: [{ startLine: 2, endLine: 2, content: 'b1\r\nb2' }], expected: 'a\nb1\nb2\nc\n' },
    ]) {
      const f = await fixture({ code: 'a\r\nb\r\nc\r\n' });
      const read = await f.call('scripts_get', { id: 1 });
      expect(read.text).toContain('1 | a\n2 | b\n3 | c');
      expect(read.text).not.toContain('\r');
      expect(f.code).toBe('a\r\nb\r\nc\r\n');
      const result = await f.call('edits' in input ? 'scripts_edit' : 'scripts_replace_lines', {
        id: 1, expectedRevision: revision(read.text),
        ...'edits' in input ? { edits: input.edits } : { blocks: input.blocks },
      });
      expect(result.isError).not.toBe(true);
      expect(f.code).toBe(input.expected);
      expect(f.writes).toEqual([{ id: 1, code: input.expected }]);
      expect(result.text).toContain('Changed: true');
      expect(revision(result.text)).toBe(revision((await f.call('scripts_get', { id: 1 })).text));
    }
  });

  it('reports normalization-only saves as changed without adding an EOF newline', async () => {
    const f = await fixture({ code: 'a\r\nb' });
    const read = await f.call('scripts_get', { id: 1 });
    const first = await f.call('scripts_edit', {
      id: 1, expectedRevision: revision(read.text), edits: [{ old: 'b', new: 'b' }],
    });
    expect(first.isError).not.toBe(true);
    expect(first.text).toContain('Changed: true');
    expect(f.code).toBe('a\nb');
    expect(revision(first.text)).not.toBe(revision(read.text));
    const second = await f.call('scripts_edit', {
      id: 1, expectedRevision: revision(first.text), edits: [{ old: 'b', new: 'b' }],
    });
    expect(second.isError).not.toBe(true);
    expect(second.text).toContain('Changed: false');
  });

  it('detects newline-only external changes before planning or during the final raw-source read', async () => {
    for (const phase of ['before planning', 'final read']) {
      for (const name of ['scripts_edit', 'scripts_replace_lines']) {
        const f = await fixture({ code: 'a\r\nb\r\n' });
        const read = await f.call('scripts_get', { id: 1 });
        if (phase === 'before planning') f.code = 'a\nb\n';
        else f.control.beforeRead = count => { if (count === 3) f.code = 'a\nb\n'; };
        const result = await f.call(name, {
          id: 1, expectedRevision: revision(read.text),
          ...name === 'scripts_edit'
            ? { edits: [{ old: 'b', new: 'B' }] }
            : { blocks: [{ startLine: 2, endLine: 2, content: 'B' }] },
        });
        expect(result.isError).toBe(true);
        expect(result.text).toContain(phase === 'before planning' ? 'revision changed' : 'changed during edit planning');
        expect(f.writes).toEqual([]);
        expect(f.code).toBe('a\nb\n');
      }
    }
  });

  it('returns post-edit line numbers without an extra extension read', async () => {
    const f = await fixture({ code: 'a\nb\nc\nd\n' });
    let reads = 0;
    f.control.beforeRead = count => { reads = count; };
    const read = await f.call('scripts_get', { id: 1 });
    const result = await f.call('scripts_edit', {
      id: 1, expectedRevision: revision(read.text),
      edits: [{ old: 'd', new: 'D' }, { old: 'b\n', new: 'B1\nB2\n' }],
    });
    expect(result.isError).not.toBe(true);
    expect(result.text).toContain('2 | B1\n3 | B2\n...\n5 | D');
    expect(reads).toBe(3); // Public read, planning read, final pre-save read only.
    expect(f.writes).toHaveLength(1);
  });

  it('reports oversized changed-line previews without failing or replaying a successful save', async () => {
    for (const name of ['scripts_edit', 'scripts_replace_lines']) {
      const f = await fixture({ code: 'x' });
      const read = await f.call('scripts_get', { id: 1 });
      const content = 'a'.repeat(120_000);
      const result = await f.call(name, {
        id: 1, expectedRevision: revision(read.text),
        ...name === 'scripts_edit'
          ? { edits: [{ old: 'x', new: content }] }
          : { blocks: [{ startLine: 1, endLine: 1, content }] },
      });
      expect(result.isError).not.toBe(true);
      expect(result.text).toContain('Status: saved');
      expect(result.text).toContain('1 | a');
      expect(result.text).toContain('Changed lines truncated: true');
      expect(result.text.length).toBeLessThanOrEqual(100_000);
      expect(f.code).toBe(content);
      expect(f.writes).toHaveLength(1);
    }
  });

  it('returns deletion context and identifies normalization-only textual no-ops', async () => {
    const f = await fixture({ code: 'a\r\nb\r\nc\r\n' });
    const read = await f.call('scripts_get', { id: 1 });
    const deleted = await f.call('scripts_replace_lines', {
      id: 1, expectedRevision: revision(read.text), blocks: [{ startLine: 2, endLine: 2, content: '' }],
    });
    expect(deleted.isError).not.toBe(true);
    expect(deleted.text).toContain('2 | c');
    f.code = 'a\r\nc\r\n';
    const rawRead = await f.call('scripts_get', { id: 1 });
    const normalized = await f.call('scripts_edit', {
      id: 1, expectedRevision: revision(rawRead.text), edits: [{ old: 'a', new: 'a' }],
    });
    expect(normalized.isError).not.toBe(true);
    expect(normalized.text).toContain('Changed: true');
    expect(normalized.text).toContain('Changed lines: none (text unchanged after LF normalization).');
  });

  it('rejects ambiguous or overlapping batches before saving, and saves replaceAll once', async () => {
    const f = await fixture({ code: 'foo foo end' });
    const read = await f.call('scripts_get', { id: 1 });
    const expectedRevision = revision(read.text);
    for (const edits of [
      [{ old: 'end', new: 'ok' }, { old: 'foo', new: 'bar' }],
      [{ old: 'foo', new: 'bar', replaceAll: true }, { old: 'foo end', new: 'bad' }],
      [{ old: 'end', new: 'ok' }, { old: 'ok', new: 'bad' }],
    ]) expect((await f.call('scripts_edit', { id: 1, expectedRevision, edits })).isError).toBe(true);
    expect(f.writes).toEqual([]);
    const result = await f.call('scripts_edit', {
      id: 1, expectedRevision, edits: [{ old: 'foo', new: 'bar', replaceAll: true }, { old: 'end', new: 'done' }],
    });
    expect(result.isError).not.toBe(true);
    expect(f.code).toBe('bar bar done');
    expect(f.writes).toEqual([{ id: 1, code: 'bar bar done' }]);
  });
});