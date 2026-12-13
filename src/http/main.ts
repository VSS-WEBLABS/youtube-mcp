// Hosted mode: a Streamable HTTP MCP server with its own OAuth sign-in, for use as a Claude custom connector.
// Start with MCP_TRANSPORT=http. See reference/hosting.md.
import path from "node:path";
import express, { type Request, type Response } from "express";
import { OAuth2Client } from "google-auth-library";
import { mcpAuthRouter, getOAuthProtectedResourceMetadataUrl } from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { RUNTIME_DIR } from "../config.js";
import { requestContext, type RequestUser } from "../context.js";
import { createServer, VERSION } from "../server.js";
import { ConnectorProvider, type GoogleIdp } from "./provider.js";
import { Store, deriveKey } from "./store.js";

export interface HostedConfig {
  publicUrl: URL;
  googleClientId: string;
  googleClientSecret: string;
  connectorSecret: string;
  allowedEmails: string[];
  allowedChannels: string[];
  extraRedirects: string[];
  storeFile: string;
  port: number;
  monetary: boolean;
  write: boolean;
}

const list = (v?: string) => (v ?? "").split(/[\s,]+/).map((s) => s.trim()).filter(Boolean);

export function configFromEnv(env = process.env): HostedConfig {
  const missing = ["PUBLIC_URL", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "CONNECTOR_SECRET", "ALLOWED_GOOGLE_EMAILS"].filter((k) => !env[k]);
  if (missing.length) throw new Error(`Hosted mode needs these environment variables: ${missing.join(", ")}. See reference/hosting.md.`);
  const publicUrl = new URL(env.PUBLIC_URL!.endsWith("/") ? env.PUBLIC_URL! : `${env.PUBLIC_URL}/`);
  const local = publicUrl.hostname === "localhost" || publicUrl.hostname === "127.0.0.1";
  if (publicUrl.protocol !== "https:" && !local) throw new Error("PUBLIC_URL must be https (Claude only connects to https servers).");
  if (env.CONNECTOR_SECRET!.length < 32) throw new Error("CONNECTOR_SECRET must be at least 32 characters. Generate one with: openssl rand -base64 48");
  return {
    publicUrl,
    googleClientId: env.GOOGLE_CLIENT_ID!,
    googleClientSecret: env.GOOGLE_CLIENT_SECRET!,
    connectorSecret: env.CONNECTOR_SECRET!,
    allowedEmails: list(env.ALLOWED_GOOGLE_EMAILS).map((e) => e.toLowerCase()),
    allowedChannels: list(env.ALLOWED_CHANNEL_IDS),
    extraRedirects: list(env.EXTRA_REDIRECT_URIS),
    storeFile: path.join(env.YT_DATA_DIR || RUNTIME_DIR, "connector-store.enc"),
    port: Number(env.PORT || 8080),
    monetary: env.YT_SCOPE_MONETARY === "1",
    write: env.YT_SCOPE_WRITE === "1",
  };
}

export function buildApp(cfg: HostedConfig, google: GoogleIdp, opts: { googleClient?: (refreshToken: string) => OAuth2Client } = {}) {
  const store = new Store(cfg.storeFile, deriveKey(cfg.connectorSecret));
  const provider = new ConnectorProvider({
    store,
    google,
    publicUrl: cfg.publicUrl,
    allowedEmails: cfg.allowedEmails,
    allowedChannels: cfg.allowedChannels,
    extraRedirects: cfg.extraRedirects,
  });
  const mcpUrl = new URL("mcp", cfg.publicUrl);
  const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(mcpUrl);

  // One Google client per user, so access tokens are reused between requests.
  const googleClients = new Map<string, { refresh: string; client: OAuth2Client }>();
  const googleFor = (userId: string, refresh: string) => {
    const hit = googleClients.get(userId);
    if (hit && hit.refresh === refresh) return hit.client;
    let client: OAuth2Client;
    if (opts.googleClient) client = opts.googleClient(refresh);
    else {
      client = new OAuth2Client({ clientId: cfg.googleClientId, clientSecret: cfg.googleClientSecret });
      client.setCredentials({ refresh_token: refresh });
    }
    googleClients.set(userId, { refresh, client });
    return client;
  };

  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", 1);

  app.get("/healthz", (_req: Request, res: Response) => {
    res.json({ ok: true, version: VERSION });
  });

  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: new URL(cfg.publicUrl.origin),
      baseUrl: cfg.publicUrl,
      resourceServerUrl: mcpUrl,
      scopesSupported: ["youtube"],
      resourceName: "YouTube Studio MCP",
    }),
  );

  app.get("/oauth/google/callback", async (req: Request, res: Response) => {
    const q = req.query as Record<string, string | undefined>;
    try {
      res.redirect(302, await provider.completeGoogleLogin({ state: q.state, code: q.code, error: q.error }));
    } catch (e) {
      res.status(400).type("text/plain").send((e as Error).message);
    }
  });

  const bearer = requireBearerAuth({ verifier: provider, resourceMetadataUrl });

  app.post("/mcp", bearer, express.json({ limit: "4mb" }), async (req: Request, res: Response) => {
    const userId = (req as any).auth?.extra?.userId as string | undefined;
    const stored = userId ? store.getUser(userId) : undefined;
    if (!stored) {
      res.status(401).set("WWW-Authenticate", `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}"`).json({ error: "invalid_token" });
      return;
    }
    const auth = googleFor(stored.userId, stored.googleRefreshToken);
    try {
      await auth.getAccessToken();
    } catch (e: any) {
      const code = e?.response?.data?.error ?? e?.message;
      if (String(code).includes("invalid_grant")) {
        // Google sign-in revoked or expired (7 days in Testing mode): make Claude sign in again.
        store.dropUser(stored.userId);
        googleClients.delete(stored.userId);
        res
          .status(401)
          .set("WWW-Authenticate", `Bearer error="invalid_token", error_description="Google sign-in expired", resource_metadata="${resourceMetadataUrl}"`)
          .json({ error: "invalid_token", error_description: "Google sign-in expired. Reconnect the connector." });
        return;
      }
      // Network or Google outage: let the tool call fail with its own message.
    }
    const ctx: RequestUser = { userId: stored.userId, email: stored.email, auth, scopes: stored.scopes, channel: stored.channel, signedInAt: stored.signedInAt };
    const server = createServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      await requestContext.run(ctx, () => transport.handleRequest(req, res, req.body));
    } catch (e) {
      if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
      console.error("mcp request failed:", (e as Error).message);
    }
  });

  const notAllowed = (_req: Request, res: Response) => {
    res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed. This server is stateless: use POST." }, id: null });
  };
  app.get("/mcp", notAllowed);
  app.delete("/mcp", notAllowed);

  setInterval(() => store.prune(), 3_600_000).unref();
  return { app, store, provider };
}

const isMain = process.env.MCP_TRANSPORT === "http" && !process.env.YT_HTTP_NO_LISTEN;
if (isMain) {
  const { googleIdp } = await import("./google.js");
  let cfg: HostedConfig;
  try {
    cfg = configFromEnv();
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  const { app } = buildApp(cfg, googleIdp({ clientId: cfg.googleClientId, clientSecret: cfg.googleClientSecret, monetary: cfg.monetary, write: cfg.write }));
  app.listen(cfg.port, () => {
    console.error(`youtube-studio connector ${VERSION} on :${cfg.port}, public URL ${new URL("mcp", cfg.publicUrl)}`);
    console.error(`allowed accounts: ${cfg.allowedEmails.length}; channels: ${cfg.allowedChannels.length || "any"}`);
  });
}
