import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach } from 'vitest';
import { createMcpServer } from '../src/mcp';
import { Session } from '../src/session';

const metadata = '// ==UserScript==\n// @name Fixture\n// ==/UserScript==\n';
const cleanup: Array<() => Promise<unknown> | void> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

export async function fixture(options: { readonly?: boolean; code?: string } = {}) {
  let code = options.code ?? metadata + 'const x = 1;\nconst x2 = 2;\n';
  const writes: unknown[] = [];
  const control: {
    beforeRead?: (count: number) => void;
    beforeWrite?: () => void;
    failAfterWrite?: boolean;
    delayWrite?: Promise<void>;
  } = {};
  let readCount = 0;
  const session = new Session({ token: 'test', server: { name: 'fixture', version: '1' }, readonly: options.readonly });
  const connectExtension = (names = ['scripts_get', 'scripts_write']) => {
    const handler = session.accept({
      send(data) {
        const request = JSON.parse(data);
        if (request.type !== 'call') return;
        queueMicrotask(async () => {
          try {
            const script = { id: request.params.id, name: 'Fixture', enabled: true, matches: [] };
            let result;
            if (request.tool === 'scripts_get') {
              readCount++;
              control.beforeRead?.(readCount);
              result = { script: { ...script, code } };
            } else {
              writes.push(request.params);
              if (control.delayWrite) await control.delayWrite;
              control.beforeWrite?.();
              code = request.params.code;
              if (control.failAfterWrite) throw new Error('Fixture feedback failed after save.');
              result = { script, created: false };
            }
            handler.message(JSON.stringify({ type: 'result', id: request.id, ok: true, data: result }));
          } catch (error) {
            handler.message(JSON.stringify({ type: 'result', id: request.id, ok: false,
              error: { code: 409, message: (error as Error).message } }));
          }
        });
      },
      close() {},
    });
    handler.message(JSON.stringify({
      type: 'hello', protocol: 1, token: 'test', client: { name: 'fixture', version: '1' }, tools: names,
    }));
    cleanup.push(() => handler.close());
    return handler;
  };
  connectExtension();
  const adapter = createMcpServer(session, { version: 'fixture', connectUrl: 'https://example.invalid' });
  const client = new Client({ name: 'test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await adapter.server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanup.push(async () => { adapter.dispose(); await client.close(); await adapter.server.close(); });
  const call = async (name: string, args: Record<string, unknown>) => {
    const raw = await client.callTool({ name, arguments: args });
    if (!Array.isArray(raw.content)) throw new Error('Expected ordinary tool content.');
    const result = raw as CallToolResult;
    return {
      ...result,
      text: (result.content as Array<{ type: string; text?: string }>).map(item => item.text ?? '').join('\n'),
    };
  };
  return { call, client, session, connectExtension, writes, control, get code() { return code; }, set code(value) { code = value; } };
}