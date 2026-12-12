# Design

## Goals

- Let an agent create, read, edit, and delete Violentmonkey scripts.
- Let an agent see what a script did in a tab — what ran, what failed, what it logged — so it can iterate instead of guessing.
- Lightweight: one `npx` command, no persistent state, no config files.
- The server defines what is allowed; the extension cannot add arbitrary tools.
- The user explicitly authorizes every connection, and every tab the agent may touch.

## Components

### `@violentmonkey/mcp-protocol`

Pure TypeScript, no I/O. Two entry points:

- `@violentmonkey/mcp-protocol`: constants (protocol version, error and close codes, `ToolCallError`) and inferred types. No runtime dependencies; this is all the client imports.
- `@violentmonkey/mcp-protocol/schemas`: the zod schemas, imported by the server only. Contains:

- `provider`: the methods Violentmonkey implements, as `{ input, output, readOnly }`. The server validates calls with it; the client only uses its inferred types.
- Wire message types and the error code table (see [protocol.md](protocol.md)).

### `@violentmonkey/mcp` (server)

Violentmonkey is a provider: it implements methods, and the server decides which tools agents see and builds them on those methods. The tools are defined in `packages/server/src/mcp-tools.ts`. Each one lists the provider methods it needs. Most pass straight through to one method; others, such as `scripts_edit`, combine several.

Processes:

1. **MCP front end** using `@modelcontextprotocol/sdk` `McpServer`, with either `StdioServerTransport` or `StreamableHTTPServerTransport`.
2. **Bridge** (Hono app on `@hono/node-server` + `ws`) listening on `host:port`:
   - `GET /ws` - WebSocket upgrade for the extension.
   - `POST|GET|DELETE /mcp` - Streamable HTTP MCP, only when `--transport http`.
   - `GET /health` - unauthenticated liveness probe returning `{ "ok": true }` only (no connection or token info).
3. **Session** - holds the single extension connection, pending request table, and capabilities.

Both front ends share the same `McpServer` tool registration, so tool behavior is identical across transports. In HTTP mode, each MCP session gets its own `McpServer` instance, but all of them share the one Session.

### `@violentmonkey/mcp-client`

A small WebSocket client (browser `WebSocket`, no Node dependencies) that performs the handshake, dispatches calls to registered handlers, sends heartbeats and reconnects.

## Lifecycle

1. The server starts, generates a random token (32 bytes, base64url) unless one is supplied, and binds to `127.0.0.1:<port>`.
2. The agent calls `vm_status`, which reports `connected: false` plus `connectUrl`.
3. The user opens `https://violentmonkey.github.io/mcp_connect.html?port=…&token=…`, with `&persistent=1` appended when the server runs with `--pair-file`.
   - The extension intercepts this navigation and redirects to its own authorization page, showing the port and requested tool set.
   - That page is a static, harmless stub if the extension is not installed.
4. On approval the extension opens `ws://127.0.0.1:<port>/ws` and pairs: server and extension each prove knowledge of the token with an HMAC challenge-response, the server first, and the extension hands over a fresh random pairing key. See [protocol.md](protocol.md#handshake).
5. The server verifies the proof and `Origin`, replies `ready` with the list of exposed tools, and from then on forwards tool calls. Reconnects resume with the pairing key instead of the token.
6. On disconnect, pending calls are rejected and tools report 503 until the extension returns.

If the extension speaks a protocol version the server does not support, the server closes with 4004 and reports a version mismatch in `vm_status.lastError`, which tells the user which side to update. See [protocol.md](protocol.md#versioning).

## Single connection

At most one extension connection is active.

- A new connection that **authenticates** (with the token or the current pairing key) while one is already open **replaces** the old one (the old socket is closed with code 4001, "replaced"). This is necessary because MV3 service workers die and reconnect, and the server may not have noticed the old socket is dead yet.
- A connection that fails to authenticate is rejected (close code 4003 or 4005) and does not affect the active one.

## Capabilities

In `hello`, the client sends the names of the provider methods it has handlers for (the field is called `tools`). The server exposes the tools whose needed methods are all in that set, and emits MCP `tools/list_changed` when it changes (connect, disconnect, replace).

- Unknown method names from the client are ignored.
- Old extension versions without e.g. `scripts_delete` simply do not get the tools that need it.
- `vm_status` is always exposed and handled by the server itself.
- Nothing else is listed until the extension reports it in `hello`. Before a connection, `tools/list` contains `vm_status` alone.
- The exposed set is recomputed on every status change (connect, disconnect, replace), which is what `tools/list_changed` is for. On disconnect the set collapses back to `vm_status`, so the agent is never offered a tool that cannot work.

An older extension that does not implement a method omits it from `hello`, so tools that need it are never listed. Compatibility with older extensions needs no version checks. To keep it that way, never change what a provider method does: add a new method instead.

Tab tools additionally require a grant: see [contract.md](contract.md#grants). Grants are held by the extension, not the server, so a call to a non-granted tab is a normal tool error (`403`), not a capability change.

## Tool calls

```
agent ──tools/call──► server ──call{id,tool,params}──► extension
                         ◄──result{id,ok,data|error}──
```

1. The server validates `params` against the tool's input schema (MCP SDK does this) before forwarding.
2. It sends a `call` message with a unique id and starts a 30 s timeout.
3. The extension runs the handler and responds with `result`. It does not re-validate params; the client library is deliberately validation-free to stay small.
4. The server validates the response against the output schema; a mismatch becomes error `502`.
5. Errors are returned as MCP tool results with `isError: true` and text `[code] message`. Protocol-level MCP errors are used only for genuinely malformed MCP requests.

Error codes: `503` not connected / disconnected during call, `504` timeout, `502` invalid response from extension, `404` script not found, `400` invalid params (including a `scripts_write` whose metadata block cannot be parsed, with Violentmonkey's message), `403` denied by user (read-only mode or declined confirmation), `500` handler failure.

## Liveness

- The client sends `ping` every 20 s; the server answers `pong`. Either side closes the socket after 60 s of silence.
- The 20 s interval also keeps an MV3 service worker alive while connected.
- Client reconnect: exponential backoff from 1 s to 30 s. It stops on the protocol's close codes (4000-4006), including 4002 (user disconnected), 4005 (pairing invalid) and 4006 (the server failed to authenticate). A server shutting down closes with 1001, so the client keeps retrying and resumes with the next server if it kept the pairing. The client gives up after 5 minutes without a connection (`reconnect.giveUpAfterMs`) and keeps its pairing key; the extension resumes with it on its next start.

## Why not let the extension register arbitrary tools?

Tool descriptions are injected into the agent's context. If the extension (or anything able to impersonate it) could supply descriptions, that is a prompt-injection channel. With server-defined tools, descriptions are vetted and shipped with the package.

## Non-goals (for now)

- Multiple simultaneous extensions/browsers.
- Persisting pairings by default. Reconnecting after a server restart needs `--pair-file`; without it a restarted server forgets the pairing and the user approves again.
- Capturing `console`, DOM state or network traffic. The agent sees only what a script emits through `GM_log`, so the extension never gains read access to pages the user did not grant. See [contract.md](contract.md#observation-boundary).
- Evaluating code in a page (`tab_eval`) or querying its DOM. Userscripts are not driven from outside; agents that need to operate a page should use an extension built for that.
