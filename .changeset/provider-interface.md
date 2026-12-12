---
"@violentmonkey/mcp-protocol": minor
"@violentmonkey/mcp-client": minor
---

Replace `tools` with `provider`, the interface Violentmonkey implements. `ToolName`, `ToolInput`, `ToolOutput` and `ToolHandler` are now `ProviderMethod`, `ProviderInput`, `ProviderOutput` and `ProviderHandler`. Tool titles, descriptions and annotations moved to the server.
