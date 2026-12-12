# @violentmonkey/mcp

MCP server that lets AI agents manage your [Violentmonkey](https://violentmonkey.github.io/) userscripts.

```sh
claude mcp add violentmonkey -- npx -y @violentmonkey/mcp -p 5678
```

Then ask the agent to call `vm_status`, and open the connect URL it returns in your browser.

Options: `-p/--port`, `--host`, `--token` (or `VM_MCP_TOKEN`), `--pair-file <path>`, `--browser <command>`, `--transport stdio|http`, `--readonly`.

By default the approved extension is remembered in memory only. Pass `--pair-file <path>` to keep its pairing key in that file (mode 0600) so it reconnects after a server restart without approving again; the server writes no file otherwise.

See the [full documentation](https://github.com/violentmonkey/mcp#readme).
