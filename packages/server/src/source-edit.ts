import { SourceText, invalid, conflict, normalizeLineBreaks, type SourceEdit } from './source-text';

export interface LiteralEdit {
  old: string;
  new: string;
  replaceAll?: boolean;
}

export const MAX_REPLACEMENTS = 100_000;

/** Match exact LF-normalized UTF-16 substrings against one source, never earlier replacements. */
export function planEdits(source: SourceText, blocks: LiteralEdit[]) {
  const edits: SourceEdit[] = [];
  for (const block of blocks) {
    const needle = normalizeLineBreaks(block.old);
    const content = normalizeLineBreaks(block.new);
    if (!needle.length) invalid('old must not be empty.');
    if (needle.length > source.code.length) conflict('old was not found exactly.');
    // KMP keeps repeated-prefix searches linear in source and needle length.
    const prefix = new Uint32Array(needle.length);
    for (let i = 1, matched = 0; i < needle.length; i++) {
      while (matched && needle[i] !== needle[matched]) matched = prefix[matched - 1]!;
      if (needle[i] === needle[matched]) matched++;
      prefix[i] = matched;
    }
    let found = false;
    for (let i = 0, matched = 0; i < source.code.length; i++) {
      while (matched && source.code[i] !== needle[matched]) matched = prefix[matched - 1]!;
      if (source.code[i] === needle[matched]) matched++;
      if (matched !== needle.length) continue;
      if (found && !block.replaceAll) conflict('old is ambiguous. Include more exact context or explicitly set replaceAll: true.');
      if (edits.length >= MAX_REPLACEMENTS) invalid(`Edit batch exceeds ${MAX_REPLACEMENTS} replacements. Use smaller batches.`);
      edits.push({ start: i - needle.length + 1, end: i + 1, content });
      found = true;
      // Unique matching counts overlapping candidates; replaceAll takes left-to-right nonoverlapping matches.
      matched = block.replaceAll ? 0 : prefix[matched - 1]!;
    }
    if (!found) conflict('old was not found exactly. No whitespace or fuzzy matching is used.');
  }
  return { code: source.replace(edits), count: blocks.length, edits };
}