# @violentmonkey/mcp-client

Tiny, dependency-free client that Violentmonkey uses to connect to [`@violentmonkey/mcp`](https://www.npmjs.com/package/@violentmonkey/mcp) and implement its provider methods.

```ts
import { createClient } from '@violentmonkey/mcp-client';

// First connection: pair with the token from the connect URL.
const client = createClient({ port, token, info: { name: 'Violentmonkey', version } });
client.handle('scripts_list', async () => ({ scripts: [] }));
client.on('paired', ({ pairingKey, persistent }) => {
  // Store { port, pairingKey } across browser restarts if `persistent`, else keep it in memory.
});
client.connect();

// Later, e.g. after a browser restart: resume without the token.
const resumed = createClient({ port, pairingKey, info: { name: 'Violentmonkey', version } });
```

The client authenticates the server before sending anything but `hello`: if the server cannot prove it knows the token or pairing key, the client closes with `CloseCode.ServerUnauthenticated` (4006) and reports it in `closeCode`. `closeReason` holds the close reason; for `4004` the server sends the protocol versions it supports.

After losing a connection (or from `connect()`), the client retries with backoff for `reconnect.giveUpAfterMs` (default 5 minutes). It then stops with status `closed`, `closeCode` undefined and `closeReason` `"gave up reconnecting"`, and keeps its pairing key, so the extension can resume later, e.g. on its next start. While waiting to retry, `retryAt` holds when the next attempt is due and the `retry` event fires when it changes; `retry()` connects right away with a fresh backoff and give-up window, also after giving up. Uses WebCrypto (`crypto.subtle`), so it runs in an MV3 service worker.

The client does no runtime validation; the server validates params and results. See the [development guide](https://github.com/violentmonkey/mcp/blob/main/DEVELOPMENT.md#client-library-for-the-extension).
