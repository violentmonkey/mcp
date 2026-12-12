import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { serve } from '@hono/node-server';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { WebSocketServer } from 'ws';
import { createBridge } from './bridge';
import { createMcpServer } from './mcp';
import { loadPairingKey, preparePairFile, savePairingKey } from './pairing';
import { Session } from './session';

export interface StartOptions {
  port: number;
  host?: string;
  token?: string;
  transport?: 'stdio' | 'http';
  readonly?: boolean;
  allowNoOrigin?: boolean;
  callTimeoutMs?: number;
  /**
   * Persist the extension's pairing key in this file (mode 0600) so it can reconnect after a
   * server restart without approving again. Off by default: the key is then kept in memory.
   */
  pairFile?: string;
  /** Command with a `{url}` placeholder that the agent shows for opening the connect URL. The server never runs it. */
  browser?: string;
}

export interface RunningServer {
  token: string;
  connectUrl: string;
  session: Session;
  close(): Promise<void>;
}

export function readVersion() {
  const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
  const pkg: { version?: string } = JSON.parse(raw);
  return pkg.version ?? '0.0.0';
}

export async function startServer(options: StartOptions): Promise<RunningServer> {
  const host = options.host ?? '127.0.0.1';
  const transport = options.transport ?? 'stdio';
  const token = options.token ?? randomBytes(32).toString('base64url');
  const version = readVersion();
  // TODO: the connect URL moves to /mcp_connect/ in 0.4.0.
  // `persistent=1` is a display hint for the approval page; the extension acts on `persistent`
  // in the authenticated `challenge`.
  const connectUrl =
    `https://violentmonkey.github.io/mcp_connect.html?port=${options.port}&token=${token}` +
    (options.pairFile ? '&persistent=1' : '');

  const { pairFile } = options;
  if (pairFile) preparePairFile(pairFile);
  const session = new Session({
    token,
    pairingKey: pairFile ? loadPairingKey(pairFile) : undefined,
    persistent: !!pairFile,
    savePairingKey: pairFile
      ? (key) => {
          try {
            savePairingKey(pairFile, key);
          } catch (e) {
            process.stderr.write(`Cannot write pair file ${pairFile}: ${(e as Error).message}\n`);
            throw e;
          }
        }
      : undefined,
    server: { name: '@violentmonkey/mcp', version },
    readonly: options.readonly,
    callTimeoutMs: options.callTimeoutMs,
  });

  const bridge = createBridge({
    session,
    host,
    mcp: { version, connectUrl, browser: options.browser },
    token,
    httpTransport: transport === 'http',
    allowNoOrigin: options.allowNoOrigin,
  });

  const httpServer = await new Promise<Server>((resolve, reject) => {
    const listening = serve({
      fetch: bridge.app.fetch,
      port: options.port,
      hostname: host,
      websocket: { server: new WebSocketServer({ noServer: true }) },
    });
    listening.once('error', reject);
    listening.once('listening', () => resolve(listening as Server));
  });

  let stdioClose: (() => Promise<void>) | undefined;
  if (transport === 'stdio') {
    const { server, dispose } = createMcpServer(session, { version, connectUrl, browser: options.browser });
    await server.connect(new StdioServerTransport());
    stdioClose = async () => {
      dispose();
      await server.close();
    };
  }

  return {
    token,
    connectUrl,
    session,
    async close() {
      session.disconnect();
      await stdioClose?.();
      await bridge.closeTransports();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeAllConnections();
      });
    },
  };
}
