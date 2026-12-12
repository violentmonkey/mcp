import { Worker } from 'node:worker_threads';
import { ToolCallError, ErrorCode } from '@violentmonkey/mcp-protocol';
import { invalid, MAX_OUTPUT_LENGTH } from './source-text';

export interface SearchOptions {
  pattern: string;
  flags?: string;
  literal?: boolean;
  maxResults?: number;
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

export interface SearchWorkerData extends SearchOptions {
  code: string;
  limit: number;
  budget: number;
}

// The source runs as .ts in tests; the build emits the worker as a separate .js entry.
const workerUrl = new URL(
  import.meta.url.endsWith('.ts') ? './source-search-worker.ts' : './source-search-worker.js',
  import.meta.url,
);

/** Isolated workers with bounded time, concurrency and memory. */
export class SourceSearch {
  private active = new Set<Worker>();
  private closed = false;

  constructor(private timeoutMs = 5000) {}

  async run(code: string, options: SearchOptions, signal?: AbortSignal): Promise<SearchResult> {
    if (this.closed) throw new ToolCallError(ErrorCode.NotConnected, 'Source search session is closed.');
    if (signal?.aborted) throw new ToolCallError(ErrorCode.Internal, 'Search was cancelled.');
    if (this.active.size >= 4) invalid('Too many concurrent searches. Wait for an existing search to finish.');
    if (!options.pattern || options.pattern.length > 4096) invalid('Pattern length must be 1-4096 characters.');
    const limit = options.maxResults ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 0 || limit > 1000) invalid('maxResults must be 0-1000.');

    return new Promise((resolve, reject) => {
      const worker = new Worker(workerUrl, {
        workerData: { code, ...options, limit, budget: MAX_OUTPUT_LENGTH },
        resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      });
      this.active.add(worker);
      let settled = false;
      const finish = async (error?: Error, result?: SearchResult) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        try {
          await worker.terminate();
        } finally {
          this.active.delete(worker);
          if (error) reject(error);
          else resolve(result!);
        }
      };
      const onAbort = () => {
        void finish(new ToolCallError(ErrorCode.Internal, 'Search was cancelled.'));
      };
      const timer = setTimeout(() => {
        void finish(new ToolCallError(
          ErrorCode.Timeout, `Search timed out after ${this.timeoutMs / 1000} s. Simplify the pattern.`,
        ));
      }, this.timeoutMs);
      signal?.addEventListener('abort', onAbort);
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
