import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import type { ProviderMethod } from '@violentmonkey/mcp-protocol';
import { provider } from '@violentmonkey/mcp-protocol/schemas';
import { z } from 'zod';
import type { Session } from './session';
import { sourceDescriptions, sourceInputs, type SourceTools } from './source-tools';

export interface McpTool {
  /** Provider methods this tool is built on. It is visible only if Violentmonkey supports all of them. */
  needs: ProviderMethod[];
  config: {
    title?: string;
    description: string;
    inputSchema: z.ZodObject;
    outputSchema?: z.ZodObject;
    annotations: ToolAnnotations;
  };
  run: (args: unknown, signal: AbortSignal) => Promise<CallToolResult>;
}

function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

/** Every tool the agent can see, apart from `vm_status`. */
export function createMcpTools(session: Session, source: SourceTools): Record<string, McpTool> {
  /** A tool that passes its input to one provider method and returns the output. */
  const forward = (
    method: ProviderMethod,
    config: Pick<McpTool['config'], 'title' | 'description' | 'annotations'>,
  ): McpTool => {
    const { input, output } = provider[method];
    return {
      needs: [method],
      config: { ...config, inputSchema: input, outputSchema: output },
      run: async (args) => {
        const result = await session.callTool(method, args);
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: z.record(z.string(), z.unknown()).parse(result),
        };
      },
    };
  };

  return {
    scripts_list: forward('scripts_list', {
      title: 'List scripts',
      description: 'List installed userscripts, optionally filtered by a name substring.',
      annotations: { readOnlyHint: true },
    }),
    scripts_for_url: forward('scripts_for_url', {
      title: 'List scripts for a URL',
      description: 'List installed userscripts that apply to a page URL, including disabled ones.',
      annotations: { readOnlyHint: true },
    }),
    scripts_get: {
      needs: ['scripts_get'],
      config: {
        description: sourceDescriptions.scripts_get,
        inputSchema: sourceInputs.scripts_get,
        annotations: { readOnlyHint: true },
      },
      run: async (args) => textResult(await source.get(sourceInputs.scripts_get.parse(args))),
    },
    scripts_search: {
      needs: ['scripts_get'],
      config: {
        description: sourceDescriptions.scripts_search,
        inputSchema: sourceInputs.scripts_search,
        annotations: { readOnlyHint: true },
      },
      run: async (args, signal) => textResult(await source.find(sourceInputs.scripts_search.parse(args), signal)),
    },
    scripts_edit: {
      needs: ['scripts_get', 'scripts_write'],
      config: {
        description: sourceDescriptions.scripts_edit,
        inputSchema: sourceInputs.scripts_edit,
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      run: async (args) => textResult(await source.edit(sourceInputs.scripts_edit.parse(args))),
    },
    scripts_replace_lines: {
      needs: ['scripts_get', 'scripts_write'],
      config: {
        description: sourceDescriptions.scripts_replace_lines,
        inputSchema: sourceInputs.scripts_replace_lines,
        annotations: { readOnlyHint: false, destructiveHint: true },
      },
      run: async (args) => textResult(await source.replaceLines(sourceInputs.scripts_replace_lines.parse(args))),
    },
    scripts_write: forward('scripts_write', {
      title: 'Write script',
      description:
        'Create or update a userscript from source code. The code must include a ==UserScript== metadata block. ' +
        'With `id`, that script is updated. Without `id`, a script with the same @name and @namespace is updated, otherwise a new script is created.',
      annotations: { idempotentHint: true },
    }),
    scripts_set_enabled: forward('scripts_set_enabled', {
      title: 'Enable or disable script',
      description: 'Enable or disable a userscript.',
      annotations: { idempotentHint: true },
    }),
    scripts_delete: forward('scripts_delete', {
      title: 'Delete script',
      description: 'Permanently remove a userscript.',
      annotations: { destructiveHint: true },
    }),
    scripts_test_match: forward('scripts_test_match', {
      title: 'Test script match',
      description:
        'Ask whether a userscript would be injected at a URL, using the same matcher Violentmonkey uses. ' +
        'Takes full source rather than an id, so it works before the script is installed.',
      annotations: { readOnlyHint: true },
    }),
    tabs_list: forward('tabs_list', {
      title: 'List granted tabs',
      description:
        'List the browser tabs the user has granted to the agent. Empty until the user grants a tab in Violentmonkey; ' +
        'when empty, call vm_status and give the user the URL it returns.',
      annotations: { readOnlyHint: true },
    }),
    tab_scripts: forward('tab_scripts', {
      title: 'List scripts injected in a tab',
      description:
        'Report what Violentmonkey attempted to run on a granted tab, including scripts that failed to inject. ' +
        'A script missing from the list did not run; use scripts_list and scripts_test_match to find out why.',
      annotations: { readOnlyHint: true },
    }),
    tab_reload: forward('tab_reload', {
      title: 'Reload tab',
      description:
        'Reload a granted tab so Violentmonkey re-injects its scripts. Returns the new loadId, ' +
        'which can be passed to script_logs as sinceLoadId.',
      annotations: { idempotentHint: true },
    }),
    script_logs: forward('script_logs', {
      title: 'Read script logs',
      description:
        'Read what a userscript logged with GM_log on a granted tab. The script must declare @grant GM_log. ' +
        'Logs are captured only while Violentmonkey is connected. Poll with afterSeq, or pass sinceLoadId to read one document.',
      annotations: { readOnlyHint: true },
    }),
    script_handlers: forward('script_handlers', {
      title: 'List callable script handlers',
      description:
        'List named handlers that userscripts registered with GM.mcp.register in a granted tab, per script and frame, ' +
        'with their descriptions and input schemas. The script must declare @grant GM.mcp or GM_mcp. Grant and reload the tab first.',
      annotations: { readOnlyHint: true },
    }),
    script_call: forward('script_call', {
      title: 'Call a userscript handler',
      description:
        'Invoke a named userscript handler in a granted tab with JSON params. It may have side effects. ' +
        'The handler validates params itself; inputSchema is only a hint. ' +
        'Inspect result.status for script success or failure. wait=false returns immediately; poll script_results afterwards. ' +
        'The handler may add reports to the call, also after it settled; read them with script_results and the callId. ' +
        'A timeout does not stop execution. Reusing a retained callId with the same script, frame, handler and params does not execute again; ' +
        'deduplication ends when the result is evicted or the session ends. Do not automatically retry side effects with a new callId.',
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
    }),
    script_results: forward('script_results', {
      title: 'Read script results',
      description:
        'Read retained calls and reports in a granted tab, ordered by seq. Reports come from GM.mcp.report or a handler\'s ' +
        'call-bound report and carry the callId of their call, if any. Filter by callId (the call and its reports) or scriptId, ' +
        'or poll with afterSeq. Results are held in memory for up to five minutes with entry and size limits; dropped is cumulative. ' +
        'Revocation, tab close or disconnect clears them. Reading does not consume results.',
      annotations: { readOnlyHint: true },
    }),
  };
}
