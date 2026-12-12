import { parentPort, workerData } from 'node:worker_threads';
// Type imports only: in tests Node runs this file directly, without resolving project modules.
import type { SearchMatch, SearchResult, SearchWorkerData } from './source-search';

function search({ code, pattern, flags, literal, limit, budget }: SearchWorkerData): SearchResult {
  if (!literal && flags === undefined) {
    const slash = /^\/([\s\S]*)\/([gimsu]*)$/.exec(pattern);
    if (slash) {
      pattern = slash[1]!;
      flags = slash[2]!;
    }
  }
  flags ??= '';
  if (/[^gimsu]/.test(flags) || new Set(flags).size !== flags.length) {
    throw new Error('Flags must be unique letters from g, i, m, s, u.');
  }
  if (literal) pattern = pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(pattern, flags.includes('g') ? flags : `${flags}g`);
  const matches: SearchMatch[] = [];
  let size = 0;
  let found: RegExpExecArray | null;
  while ((found = regex.exec(code))) {
    if (matches.length >= limit) return { matches, truncated: true };
    const groups = found.slice(1).map((value: string | undefined) => value ?? null);
    size += JSON.stringify([found[0], groups]).length + 64;
    if (size > budget) {
      if (matches.length) return { matches, truncated: true };
      throw new Error('Matched text exceeds the output budget. Narrow the pattern.');
    }
    matches.push({ index: found.index, end: found.index + found[0].length, match: found[0], groups });
    if (!found[0].length) {
      regex.lastIndex += regex.unicode && (code.codePointAt(regex.lastIndex) ?? 0) > 0xffff ? 2 : 1;
    }
  }
  return { matches, truncated: false };
}

try {
  parentPort!.postMessage(search(workerData as SearchWorkerData));
} catch (error) {
  parentPort!.postMessage({ error: (error as Error).message });
}
