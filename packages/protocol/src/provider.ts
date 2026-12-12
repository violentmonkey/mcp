import { z } from 'zod';

export const scriptSummary = z.object({
  id: z.number().int(),
  name: z.string(),
  namespace: z.string().optional(),
  version: z.string().optional(),
  enabled: z.boolean(),
});

export const scriptDetail = scriptSummary.extend({
  code: z.string(),
});

/** Set when the user chose to limit the tab URLs sent to agents. */
const urlRedacted = z.enum(['trimmed', 'hidden']).optional()
  .describe('Set by the user\'s privacy settings. "trimmed": the fragment, and possibly the query string, was removed from url; "hidden": url is empty');

export const tabSummary = z.object({
  tabId: z.number().int(),
  url: z.string(),
  urlRedacted,
  title: z.string(),
  titleHidden: z.boolean().optional().describe('The user chose to hide tab titles, so title is empty'),
});

export const tabScript = z.object({
  id: z.number().int(),
  name: z.string(),
  version: z.string().optional(),
  runAt: z.string().describe('Value of @run-at, e.g. "document-start"'),
  frameId: z.number().int(),
  status: z.enum(['injected', 'failed', 'pending']),
  error: z.string().optional().describe('Present when status is "failed"'),
  codeHash: z.string().optional().describe('Identifies the injected source'),
});

export const logEntry = z.object({
  seq: z.number().int(),
  time: z.number().int().describe('Milliseconds since the epoch'),
  scriptId: z.number().int(),
  text: z.string(),
  truncated: z.boolean().optional(),
  count: z.number().int().optional().describe('Number of identical consecutive lines collapsed'),
});

const executionScriptId = z.number().int().positive();
const executionTabId = z.number().int().nonnegative();
const frameId = z.number().int().nonnegative();
const callId = z.string().min(1).max(128);

const handlerName = z.string().regex(/^[\w.-]{1,64}$/).describe('Handler name from script_handlers');

const executionEntry = {
  scriptId: executionScriptId,
  frameId,
  documentId: z.string().describe('Opaque identity of the document the script ran in'),
  seq: z.number().int().nonnegative(),
  value: z.json().optional(),
  error: z.string().optional(),
};

export const scriptCall = z.object({
  kind: z.literal('call'),
  callId,
  handler: handlerName,
  ...executionEntry,
  status: z.enum(['pending', 'completed', 'failed', 'timed_out', 'cancelled']),
  startedAt: z.number().describe('Milliseconds since the epoch'),
  finishedAt: z.number().optional(),
});

export const scriptReport = z.object({
  kind: z.literal('report'),
  callId: callId.optional().describe('The call this report belongs to, if any'),
  ...executionEntry,
  reportedAt: z.number().describe('Milliseconds since the epoch'),
});

export const scriptResultEntry = z.discriminatedUnion('kind', [scriptCall, scriptReport]);

export const scriptHandler = z.object({
  name: handlerName,
  description: z.string().optional(),
  inputSchema: z.record(z.string(), z.json()).optional()
    .describe('JSON Schema provided by the script as a hint; it is not validated by the extension'),
});

interface ProviderMethodDefinition {
  input: z.ZodObject;
  output: z.ZodObject;
  /** Whether the method is available in `--readonly` mode. */
  readOnly: boolean;
}

const scriptId = z.number().int().describe('Script id as returned by scripts_list');
const tabId = z.number().int().describe('Tab id as returned by tabs_list');

/**
 * What Violentmonkey implements for the MCP server. Agents never see this directly: the
 * server defines its own tools on top.
 *
 * Servers and extensions are released separately, so never change what a method does.
 * Add a new method instead, so that the server can tell whether it is supported.
 */
export const provider = {
  scripts_list: {
    input: z.object({
      query: z.string().optional().describe('Case-insensitive name filter'),
    }),
    output: z.object({ scripts: z.array(scriptSummary) }),
    readOnly: true,
  },
  scripts_for_url: {
    input: z.object({
      url: z.string().describe('Full page URL, including any query string or fragment'),
    }),
    output: z.object({ scripts: z.array(scriptSummary) }),
    readOnly: true,
  },
  scripts_get: {
    input: z.object({ id: scriptId }),
    output: z.object({ script: scriptDetail }),
    readOnly: true,
  },
  scripts_write: {
    input: z.object({
      code: z.string().min(1),
      id: scriptId.optional(),
      enabled: z.boolean().optional().describe('Defaults to the current state, or true for new scripts'),
    }),
    output: z.object({
      script: scriptSummary,
      created: z.boolean().describe('Whether a new script was created'),
    }),
    readOnly: false,
  },
  scripts_set_enabled: {
    input: z.object({ id: scriptId, enabled: z.boolean() }),
    output: z.object({ script: scriptSummary }),
    readOnly: false,
  },
  scripts_delete: {
    input: z.object({ id: scriptId }),
    output: z.object({ id: z.number().int() }),
    readOnly: false,
  },
  tabs_list: {
    input: z.object({}),
    output: z.object({ tabs: z.array(tabSummary) }),
    readOnly: true,
  },
  tab_scripts: {
    input: z.object({ tabId }),
    output: z.object({
      url: z.string(),
      urlRedacted,
      loadId: z.string().describe('Identifies the document these results came from'),
      scripts: z.array(tabScript),
    }),
    readOnly: true,
  },
  tab_reload: {
    input: z.object({ tabId }),
    output: z.object({
      tabId: z.number().int(),
      url: z.string(),
      urlRedacted,
      loadId: z.string(),
    }),
    readOnly: false,
  },
  script_logs: {
    input: z.object({
      tabId,
      scriptId: scriptId.optional(),
      afterSeq: z.number().int().optional().describe('Return entries with seq greater than this'),
      sinceLoadId: z.string().optional().describe('Only entries from this document load'),
      limit: z.number().int().min(1).max(500).optional().describe('Default 200, max 500'),
    }),
    output: z.object({
      entries: z.array(logEntry),
      nextSeq: z.number().int().describe('Pass as afterSeq to poll for newer entries'),
      dropped: z.number().int().describe('Entries evicted from the buffer since the last call'),
    }),
    readOnly: true,
  },
  script_handlers: {
    input: z.object({ tabId: executionTabId }),
    output: z.object({
      scripts: z.array(z.object({ scriptId: executionScriptId, frameId, handlers: z.array(scriptHandler) })),
    }),
    readOnly: true,
  },
  script_call: {
    input: z.object({
      tabId: executionTabId,
      scriptId: executionScriptId,
      frameId: frameId.default(0),
      handler: handlerName,
      params: z.json().default(null),
      callId: callId.optional(),
      wait: z.boolean().default(true),
      timeoutMs: z.number().int().min(1).max(25000).default(10000),
    }),
    output: z.object({ result: scriptCall }),
    readOnly: false,
  },
  script_results: {
    input: z.object({
      tabId: executionTabId,
      scriptId: executionScriptId.optional(),
      callId: callId.optional(),
      afterSeq: z.number().int().nonnegative().default(0),
      limit: z.number().int().min(1).max(100).default(50),
    }),
    output: z.object({
      entries: z.array(scriptResultEntry),
      nextSeq: z.number().int().nonnegative(),
      dropped: z.number().int().nonnegative(),
    }),
    readOnly: true,
  },
  scripts_test_match: {
    input: z.object({
      code: z
        .string()
        .min(1)
        .describe('Userscript source, including the ==UserScript== metadata block'),
      url: z.string().describe('Full page URL, including any query string or fragment'),
    }),
    output: z.object({
      matched: z.boolean(),
      rule: z
        .string()
        .optional()
        .describe('The @match/@include/@exclude pattern that decided the result'),
      tried: z.array(z.string()).describe('Every URL rule evaluated, in order'),
    }),
    readOnly: true,
  },
} as const satisfies Record<string, ProviderMethodDefinition>;

export type Provider = typeof provider;
export type ProviderMethod = keyof Provider;
export type ProviderInput<M extends ProviderMethod> = z.infer<Provider[M]['input']>;
export type ProviderOutput<M extends ProviderMethod> = z.infer<Provider[M]['output']>;

export function isProviderMethod(name: string): name is ProviderMethod {
  return Object.hasOwn(provider, name);
}
