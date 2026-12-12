import { z } from 'zod';
import { ErrorCode, ToolCallError, type ProviderOutput } from '@violentmonkey/mcp-protocol';
import type { Session } from './session';
import { SourceText, invalid, conflict, MAX_OUTPUT_LENGTH, MAX_SOURCE_LENGTH } from './source-text';
import { SourceSearch } from './source-search';
import { planEdits } from './source-edit';
import { formatChangedLines } from './source-changes';

/** Longer lines around a match are left out, so that one match cannot use up the search output. */
const MAX_MATCH_LINES_LENGTH = 10_000;

const id = z.number().int().positive().describe('Installed script ID from scripts_list');
const line = z.number().int().positive();
const range = z.strictObject({ startLine: line, endLine: line });
const revision = z.string().regex(/^[a-f0-9]{64}$/).describe('Exact Revision from scripts_get');

export const sourceInputs = {
  scripts_get: z.strictObject({
    id,
    startLine: line.optional().describe('First source line, inclusive; default 1'),
    endLine: line.optional().describe('Last source line, inclusive; default end of source'),
  }),
  scripts_search: z.strictObject({
    id,
    pattern: z.string().min(1).max(4096).describe('JavaScript RegExp pattern or /pattern/flags; no code is executed'),
    flags: z.string().optional().describe('Unique g/i/m/s/u flags; explicit flags override slash form'),
    literal: z.boolean().default(false).describe('Match pattern literally rather than as a regular expression'),
    contextBefore: z.number().int().min(0).max(20).default(0),
    contextAfter: z.number().int().min(0).max(20).default(0),
    maxResults: z.number().int().min(0).max(1000).default(100),
  }),
  scripts_edit: z.strictObject({
    id, expectedRevision: revision,
    edits: z.array(z.strictObject({
      old: z.string().min(1).max(MAX_SOURCE_LENGTH).describe('Exact nonempty source substring after CRLF/CR line breaks are normalized to LF'),
      new: z.string().max(MAX_SOURCE_LENGTH).describe('Literal replacement with CRLF/CR normalized to LF; empty deletes the matched substring. No extra unescaping.'),
      replaceAll: z.boolean().default(false).describe('Replace all left-to-right nonoverlapping occurrences; otherwise old must occur exactly once'),
    })).min(1).max(100).describe('Edits against one original source revision; overlapping replacements fail the entire batch'),
  }),
  scripts_replace_lines: z.strictObject({
    id, expectedRevision: revision,
    blocks: z.array(range.extend({
      content: z.string().describe('Replacement source, without display line numbers; empty deletes selected lines'),
    })).min(1).max(100).describe('Nonoverlapping original-coordinate ranges; all blocks validate before one save'),
  }),
};

export type SourceToolName = keyof typeof sourceInputs;
export const sourceDescriptions: Record<SourceToolName, string> = {
  scripts_get: 'Read installed source as numbered plain text, with script ID, name, namespace, version, enabled state and Revision. ' +
    'By default, return the complete source; omit startLine/endLine for a full read. Use ranges only when a focused read is needed. ' +
    'No duplicate structured source. For short edits, retain the Revision and exact source without display prefixes, then call scripts_edit directly. ' +
    'Source line breaks are normalized from CRLF/CR to LF; Revision still identifies the raw installed source. ' +
    'A terminal newline adds no extra line. Ranges past EOF and oversized output fail explicitly rather than silently truncating.',
  scripts_search: 'Search the complete source of one installed userscript using JavaScript RegExp in an isolated worker. Returns plain text matches, ' +
    'captures and optional context with one-based lines and zero-based UTF-16 columns in LF-normalized source. ' +
    'Supports JavaScript lookaround/backreferences, not Rust regex syntax. Source is never executed. ' +
    'Search is discovery, not write authorization. Slow searches time out. Truncated: true means that more matches exist than were returned.',
  scripts_edit: 'Apply structured edits [{old,new,replaceAll?}] against one original source revision and immediately save once through scripts_write. ' +
    'Prefer a single direct call for short edits when exact current source and Revision are already available; do not re-read unnecessarily. ' +
    'If source or Revision is missing or stale, read the source first; never guess. Pass the Revision from scripts_get as expectedRevision. ' +
    'Source and old/new line breaks are normalized from CRLF/CR to LF, and saved source uses LF. ' +
    'old is a nonempty exact substring after that normalization and must occur exactly once unless replaceAll is true. ' +
    'replaceAll replaces left-to-right nonoverlapping occurrences. All edits use the original source, not earlier replacement results. ' +
    'new is literal apart from LF normalization: preserve quotes, backslashes, trailing blank lines and EOF newline presence; do not double-unescape or add newlines. ' +
    'No diff markers, regex replacement syntax or line hints. For long ranges, use scripts_replace_lines. ' +
    'At most 100 edits and 100000 expanded replacements; missing/ambiguous/overlapping/stale or over-budget edits fail the whole batch. ' +
    'Re-reads source before the original scripts_write. This is NOT atomic: concurrent browser edits can still race the save. ' +
    'Returns affected complete lines with new line numbers; deletion previews include nearby context and oversized previews are explicitly truncated. ' +
    'No automatic tab reload. Never automatically retry uncertain save feedback.',
  scripts_replace_lines: 'Use for long ranges: replace inclusive original source line ranges and immediately save once through scripts_write. ' +
    'Requires expectedRevision from scripts_get. All blocks must succeed; overlap/stale/out-of-EOF ranges fail. ' +
    'Source and replacement CRLF/CR line breaks are normalized to LF, and saved source uses LF. ' +
    'Preserves unselected LF-normalized text; nonempty content retains an existing terminal newline for the selected range. ' +
    'Returns affected complete lines with new line numbers; deletion previews include nearby context and oversized previews are explicitly truncated. ' +
    'Re-reads before scripts_write, but cannot prevent concurrent browser edits in the read/write gap. No automatic tab reload.',
};

export class SourceTools {
  private search = new SourceSearch();
  private epoch: number;
  private closed = false;
  private editing = new Set<number>();

  constructor(private session: Session) {
    this.epoch = session.epoch;
  }

  reset() {
    if (this.epoch === this.session.epoch) return;
    this.epoch = this.session.epoch;
    void this.search.close();
    this.search = new SourceSearch();
  }

  async dispose() {
    this.closed = true;
    await this.search.close();
  }

  private async read(id: number) {
    this.reset();
    const epoch = this.session.epoch;
    const data = await this.session.callTool('scripts_get', { id }, epoch) as {
      script: ProviderOutput<'scripts_get'>['script'];
    };
    this.checkEpoch(epoch);
    if (data.script.id !== id) throw new ToolCallError(ErrorCode.BadResponse, 'Extension returned a different script ID.');
    return { source: new SourceText(data.script.code), script: data.script, epoch };
  }

  private checkEpoch(epoch: number) {
    if (this.closed || epoch !== this.session.epoch) conflict('Source session closed or extension connection changed. Read the source again.');
  }

  async get(args: z.infer<typeof sourceInputs.scripts_get>) {
    const { source, script } = await this.read(args.id);
    const start = args.startLine ?? 1;
    const end = args.endLine ?? source.lineCount;
    return `Script ID: ${script.id}\nName: ${script.name}\n` +
      (script.namespace ? `Namespace: ${script.namespace}\n` : '') +
      (script.version ? `Version: ${script.version}\n` : '') +
      `Enabled: ${script.enabled}\nRevision: ${source.revision}\n` +
      `Lines: ${start}-${end} of ${source.lineCount}\n\n` +
      source.numbered({ startLine: start, endLine: end });
  }

  edit(args: z.infer<typeof sourceInputs.scripts_edit>) {
    return this.save(args, source => planEdits(source, args.edits));
  }

  replaceLines(args: z.infer<typeof sourceInputs.scripts_replace_lines>) {
    return this.save(args, source => {
      const edits = args.blocks.map(block => source.lineEdit(block, block.content));
      return { code: source.replace(edits), count: args.blocks.length, edits };
    });
  }

  private async save(
    args: { id: number; expectedRevision: string },
    getPlan: (source: SourceText) => ReturnType<typeof planEdits>,
  ) {
    if (this.editing.has(args.id)) conflict('Another edit for this script is in progress. Re-read after it finishes.');
    this.editing.add(args.id);
    try {
      const current = await this.read(args.id);
      const { source, epoch } = current;
      if (source.revision !== args.expectedRevision) conflict('Source revision changed. Read it again before editing.');
      const plan = getPlan(source);
      const after = new SourceText(plan.code);
      const summary = `Status: saved\nScript ID: ${args.id}\nBlocks: ${plan.count}\n` +
        `Revision: ${after.revision}\nChanged: ${plan.code !== current.script.code}\n` +
        `Save guard: pre-save re-read only; not atomic\nTab reload: not requested`;
      const response = summary + '\n\n' +
        formatChangedLines(source, after, plan.edits, MAX_OUTPUT_LENGTH - summary.length - 2);
      const latest = await this.read(args.id);
      this.checkEpoch(epoch);
      if (latest.script.code !== current.script.code) conflict('Source changed during edit planning. Read it again before editing.');
      // Original extension API has no atomic precondition. A browser writer can still race this dispatch.
      try {
        const result = await this.session.callTool('scripts_write', {
          id: args.id, code: plan.code,
        }, epoch) as { script: { id: number }; created: boolean };
        this.checkEpoch(epoch);
        if (result.script.id !== args.id || result.created) {
          throw new ToolCallError(ErrorCode.BadResponse, 'Unexpected script identity after save.');
        }
      } catch (error) {
        // A transport/storage error may arrive after publication. Never blindly retry the save.
        const code = error instanceof ToolCallError ? error.code : ErrorCode.Internal;
        const message = error instanceof Error ? error.message : String(error);
        throw new ToolCallError(code, `${message} Save was dispatched; outcome may be uncertain. Re-read before any retry.`);
      }
      return response;
    } finally {
      this.editing.delete(args.id);
    }
  }

  async find(args: z.infer<typeof sourceInputs.scripts_search>, signal?: AbortSignal) {
    const { source, epoch } = await this.read(args.id);
    const result = await this.search.run(source.code, args, signal);
    this.checkEpoch(epoch);
    const rows: string[] = [];
    let { truncated } = result;
    // Reserve room for the summary above the matches.
    let remaining = MAX_OUTPUT_LENGTH - 200;
    for (const match of result.matches) {
      const start = source.position(match.index);
      const end = source.position(match.end);
      const lines = {
        startLine: Math.max(1, start.line - args.contextBefore),
        endLine: Math.min(source.lineCount, end.line + args.contextAfter),
      };
      const range = source.range(lines);
      const row = `Match: ${start.line}:${start.column}-${end.line}:${end.column}\n` +
        `Text: ${JSON.stringify(match.match)}\nCaptures: ${JSON.stringify(match.groups)}\n` +
        (range.end - range.start > MAX_MATCH_LINES_LENGTH ? '(lines omitted: too long)' : source.numbered(lines));
      remaining -= row.length + 2;
      if (remaining < 0) {
        if (!rows.length) invalid('Search output is too large. Narrow the pattern.');
        truncated = true;
        break;
      }
      rows.push(row);
    }
    return `Script ID: ${args.id}\nRevision: ${source.revision}\n` +
      `Matches returned: ${rows.length}\nTruncated: ${truncated}\n\n${rows.join('\n\n')}`;
  }
}
