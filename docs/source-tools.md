# Source tools

Read, search and incrementally edit installed userscripts without executing their source or automatically reloading tabs. These tools require the extension's `scripts_get` support; editing also requires `scripts_write`.

## Reading and line endings

`scripts_get({ id, startLine?, endLine? })` returns one numbered plain-text response with script ID, name, namespace, version, enabled state and Revision. Without a range it reads the complete source. Line numbers are one-based and inclusive; display prefixes must not be written back as code.

CRLF and CR line breaks are normalized to LF for reading, searching and editing. Blank-line counts and the presence or absence of an EOF newline are preserved. Empty source has one empty display line; a terminal newline adds no phantom line. Invalid or out-of-EOF ranges fail rather than being clamped.

`Revision` is SHA-256 of the **raw installed** JavaScript string encoded as UTF-16LE, before LF normalization. Copy it unchanged from the response, not from a hash of displayed text. This detects newline-only changes and distinct lone surrogates even when normalized text looks identical. It is a content fingerprint, not a monotonic version or an ABA guard.

Source reads are limited to 100,000 UTF-16 units. Oversized reads fail explicitly; request a smaller range. A single long line can exceed the budget.

## Searching

```json
{
  "id": 1,
  "pattern": "const\\s+(\\w+)",
  "flags": "g",
  "contextBefore": 1,
  "contextAfter": 1,
  "maxResults": 20
}
```

`scripts_search` searches the complete LF-normalized source using JavaScript RegExp, including lookaround and backreferences. Inputs are `id`, `pattern`, optional `flags`, `literal`, `contextBefore`, `contextAfter`, and `maxResults`. Flags are unique `g`, `i`, `m`, `s`, `u`; explicit flags override `/pattern/flags`. `literal: true` searches for literal text.

Results include one-based lines, zero-based UTF-16 columns, escaped matched text, capture groups and numbered context. Unmatched captures are `null`. `Truncated: true` means there are more matches than were returned, because of `maxResults` or the output limit. Lines that are too long to show are left out of the result; the match position is still returned.

The isolated worker never executes userscript source. Searches stop after 5 seconds, or when the request is cancelled or the connection closes. Limits are 4096 pattern UTF-16 units, 20 context lines each side, four concurrent searches, bounded worker memory, and 100 results by default with a maximum of 1000.

## Exact substring edits

```json
{
  "id": 1,
  "expectedRevision": "<Revision from scripts_get>",
  "edits": [
    { "old": "value = 1", "new": "value = 2" }
  ]
}
```

`scripts_edit` accepts structured `edits: [{ old, new, replaceAll? }]`, not marker-based diff text or line hints. Source and edit CRLF/CR line breaks are normalized to LF, and saves use LF.

`old` must be a nonempty exact substring after normalization. It may span lines or cover part of a line. By default it must occur exactly once, counting overlapping candidate occurrences. Missing or ambiguous matches reject the batch; include more context to disambiguate.

Explicit `replaceAll: true` replaces all left-to-right **nonoverlapping** matches. Every entry targets the same original source, not earlier replacement results. Overlap between selected replacements rejects the entire batch.

Apart from LF normalization, `new` is literal. Quotes, backslashes, BOM, Unicode, blank lines and EOF newline presence are preserved. Empty `new` deletes only the matched substring. There is no automatic terminal newline, regex replacement-token expansion, marker escaping, entity decoding or extra unescaping. JSON escaping applies normally; literal `\\n` and `\\r\\n` are not turned into actual line breaks.

For installed source `a\r\nb\r\nc\r\n`, `old: "a\nb"` matches across lines. The following edits also have distinct effects:

| `old` | `new` | Saved source |
| --- | --- | --- |
| `"b"` | `"b\n"` | `a\nb\n\nc\n` |
| `"b"` | `""` | `a\n\nc\n` |
| `"b\n"` | `""` | `a\nc\n` |
| `"b"` | `"b1\nb2"` | `a\nb1\nb2\nc\n` |

## Line-range edits

Use `scripts_replace_lines` for long ranges:

```json
{
  "id": 1,
  "expectedRevision": "<Revision from scripts_get>",
  "blocks": [
    { "startLine": 4, "endLine": 5, "content": "const value = 2;" }
  ]
}
```

Ranges use the original LF-normalized line numbers, may arrive out of order, and must not overlap. Source and replacement CRLF/CR become LF. Empty content deletes the selected lines. Nonempty content retains an existing terminal newline of the selected interval unless it already supplies one; unterminated EOF stays unterminated unless content adds a newline.

## Edit results and safety

Both edit tools return the saved revision and affected complete lines with their **new** line numbers. Adjacent ranges are merged. Deletions show the nearest surviving line, or the empty display line, as positioning context. No additional extension read is needed for this preview.

Oversized previews return the portion that fits and explicitly say `Changed lines truncated: true`. A partial preview is not complete replacement evidence. Preview construction and validation happen before save dispatch, so preview size does not turn a successful save into an error.

A normalization-only save can report `Changed: true` while saying that the text is unchanged after LF normalization. A true text no-op has no changed-line preview.

All edits require `expectedRevision`. Keep exact source evidence, combine related edits in one batch, and never guess or retry uncertain writes blindly. The server checks the revision, plans against one source, builds the response, then re-reads the **raw installed string** before one `scripts_write({id,code})`. Any detected change, including only line endings, rejects the save. Concurrent edits of the same script through one connection are rejected.

**The final read and write are not atomic.** Another browser writer can still change source between them. Equal-content replacement is not detected, and there is no transactional metadata rollback. An error after save dispatch reports an uncertain outcome; read and reconcile actual state before retrying.

## Limits

- Source and final output code: 8,000,000 UTF-16 units.
- `scripts_edit`: 100 entries, at most 100,000 expanded replacements; each `old`/`new` is limited to 8,000,000 UTF-16 units.
- `scripts_replace_lines`: 100 blocks.
- Source-tool inputs are strict objects; unknown fields fail. Over-budget edits are rejected, never silently dropped.
- These tools do not redact URLs from source. Read and search are discovery, not authorization to edit stale content.

Source indexing/hashing and persistence are O(N). Line-boundary lookup is O(1), position lookup O(log L), exact substring matching O(N + P) per entry, and edit sorting O(B log B), where P is the `old` length and B includes expanded replacements. Output construction is proportional to the source or preview produced.
