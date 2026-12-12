import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  CloseCode,
  ErrorCode,
  PROTOCOL_VERSION,
  ProofLabel,
  SECRET_BYTES,
  ToolCallError,
  proofMessage,
  type ChallengeMessage,
  type HelloMessage,
  type ReadyMessage,
  type ProviderMethod,
} from '@violentmonkey/mcp-protocol';
import {
  clientMessage,
  helloV1Message,
  isProviderMethod,
  provider,
} from '@violentmonkey/mcp-protocol/schemas';

/**
 * Protocol versions the server accepts. Protocol 1 (token sent in `hello`, server not
 * authenticated) is kept for extensions that have not updated yet.
 */
export const SUPPORTED_PROTOCOLS = [1, PROTOCOL_VERSION] as const;
const MIN_PROTOCOL = Math.min(...SUPPORTED_PROTOCOLS);
const MAX_PROTOCOL = Math.max(...SUPPORTED_PROTOCOLS);

export interface Peer {
  send(data: string): void;
  close(code: number, reason?: string): void;
}

export interface PeerHandler {
  message(data: string): void;
  close(): void;
}

export interface SessionOptions {
  token: string;
  /** Pairing key K loaded at startup (from `--pair-file`). */
  pairingKey?: string;
  /** Whether pairing keys survive a restart; reported to the client as `persistent`. */
  persistent?: boolean;
  /** Called synchronously when a new pairing key is accepted. Throwing rejects the pairing. */
  savePairingKey?: (key: string) => void;
  server: { name: string; version: string };
  readonly?: boolean;
  callTimeoutMs?: number;
  helloTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export interface SessionStatus {
  connected: boolean;
  readonly: boolean;
  client?: { name: string; version: string };
  /** Protocol version of the current connection. */
  protocol?: number;
  tools: ProviderMethod[];
  /**
   * Why the last connection attempt was refused, when that was a version mismatch. Written by
   * the server (the peer only contributes an integer), so it is safe to show to the agent.
   */
  lastError?: { code: 'unsupported_protocol'; protocol: number; message: string };
}

interface Connection {
  peer: Peer;
  protocol: number;
  client: { name: string; version: string };
  tools: Set<ProviderMethod>;
  idleTimer?: NodeJS.Timeout;
}

interface Pending {
  conn: Connection;
  resolve: (value: unknown) => void;
  reject: (error: ToolCallError) => void;
  timer: NodeJS.Timeout;
}

export function safeEqual(a: string, b: string) {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

function proof(secret: string, label: ProofLabel, nonceC: string, nonceS: string) {
  return createHmac('sha256', secret).update(proofMessage(label, nonceC, nonceS)).digest('base64url');
}

/** Peer state between `hello` and `auth`. */
interface Handshake {
  hello: HelloMessage;
  secret: string;
  nonceS: string;
}

export class Session {
  private conn?: Connection;
  private pending = new Map<string, Pending>();
  private listeners = new Set<() => void>();
  private nextId = 0;
  private connectionEpoch = 0;

  /** Changes for every accepted replacement/disconnect, even when source bytes are equal. */
  get epoch() {
    return this.connectionEpoch;
  }
  private pairingKey?: string;
  private lastError?: SessionStatus['lastError'];

  constructor(private options: SessionOptions) {
    this.pairingKey = options.pairingKey;
  }

  get status(): SessionStatus {
    const { conn } = this;
    return {
      connected: !!conn,
      readonly: !!this.options.readonly,
      client: conn?.client,
      protocol: conn?.protocol,
      tools: conn ? [...conn.tools] : [],
      lastError: this.lastError,
    };
  }

  onChange(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }

  accept(peer: Peer): PeerHandler {
    let conn: Connection | undefined;
    let handshake: Handshake | undefined;
    let closed = false;

    // Covers the whole handshake (hello, challenge, auth), not just the first frame.
    const helloTimer = setTimeout(() => {
      if (!conn) peer.close(CloseCode.Malformed, 'handshake timeout');
    }, this.options.helloTimeoutMs ?? 5000);

    const fail = (code: number, reason: string) => {
      clearTimeout(helloTimer);
      closed = true;
      peer.close(code, reason);
    };

    const resetIdle = () => {
      if (!conn) return;
      clearTimeout(conn.idleTimer);
      conn.idleTimer = setTimeout(
        () => peer.close(CloseCode.Closed, 'idle timeout'),
        this.options.idleTimeoutMs ?? 60_000,
      );
    };

    const onHello = (msg: HelloMessage) => {
      let secret: string;
      if (msg.mode === 'pair') {
        secret = this.options.token;
      } else if (this.pairingKey) {
        secret = this.pairingKey;
      } else {
        fail(CloseCode.PairingInvalid, 'not paired');
        return;
      }
      const nonceS = randomBytes(SECRET_BYTES).toString('base64url');
      handshake = { hello: msg, secret, nonceS };
      const challenge: ChallengeMessage = {
        type: 'challenge',
        nonceS,
        proofS: proof(secret, ProofLabel.Server, msg.nonceC, nonceS),
        persistent: !!this.options.persistent,
      };
      peer.send(JSON.stringify(challenge));
    };

    const onAuth = ({ hello, secret, nonceS }: Handshake, proofC: string, key?: string) => {
      const pairing = hello.mode === 'pair';
      if (!safeEqual(proofC, proof(secret, ProofLabel.Client, hello.nonceC, nonceS))) {
        fail(pairing ? CloseCode.Unauthorized : CloseCode.PairingInvalid, 'unauthorized');
        return;
      }
      if (pairing !== (key !== undefined)) {
        fail(CloseCode.Malformed, pairing ? 'missing pairing key' : 'unexpected pairing key');
        return;
      }
      if (key !== undefined) {
        try {
          this.options.savePairingKey?.(key);
        } catch {
          // Not a client error: close with a non-terminal code so it pairs again later.
          fail(1011, 'cannot save pairing key');
          return;
        }
        this.pairingKey = key;
      }
      establish(hello, PROTOCOL_VERSION);
    };

    const establish = (hello: { client: Connection['client']; tools: string[] }, protocol: number) => {
      clearTimeout(helloTimer);
      const accepted = new Set(hello.tools.filter(isProviderMethod).filter((name) => this.isAllowed(name)));
      conn = { peer, protocol, client: hello.client, tools: accepted };
      this.lastError = undefined;
      this.replace(conn);
      const ready: ReadyMessage = {
        type: 'ready',
        protocol,
        server: this.options.server,
        tools: [...accepted],
      };
      peer.send(JSON.stringify(ready));
      resetIdle();
    };

    /** Protocol 1: the token is compared directly; there is no challenge and no pairing. */
    const onHelloV1 = (json: unknown) => {
      const parsed = helloV1Message.safeParse(json);
      if (!parsed.success) {
        fail(CloseCode.Malformed, 'invalid message');
        return;
      }
      if (!safeEqual(parsed.data.token, this.options.token)) {
        fail(CloseCode.Unauthorized, 'unauthorized');
        return;
      }
      establish(parsed.data, 1);
    };

    const onUnsupported = (protocol: number) => {
      this.lastError = {
        code: 'unsupported_protocol',
        protocol,
        message: this.versionMessage(protocol),
      };
      this.emit();
      // Machine-readable for clients: "unsupported protocol; supported <min>-<max>".
      fail(CloseCode.UnsupportedVersion, `unsupported protocol; supported ${MIN_PROTOCOL}-${MAX_PROTOCOL}`);
    };

    return {
      message: (data) => {
        if (closed) return;
        let json: unknown;
        try {
          json = JSON.parse(data);
        } catch {
          fail(CloseCode.Malformed, 'invalid json');
          return;
        }
        if (!conn && !handshake && (json as { type?: unknown })?.type === 'hello') {
          // Dispatched on the version before the schema, so every version gets a precise answer.
          const { protocol } = json as { protocol?: unknown };
          if (protocol === 1) {
            onHelloV1(json);
            return;
          }
          if (typeof protocol === 'number' && Number.isSafeInteger(protocol) && protocol !== PROTOCOL_VERSION) {
            onUnsupported(protocol);
            return;
          }
        }
        const parsed = clientMessage.safeParse(json);
        if (!parsed.success) {
          fail(CloseCode.Malformed, 'invalid message');
          return;
        }
        const msg = parsed.data;

        if (!conn) {
          if (!handshake && msg.type === 'hello') onHello(msg);
          else if (handshake && msg.type === 'auth') onAuth(handshake, msg.proofC, msg.key);
          else fail(CloseCode.Malformed, handshake ? 'expected auth' : 'expected hello');
          return;
        }

        resetIdle();
        switch (msg.type) {
          case 'ping':
            peer.send(JSON.stringify({ type: 'pong' }));
            break;
          case 'result': {
            const entry = this.pending.get(msg.id);
            if (!entry || entry.conn !== conn) return;
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            if (msg.ok) entry.resolve(msg.data);
            else entry.reject(new ToolCallError(msg.error.code, msg.error.message));
            break;
          }
          case 'hello':
          case 'auth':
            peer.close(CloseCode.Malformed, `unexpected ${msg.type}`);
            break;
        }
      },
      close: () => {
        closed = true;
        clearTimeout(helloTimer);
        if (conn) this.drop(conn);
      },
    };
  }

  private replace(next: Connection) {
    const prev = this.conn;
    this.conn = next;
    this.connectionEpoch++;
    if (prev) {
      this.rejectPending(prev, 'Violentmonkey connection was replaced');
      clearTimeout(prev.idleTimer);
      prev.peer.close(CloseCode.Replaced, 'replaced');
    }
    this.emit();
  }

  private drop(conn: Connection) {
    clearTimeout(conn.idleTimer);
    this.rejectPending(conn, 'Violentmonkey disconnected');
    if (this.conn === conn) {
      this.conn = undefined;
      this.connectionEpoch++;
      this.emit();
    }
  }

  private rejectPending(conn: Connection, message: string) {
    for (const [id, entry] of this.pending) {
      if (entry.conn !== conn) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(new ToolCallError(ErrorCode.NotConnected, message));
    }
  }

  private versionMessage(protocol: number) {
    const { name, version } = this.options.server;
    const range = `${MIN_PROTOCOL}-${MAX_PROTOCOL}`;
    if (protocol > MAX_PROTOCOL) {
      return (
        `Violentmonkey tried to connect with protocol ${protocol}, but this server (${name} ${version}) ` +
        `only supports protocols ${range}. Update the MCP server (for example run ${name}@latest) and restart it.`
      );
    }
    return (
      `Violentmonkey tried to connect with protocol ${protocol}, which this server (${name} ${version}) ` +
      `no longer supports (supported: ${range}). Update Violentmonkey.`
    );
  }

  /**
   * Closes with 1001 (going away), which is not terminal: the client keeps reconnecting and
   * resumes with the next server if it kept the pairing (`--pair-file`), or gets 4005 if not.
   */
  disconnect() {
    this.conn?.peer.close(1001, 'server closing');
  }

  isAllowed(name: ProviderMethod) {
    return !this.options.readonly || provider[name].readOnly;
  }

  async callTool(name: ProviderMethod, params: unknown, expectedEpoch?: number): Promise<unknown> {
    if (expectedEpoch !== undefined && expectedEpoch !== this.epoch) {
      throw new ToolCallError(ErrorCode.NotConnected, 'Extension connection changed before tool dispatch.');
    }
    if (!this.isAllowed(name)) {
      throw new ToolCallError(ErrorCode.Denied, `${name} is disabled in read-only mode`);
    }
    const { conn } = this;
    if (!conn) {
      const hint = this.lastError ? ` ${this.lastError.message}` : '';
      throw new ToolCallError(ErrorCode.NotConnected, `Violentmonkey is not connected.${hint}`);
    }
    if (!conn.tools.has(name)) {
      throw new ToolCallError(
        ErrorCode.NotConnected,
        `Connected Violentmonkey does not support ${name}`,
      );
    }
    const id = `c_${++this.nextId}`;
    const data = await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ToolCallError(ErrorCode.Timeout, 'Violentmonkey did not respond in time'));
      }, this.options.callTimeoutMs ?? 30_000);
      this.pending.set(id, { conn, resolve, reject, timer });
      conn.peer.send(JSON.stringify({ type: 'call', id, tool: name, params }));
    });
    const output = provider[name].output.safeParse(data);
    if (!output.success) {
      throw new ToolCallError(
        ErrorCode.BadResponse,
        `Invalid response from Violentmonkey: ${output.error.message}`,
      );
    }
    return output.data;
  }
}
