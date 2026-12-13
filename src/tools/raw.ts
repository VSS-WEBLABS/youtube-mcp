import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getAuth } from "../auth.js";
import { API_BASES, WRITES_ENABLED } from "../config.js";
import { charge, COST } from "../quota.js";
import { defineTool } from "../util.js";

/** Builds the request URL and guarantees it stays on the chosen Google API base, so the token cannot be sent elsewhere. */
export function buildApiUrl(api: keyof typeof API_BASES, relPath: string): URL {
  const base = new URL(API_BASES[api]);
  const p = relPath.trim();
  if (!p || /^[a-z][a-z0-9+.-]*:\/\//i.test(p) || p.startsWith("/") || p.startsWith("\\") || /(^|\/)\.\.?(\/|$)/.test(p) || /[?#]/.test(p)) {
    throw new Error(`path must be relative to ${API_BASES[api]} (e.g. "videos") with no scheme, leading slash, query string or dot segments; put parameters in query.`);
  }
  // "./" keeps a custom method such as "jobs:list" from parsing as a URL scheme.
  const url = new URL(`./${p}`, base);
  if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) {
    throw new Error("Resolved URL left the allowed Google API base; refusing.");
  }
  return url;
}

export function registerRawTools(server: McpServer) {
  defineTool(
    server,
    "yt_api_request",
    {
      title: "Raw YouTube API request",
      description:
        "Escape hatch for any YouTube Data API v3, Analytics API v2 or Reporting API v1 endpoint no other tool covers, e.g. path 'videos' with query " +
        "{part:'snippet', id:'…'}. GET only unless the server runs with YT_ENABLE_WRITES=true; any write needs the user's explicit yes first. " +
        "Data API GETs are counted as 1 unit and writes as 50; check Google's cost for the method (search is 100).",
      inputSchema: {
        api: z.enum(["youtube", "youtubeAnalytics", "youtubeReporting"]).default("youtube"),
        method: z.enum(["GET", "POST", "PUT", "PATCH", "DELETE"]).default("GET"),
        path: z.string().describe("Relative path, e.g. videos, channels, reports, jobs"),
        query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])).optional(),
        body: z.unknown().optional().describe("JSON request body (writes only)"),
      },
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ api, method, path, query, body }) => {
      if (method !== "GET" && !WRITES_ENABLED) {
        throw new Error("Writes are off in this version (phase 1 is read-only). Set YT_ENABLE_WRITES=true in the MCP server's environment to allow them.");
      }
      const url = buildApiUrl(api, path);
      if (api === "youtube") {
        const search = /^search\b/.test(path.trim());
        charge({ method: `raw ${method} ${path}`, units: search ? COST.searchList : method === "GET" ? COST.list : COST.write, bucket: search ? "search" : undefined, write: method !== "GET" });
      }
      const res = await getAuth().request({ url: url.toString(), method, params: query, data: body, paramsSerializer: undefined });
      return { status: res.status, data: res.data };
    },
  );
}
