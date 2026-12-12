import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { ErrorCode, ToolCallError } from '@violentmonkey/mcp-protocol';
import { z } from 'zod';
import { createMcpTools } from './mcp-tools';
import type { Session } from './session';
import { SourceTools } from './source-tools';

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

  const registered = Object.entries(createMcpTools(session, source)).map(([name, { needs, config, run }]) => ({
    needs,
    tool: server.registerTool(name, config, async (args: unknown, { signal }): Promise<CallToolResult> => {
      try {
        return await run(args, signal);
      } catch (e) {
        if (e instanceof ToolCallError) return errorResult(e.code, e.message);
        return errorResult(ErrorCode.Internal, e instanceof Error ? e.message : String(e));
      }
    }),
  }));

  const sync = () => {
    source.reset();
    const { tools: accepted } = session.status;
    for (const { needs, tool } of registered) {
      const enabled = needs.every((name) => accepted.includes(name));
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
