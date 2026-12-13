#!/usr/bin/env node
// Spawns the MCP server over stdio, lists its tools and calls one.
// Usage: npm run smoke [-- <toolName> '<json args>']   (default: yt_auth_status {})
//        npm run smoke -- --list-only                   (start check: exits non-zero if the server can't list tools)
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const listOnly = process.argv.includes("--list-only");
const [toolName = "yt_auth_status", rawArgs = "{}"] = process.argv.slice(2).filter((a) => a !== "--list-only");

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.join(REPO, "dist", "index.js")],
  env: { ...process.env },
  stderr: "ignore",
});
const client = new Client({ name: "smoke-test", version: "0.0.0" });
await client.connect(transport);

const { tools } = await client.listTools();
console.log(`${tools.length} tools: ${tools.map((t) => t.name).join(", ")}\n`);
if (listOnly) {
  await client.close();
  process.exit(tools.length ? 0 : 1);
}

const res = await client.callTool({ name: toolName, arguments: JSON.parse(rawArgs) });
console.log(`${toolName}${res.isError ? " (isError)" : ""}:`);
for (const c of res.content) console.log(c.type === "text" ? c.text : c);
await client.close();
