#!/usr/bin/env node
// Local (stdio) by default. MCP_TRANSPORT=http starts the hosted connector instead (see src/http/).
if (process.env.MCP_TRANSPORT === "http") {
  await import("./http/main.js");
} else {
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const { createServer } = await import("./server.js");
  await createServer().connect(new StdioServerTransport());
  console.error(`youtube-studio MCP server running on stdio (node ${process.versions.node})`);
}
