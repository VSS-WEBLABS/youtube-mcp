import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CredentialsUnreadableError, getAuth, identity } from "../auth.js";
import { CLI_PATH, SCOPE, WRITES_ENABLED } from "../config.js";
import { hosted } from "../context.js";
import { guardStatus } from "../guard-status.js";
import { usage } from "../quota.js";
import { defineTool, describeError, READ_ONLY } from "../util.js";

export function registerStatusTools(server: McpServer) {
  defineTool(
    server,
    "yt_auth_status",
    {
      title: "Sign-in and setup status",
      description: "Call first. Shows whether YouTube is signed in, which channel, which scopes (read, revenue, write), whether the key guard is complete, and today's quota spend. Never returns tokens.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => {
      const guard = hosted() ? { ok: true, problems: [], fix: undefined } : guardStatus();
      let id: ReturnType<typeof identity> = null;
      try {
        id = identity();
      } catch (e) {
        if (e instanceof CredentialsUnreadableError) return { signedIn: "unknown", error: e.message };
        return { signedIn: false, ...describeError(e) };
      }
      if (!id) {
        return {
          signedIn: false,
          next: `The user imports a Desktop-app OAuth client and signs in, in the Claude Code prompt: ! "${CLI_PATH}" import-client <client_secret_….json> --move  then  ! "${CLI_PATH}" login`,
          keyGuard: guard.ok ? "complete" : { problems: guard.problems, fix: guard.fix },
        };
      }
      let google: unknown = "ok";
      try {
        await getAuth().getAccessToken();
      } catch (e) {
        google = describeError(e);
      }
      return {
        signedIn: google === "ok",
        google,
        channel: id.channel,
        signedInAt: id.signedInAt,
        oauthProject: id.projectId,
        can: {
          read: id.scopes.includes(SCOPE.readonly),
          analytics: id.scopes.includes(SCOPE.analytics),
          revenue: id.scopes.includes(SCOPE.monetary),
          write: id.scopes.includes(SCOPE.forceSsl),
          upload: id.scopes.includes(SCOPE.upload),
        },
        writesEnabled: WRITES_ENABLED,
        keyGuard: guard.ok ? "complete" : { problems: guard.problems, fix: guard.fix },
        quota: usage(),
        mode: hosted() ? "hosted connector (thumbnail, caption and video uploads are local-only)" : "local",
        reminder: "While the OAuth app is in Testing, Google ends the sign-in after 7 days; publishing it to In production removes that.",
      };
    },
  );

  defineTool(
    server,
    "yt_quota_status",
    {
      title: "Data API quota today",
      description: "This server's estimate of today's YouTube Data API v3 spend (resets at midnight Pacific), the search and upload call caps, and spend by method.",
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () => usage(),
  );
}
