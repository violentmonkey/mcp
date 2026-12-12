import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ErrorCode, ToolCallError } from '@violentmonkey/mcp-protocol';
import { toolNames, tools } from '@violentmonkey/mcp-protocol/schemas';
import { z } from 'zod';
import type { Session } from './session';
import { SourceTools, sourceInputs, sourceDescriptions } from './source-tools';

export interface McpOptions {
  version: string;
  connectUrl: string;
  browser?: string;
}

const statusOutput = z.object({
  connected: z.boolean(),
  readonly: z.boolean(),
  client: z.object({ name: z.string(), version: z.string() }).optional(),
  protocol: z.number().int().optional().describe('Wire protocol version of the extension connection'),
  tools: z.array(z.string()),
  lastError: z
    .object({ code: z.literal('unsupported_protocol'), protocol: z.number().int(), message: z.string() })
    .optional()
    .describe('Why the last connection attempt failed, if the extension and server versions do not match'),
  serverVersion: z.string(),
  connectUrl: z.string(),
  connectCommand: z.string().optional().describe('Shell command that opens connectUrl'),
  connectHint: z.string().optional(),
});

function errorResult(code: number, message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: `[${code}] ${message}` }] };
}

export function createMcpServer(session: Session, options: McpOptions) {
  const server = new McpServer({ name: '@violentmonkey/mcp', version: options.version });
  const source = new SourceTools(session);

  server.registerTool(
    'vm_status',
    {
      title: 'Violentmonkey status',
      description:
        'Check whether Violentmonkey is connected. If not, returns a URL the user must open in their browser to authorize the connection. ' +
        'If lastError is set, the extension and server versions do not match: show its message to the user.',
      inputSchema: z.object({}),
      outputSchema: statusOutput,
      annotations: { readOnlyHint: true },
    },
    () => {
      const status = session.status;
      const structuredContent = {
        ...status,
        serverVersion: options.version,
        connectUrl: options.connectUrl,
        ...options.browser && !status.connected && {
          // Quote the URL unless the placeholder is already quoted: it contains `&`.
          connectCommand: options.browser.replace(/(["']?)\{url\}\1/g, (_, quote: string) =>
            `${quote || '"'}${options.connectUrl}${quote || '"'}`),
          connectHint: 'Show the user connectUrl as a link and connectCommand in a code block.',
        },
      };
      return {
        content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
        structuredContent,
      };
    },
  );

  const registered = toolNames.filter((name) => session.isAllowed(name)).map((name) => {
    const def = tools[name];
    return {
      name,
      tool: server.registerTool(
        name,
        {
          title: def.title,
          description: name === 'scripts_get' ? sourceDescriptions.scripts_get : def.description,
          inputSchema: name === 'scripts_get' ? sourceInputs.scripts_get : def.input,
          ...name !== 'scripts_get' && { outputSchema: def.output },
          annotations: def.annotations,
        },
        async (args: unknown): Promise<CallToolResult> => {
          try {
            if (name === 'scripts_get') {
              const text = await source.get(sourceInputs.scripts_get.parse(args));
              return { content: [{ type: 'text', text }] };
            }
            const structuredContent = await session.callTool(name, args);
            return {
              content: [{ type: 'text', text: JSON.stringify(structuredContent) }],
              structuredContent: z.record(z.string(), z.unknown()).parse(structuredContent),
            };
          } catch (e) {
            if (e instanceof ToolCallError) return errorResult(e.code, e.message);
            return errorResult(ErrorCode.Internal, e instanceof Error ? e.message : String(e));
          }
        },
      ),
    };
  });

  const local = [
    {
      name: 'scripts_search', input: sourceInputs.scripts_search, write: false,
      run: (args: unknown, signal: AbortSignal) => source.find(sourceInputs.scripts_search.parse(args), signal),
    },
    {
      name: 'scripts_edit', input: sourceInputs.scripts_edit, write: true,
      run: (args: unknown) => source.edit('scripts_edit', args),
    },
    {
      name: 'scripts_replace_lines', input: sourceInputs.scripts_replace_lines, write: true,
      run: (args: unknown) => source.edit('scripts_replace_lines', args),
    },
  ].map(({ name, input, run, write }) => ({
    name, write,
    tool: server.registerTool(name, {
      description: sourceDescriptions[name as keyof typeof sourceDescriptions],
      inputSchema: input,
      annotations: { readOnlyHint: !write, ...write && { destructiveHint: true } },
    }, async (args: unknown, { signal }: { signal: AbortSignal }): Promise<CallToolResult> => {
      try {
        return { content: [{ type: 'text', text: await run(args, signal) }] };
      } catch (e) {
        if (e instanceof ToolCallError) return errorResult(e.code, e.message);
        return errorResult(ErrorCode.Internal, e instanceof Error ? e.message : String(e));
      }
    }),
  }));

  const sync = () => {
    source.reset();
    const { tools: accepted } = session.status;
    for (const { tool, write } of local) {
      const enabled = accepted.includes('scripts_get') && (!write || accepted.includes('scripts_write'));
      if (enabled !== tool.enabled) {
        if (enabled) tool.enable();
        else tool.disable();
      }
    }
    for (const { name, tool } of registered) {
      const enabled = accepted.includes(name);
      if (enabled !== tool.enabled) {
        if (enabled) tool.enable();
        else tool.disable();
      }
    }
  };
  sync();
  const unsubscribe = session.onChange(sync);

  return {
    server,
    dispose: () => {
      unsubscribe();
      void source.dispose();
    },
  };
}
