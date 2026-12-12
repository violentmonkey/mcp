import { Worker } from 'node:worker_threads';
import { ToolCallError, ErrorCode } from '@violentmonkey/mcp-protocol';
import { invalid, MAX_OUTPUT_LENGTH } from './source-text';

export interface SearchOptions {
  pattern: string;
  flags?: string;
  literal?: boolean;
  max_results?: number;
}

export interface SearchMatch {
  index: number;
  end: number;
  match: string;
  groups: (string | null)[];
}

export interface SearchResult {
  matches: SearchMatch[];
  truncated: boolean;
}

// Only this fixed program is evaluated. Source/pattern are data, never executable code.
export const regexWorkerProgram = String.raw`
import('node:worker_threads').then(({ parentPort, workerData }) => {
try {
  let { code, pattern, flags, literal, limit, budget } = workerData;
  if (!literal && flags === undefined) {
    const slash = /^\/([\s\S]*)\/([gimsu]*)$/.exec(pattern);
    if (slash) [, pattern, flags] = slash;
  }
  flags ||= '';
  if (/[^gimsu]/.test(flags) || new Set(flags).size !== flags.length) {
    throw new Error('Flags must be unique letters from g, i, m, s, u.');
  }
  if (literal) pattern = pattern.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  const regex = new RegExp(pattern, flags.includes('g') ? flags : flags + 'g');
  const matches = [];
  let truncated = false;
  let size = 0;
  let found;
  while ((found = regex.exec(code))) {
    if (matches.length >= limit) { truncated = true; break; }
    const groups = found.slice(1).map(value => value === undefined ? null : value);
    size += JSON.stringify([found[0], groups]).length + 64;
    if (size > budget) throw new Error('Matched text exceeds the output budget. Narrow the pattern or reduce max_results.');
    matches.push({ index: found.index, end: found.index + found[0].length, match: found[0], groups });
    if (!found[0].length) {
      const point = code.codePointAt(regex.lastIndex);
      regex.lastIndex += regex.unicode && point > 0xffff ? 2 : 1;
    }
  }
  parentPort.postMessage({ matches, truncated });
} catch (error) {
  parentPort.postMessage({ error: error.message });
}
});
`;

/** Isolated workers with bounded concurrency/memory, released on completion, failure or session close. */
export class SourceSearch {
  private active = new Set<Worker>();
  private closed = false;

  async run(code: string, options: SearchOptions): Promise<SearchResult> {
    if (this.closed) throw new ToolCallError(ErrorCode.NotConnected, 'Source search session is closed.');
    if (this.active.size >= 4) invalid('Too many concurrent searches. Wait for an existing search to finish.');
    if (!options.pattern || options.pattern.length > 4096) invalid('Pattern length must be 1-4096 characters.');
    const limit = options.max_results ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000) invalid('max_results must be 0-1000.');

    return new Promise((resolve, reject) => {
      const worker = new Worker(regexWorkerProgram, {
        eval: true,
        workerData: { code, ...options, limit, budget: MAX_OUTPUT_LENGTH },
        resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      });
      this.active.add(worker);
      let settled = false;
      const finish = async (error?: Error, result?: SearchResult) => {
        if (settled) return;
        settled = true;
        try {
          await worker.terminate();
        } finally {
          this.active.delete(worker);
          if (error) reject(error);
          else resolve(result!);
        }
      };
      worker.once('message', (result: SearchResult & { error?: string }) => {
        void finish(result.error ? new ToolCallError(ErrorCode.InvalidParams, result.error) : undefined, result);
      });
      worker.once('error', () => {
        void finish(new ToolCallError(ErrorCode.Internal, 'Regex worker failed or exceeded its memory limit.'));
      });
      worker.once('exit', () => {
        void finish(new ToolCallError(ErrorCode.NotConnected, 'Regex worker stopped before returning a result.'));
      });
    });
  }

  async close() {
    this.closed = true;
    await Promise.all([...this.active].map(worker => worker.terminate()));
  }
}