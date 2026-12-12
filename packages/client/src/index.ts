import {
  CloseCode,
  ErrorCode,
  PROTOCOL_VERSION,
  ProofLabel,
  SECRET_BYTES,
  SECRET_PATTERN,
  ToolCallError,
  proofMessage,
  type ServerMessage,
  type ProviderInput,
  type ProviderMethod,
  type ProviderOutput,
} from '@violentmonkey/mcp-protocol';

export type ClientStatus = 'idle' | 'connecting' | 'open' | 'closed';

export type ProviderHandler<N extends ProviderMethod> = (
  params: ProviderInput<N>,
) => ProviderOutput<N> | Promise<ProviderOutput<N>>;

type SocketLike = Pick<
  WebSocket,
  'onopen' | 'onmessage' | 'onclose' | 'onerror' | 'send' | 'close'
>;

export interface PairedInfo {
  /** The pairing key K. Store it with the port to reconnect later via `{ pairingKey }`. */
  pairingKey: string;
  /** Whether the server keeps K across restarts (`--pair-file`). */
  persistent: boolean;
}

interface BaseOptions {
  port: number;
  host?: string;
  info: { name: string; version: string };
  WebSocket?: new (url: string) => SocketLike;
  heartbeatMs?: number;
  reconnect?: {
    minMs?: number;
    maxMs?: number;
    /**
     * Stop retrying when no connection succeeded for this long, counted from `connect()` or from
     * losing the last connection. The client then ends `closed` with `closeCode` undefined and
     * keeps its pairing key. Default: 5 minutes; `Infinity` retries forever.
     */
    giveUpAfterMs?: number;
  };
}

export type ClientOptions = BaseOptions &
  (
    | { /** Connect token from the connect URL: pairs and generates a new pairing key. */ token: string; pairingKey?: undefined }
    | { /** Pairing key from an earlier `paired` event: resumes without the token. */ pairingKey: string; token?: undefined }
  );

const TERMINAL_CODES = new Set<number>(Object.values(CloseCode));

const encoder = new TextEncoder();

function base64url(bytes: Uint8Array) {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function randomSecret() {
  return base64url(crypto.getRandomValues(new Uint8Array(SECRET_BYTES)));
}

async function hmacKey(secret: string) {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

async function sign(key: CryptoKey, label: ProofLabel, nonceC: string, nonceS: string) {
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(proofMessage(label, nonceC, nonceS)));
  return base64url(new Uint8Array(mac));
}

function decodeSecret(value: string) {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/') + '=');
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

export function createClient(options: ClientOptions) {
  if (!options.token === !options.pairingKey) {
    throw new TypeError('Pass exactly one of `token` and `pairingKey`');
  }
  const heartbeatMs = options.heartbeatMs ?? 20_000;
  const minDelay = options.reconnect?.minMs ?? 1000;
  const maxDelay = options.reconnect?.maxMs ?? 30_000;
  const giveUpAfter = options.reconnect?.giveUpAfterMs ?? 5 * 60_000;
  const url = `ws://${options.host ?? '127.0.0.1'}:${options.port}/ws`;

  const handlers = new Map<string, (params: any) => unknown>();
  const listeners = new Set<(status: ClientStatus) => void>();
  const pairedListeners = new Set<(info: PairedInfo) => void>();
  const retryListeners = new Set<(at: number | undefined) => void>();
  let status: ClientStatus = 'idle';
  // After a successful pair, reconnects resume with K and never send the token again.
  let pairingKey = options.pairingKey;
  let persistent: boolean | undefined;
  let closeCode: number | undefined;
  let closeReason: string | undefined;
  let socket: SocketLike | undefined;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  /** When the next reconnect attempt is due, while one is scheduled. */
  let retryAt: number | undefined;
  let attempts = 0;
  /** When the client started retrying without a successful connection. */
  let retryingSince = 0;
  let lastSeen = 0;
  let stopped = true;

  function setStatus(next: ClientStatus) {
    if (status === next) return;
    status = next;
    for (const listener of listeners) listener(next);
  }

  function setRetryAt(next: number | undefined) {
    if (retryAt === next) return;
    retryAt = next;
    for (const listener of retryListeners) listener(next);
  }

  function cancelRetry() {
    clearTimeout(retryTimer);
    retryTimer = undefined;
    setRetryAt(undefined);
  }

  function stopHeartbeat() {
    clearInterval(heartbeat);
    heartbeat = undefined;
  }

  function scheduleReconnect() {
    if (Date.now() - retryingSince >= giveUpAfter) {
      stopped = true;
      closeReason = 'gave up reconnecting';
      setStatus('closed');
      return;
    }
    const delay = Math.min(maxDelay, minDelay * 2 ** attempts);
    attempts += 1;
    retryTimer = setTimeout(open, delay);
    setRetryAt(Date.now() + delay);
  }

  /** Starts over: a fresh backoff and give-up window, and an attempt right away. */
  function connect() {
    cancelRetry();
    stopped = false;
    closeCode = undefined;
    closeReason = undefined;
    attempts = 0;
    retryingSince = Date.now();
    lastSeen = Date.now();
    open();
  }

  async function runCall(ws: SocketLike, id: string, tool: string, params: unknown) {
    const reply = (body: object) => ws.send(JSON.stringify({ type: 'result', id, ...body }));
    const handler = handlers.get(tool);
    if (!handler) {
      return reply({
        ok: false,
        error: { code: ErrorCode.NotFound, message: `Tool ${tool} is not supported` },
      });
    }
    try {
      reply({ ok: true, data: await handler(params) });
    } catch (e) {
      const error =
        e instanceof ToolCallError
          ? { code: e.code, message: e.message }
          : { code: ErrorCode.Internal, message: e instanceof Error ? e.message : String(e) };
      reply({ ok: false, error });
    }
  }

  /** Ends the client for good, e.g. after the server failed to authenticate. */
  function terminate(ws: SocketLike, code: number, reason: string) {
    if (socket !== ws) return;
    socket = undefined;
    stopHeartbeat();
    stopped = true;
    closeCode = code;
    closeReason = reason;
    setStatus('closed');
    ws.close(code, reason);
  }

  function open() {
    if (stopped) return;
    retryTimer = undefined;
    setRetryAt(undefined);
    setStatus('connecting');
    const Impl = options.WebSocket ?? WebSocket;
    const ws = new Impl(url);
    socket = ws;

    const secret = pairingKey ?? options.token!;
    const mode = pairingKey ? 'resume' : 'pair';
    const nonceC = randomSecret();
    let phase: 'hello' | 'auth' | 'open' = 'hello';
    let newKey: string | undefined;
    let challengePersistent = false;
    // Messages are handled in order even though verifying a proof is asynchronous.
    let queue = Promise.resolve();

    const onChallenge = async (msg: Extract<ServerMessage, { type: 'challenge' }>) => {
      const valid =
        typeof msg.nonceS === 'string' &&
        typeof msg.proofS === 'string' &&
        SECRET_PATTERN.test(msg.nonceS) &&
        SECRET_PATTERN.test(msg.proofS) &&
        msg.nonceS !== nonceC;
      const key = await hmacKey(secret);
      // `verify` compares in constant time.
      const ok =
        valid &&
        (await crypto.subtle.verify(
          'HMAC',
          key,
          decodeSecret(msg.proofS),
          encoder.encode(proofMessage(ProofLabel.Server, nonceC, msg.nonceS)),
        ));
      if (socket !== ws) return;
      if (!ok) {
        terminate(ws, CloseCode.ServerUnauthenticated, 'server failed to authenticate');
        return;
      }
      phase = 'auth';
      challengePersistent = msg.persistent === true;
      if (mode === 'pair') newKey = randomSecret();
      const proofC = await sign(key, ProofLabel.Client, nonceC, msg.nonceS);
      if (socket !== ws) return;
      ws.send(JSON.stringify({ type: 'auth', proofC, ...(newKey && { key: newKey }) }));
    };

    const onReady = () => {
      phase = 'open';
      attempts = 0;
      retryingSince = 0;
      persistent = challengePersistent;
      setStatus('open');
      if (newKey) {
        pairingKey = newKey;
        const info: PairedInfo = { pairingKey: newKey, persistent: challengePersistent };
        for (const listener of pairedListeners) listener(info);
      }
      stopHeartbeat();
      heartbeat = setInterval(() => {
        if (Date.now() - lastSeen > heartbeatMs * 3) {
          ws.close();
          return;
        }
        ws.send(JSON.stringify({ type: 'ping' }));
      }, heartbeatMs);
    };

    const onMessage = async (msg: ServerMessage) => {
      if (socket !== ws) return;
      if (phase === 'hello') {
        // Nothing but a valid challenge is acceptable from an unauthenticated server.
        if (msg.type === 'challenge') await onChallenge(msg);
        else terminate(ws, CloseCode.ServerUnauthenticated, 'expected challenge');
      } else if (phase === 'auth') {
        if (msg.type === 'ready') onReady();
        else terminate(ws, CloseCode.Malformed, 'expected ready');
      } else if (msg.type === 'call') {
        void runCall(ws, msg.id, msg.tool, msg.params);
      }
    };

    ws.onopen = () => {
      ws.send(
        JSON.stringify({
          type: 'hello',
          protocol: PROTOCOL_VERSION,
          mode,
          nonceC,
          client: options.info,
          tools: [...handlers.keys()],
        }),
      );
    };

    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      lastSeen = Date.now();
      let msg: ServerMessage;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      queue = queue.then(() => onMessage(msg)).catch(() => {
        terminate(ws, CloseCode.ServerUnauthenticated, 'handshake failed');
      });
    };

    ws.onclose = (event) => {
      if (socket !== ws) return;
      socket = undefined;
      stopHeartbeat();
      if (stopped) return;
      if (TERMINAL_CODES.has(event.code)) {
        stopped = true;
        closeCode = event.code;
        closeReason = event.reason;
        setStatus('closed');
        return;
      }
      setStatus('connecting');
      retryingSince ||= Date.now();
      scheduleReconnect();
    };
  }

  return {
    get status() {
      return status;
    },
    /** Close code that stopped the client, including `CloseCode.ServerUnauthenticated`. */
    get closeCode() {
      return closeCode;
    },
    /**
     * Reason sent with `closeCode`. For 4004 the server sends `unsupported protocol; supported <min>-<max>`.
     * Not authenticated: an impostor can send anything here, so display it as plain text only.
     */
    get closeReason() {
      return closeReason;
    },
    /** The pairing key in use: the one passed in, or the one generated by the last pair. */
    get pairingKey() {
      return pairingKey;
    },
    /** `persistent` from the last successful handshake, or undefined before one. */
    get persistent() {
      return persistent;
    },
    handle<N extends ProviderMethod>(name: N, handler: ProviderHandler<N>) {
      handlers.set(name, handler);
    },
    /** When the next reconnect attempt is due (ms since epoch), while one is scheduled. */
    get retryAt() {
      return retryAt;
    },
    on: ((event: 'status' | 'paired' | 'retry', listener: (arg: any) => void) => {
      const set: Set<(arg: any) => void> =
        event === 'paired' ? pairedListeners : event === 'retry' ? retryListeners : listeners;
      set.add(listener);
      return () => {
        set.delete(listener);
      };
    }) as {
      (event: 'status', listener: (status: ClientStatus) => void): () => void;
      /** Fired once a pair succeeds, with the new pairing key and whether the server persists it. */
      (event: 'paired', listener: (info: PairedInfo) => void): () => void;
      /** Fired when `retryAt` changes: a reconnect is scheduled, starts, or is cancelled. */
      (event: 'retry', listener: (at: number | undefined) => void): () => void;
    },
    connect() {
      if (stopped) connect();
    },
    /**
     * Connects now with a fresh backoff and give-up window: skips a scheduled retry, or resumes
     * a client that gave up or was closed. Does nothing while connected or mid-attempt.
     */
    retry() {
      if (stopped || retryAt !== undefined) connect();
    },
    close() {
      stopped = true;
      cancelRetry();
      stopHeartbeat();
      const ws = socket;
      socket = undefined;
      ws?.close(CloseCode.Closed, 'client closing');
      setStatus('closed');
    },
  };
}

export type McpClient = ReturnType<typeof createClient>;
export { CloseCode, ToolCallError, ErrorCode } from '@violentmonkey/mcp-protocol';
