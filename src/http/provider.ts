// The connector's own OAuth 2.1 authorization server. Claude registers itself (DCR), sends the user here, and we
// send them on to Google. Google's tokens never leave this server: Claude only ever gets our own opaque tokens,
// and each request is mapped back to the user's Google sign-in.
import crypto from "node:crypto";
import type { Response } from "express";
import type { AuthorizationParams, OAuthServerProvider } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { AccessDeniedError, InvalidClientMetadataError, InvalidGrantError, InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type { OAuthClientInformationFull, OAuthTokenRevocationRequest, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Store } from "./store.js";

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 86_400;
const PENDING_TTL_MS = 10 * 60_000;
const CODE_TTL_MS = 5 * 60_000;

/** Claude's callback URLs, plus loopback for local clients such as Claude Code and the MCP inspector. */
export const DEFAULT_REDIRECTS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];

export function redirectAllowed(uri: string, extra: string[] = []): boolean {
  if (DEFAULT_REDIRECTS.includes(uri) || extra.includes(uri)) return true;
  try {
    const u = new URL(uri);
    return u.protocol === "http:" && (u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]") && !u.username && !u.password;
  } catch {
    return false;
  }
}

/** What the Google side of the sign-in returns. */
export interface GoogleLogin {
  sub: string;
  email: string;
  emailVerified: boolean;
  refreshToken: string;
  scopes: string[];
  channel: { id: string; title: string } | null;
}

export interface GoogleIdp {
  authUrl(p: { state: string; codeChallenge: string; redirectUri: string }): string;
  exchange(p: { code: string; codeVerifier: string; redirectUri: string }): Promise<GoogleLogin>;
}

export interface ProviderOptions {
  store: Store;
  google: GoogleIdp;
  publicUrl: URL;
  /** Google accounts allowed to sign in (lower-case emails). Empty means nobody: the connector is closed by default. */
  allowedEmails: string[];
  /** Optional: YouTube channel IDs allowed. Empty means any channel of an allowed account. */
  allowedChannels: string[];
  extraRedirects: string[];
}

interface Pending {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  googleVerifier: string;
  expires: number;
}

interface Code {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  userId: string;
  expires: number;
}

export class ConnectorProvider implements OAuthServerProvider {
  private pending = new Map<string, Pending>();
  private codes = new Map<string, Code>();

  constructor(private o: ProviderOptions) {}

  get googleRedirectUri() {
    return new URL("oauth/google/callback", this.o.publicUrl).toString();
  }

  get clientsStore(): OAuthRegisteredClientsStore {
    const { store, extraRedirects } = this.o;
    return {
      getClient: (id) => store.getClient(id),
      registerClient: (meta) => {
        const bad = (meta.redirect_uris ?? []).filter((u) => !redirectAllowed(String(u), extraRedirects));
        if (!meta.redirect_uris?.length || bad.length) {
          throw new InvalidClientMetadataError(`redirect_uris not allowed by this connector: ${bad.join(", ") || "(none given)"}. Set EXTRA_REDIRECT_URIS to add one.`);
        }
        const full = { ...meta, client_id: crypto.randomUUID(), client_id_issued_at: Math.floor(Date.now() / 1000) } as OAuthClientInformationFull;
        store.putClient(full);
        return full;
      },
    };
  }

  async authorize(client: OAuthClientInformationFull, params: AuthorizationParams, res: Response): Promise<void> {
    this.sweep();
    const googleState = crypto.randomBytes(24).toString("base64url");
    const googleVerifier = crypto.randomBytes(48).toString("base64url");
    this.pending.set(googleState, {
      clientId: client.client_id,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      state: params.state,
      googleVerifier,
      expires: Date.now() + PENDING_TTL_MS,
    });
    const challenge = crypto.createHash("sha256").update(googleVerifier).digest("base64url");
    res.redirect(302, this.o.google.authUrl({ state: googleState, codeChallenge: challenge, redirectUri: this.googleRedirectUri }));
  }

  /**
   * Google's redirect back to us. Returns where to send the browser: Claude's callback with our code, or with an error.
   * Throws only when there is no valid pending request to send an error to.
   */
  async completeGoogleLogin(q: { state?: string; code?: string; error?: string }): Promise<string> {
    const p = q.state ? this.pending.get(q.state) : undefined;
    if (!p || p.expires < Date.now()) throw new Error("This sign-in link has expired. Start again from Claude.");
    this.pending.delete(q.state!);
    const back = new URL(p.redirectUri);
    if (p.state !== undefined) back.searchParams.set("state", p.state);
    const fail = (error: string, description: string) => {
      back.searchParams.set("error", error);
      back.searchParams.set("error_description", description);
      return back.toString();
    };
    if (q.error || !q.code) return fail("access_denied", `Google sign-in was not completed (${q.error ?? "no code"}).`);

    let login: GoogleLogin;
    try {
      login = await this.o.google.exchange({ code: q.code, codeVerifier: p.googleVerifier, redirectUri: this.googleRedirectUri });
    } catch {
      return fail("server_error", "Google rejected the sign-in. Try again.");
    }
    const email = login.email.toLowerCase();
    if (!login.emailVerified || !this.o.allowedEmails.includes(email)) {
      return fail("access_denied", "This Google account is not allowed to use this connector.");
    }
    if (this.o.allowedChannels.length && !(login.channel && this.o.allowedChannels.includes(login.channel.id))) {
      return fail("access_denied", "This YouTube channel is not allowed on this connector. Sign in again and pick the allowed channel.");
    }
    const prev = this.o.store.getUser(login.sub);
    this.o.store.putUser({
      userId: login.sub,
      email,
      // Google sends a refresh token only on consent; keep the old one if this sign-in didn't include one.
      googleRefreshToken: login.refreshToken || prev?.googleRefreshToken || "",
      scopes: login.scopes,
      channel: login.channel,
      signedInAt: new Date().toISOString(),
    });
    if (!this.o.store.getUser(login.sub)?.googleRefreshToken) return fail("server_error", "Google returned no refresh token. Remove the app at myaccount.google.com/permissions and try again.");

    const code = crypto.randomBytes(32).toString("base64url");
    this.codes.set(code, { clientId: p.clientId, redirectUri: p.redirectUri, codeChallenge: p.codeChallenge, userId: login.sub, expires: Date.now() + CODE_TTL_MS });
    back.searchParams.set("code", code);
    return back.toString();
  }

  async challengeForAuthorizationCode(client: OAuthClientInformationFull, code: string): Promise<string> {
    const c = this.codes.get(code);
    if (!c || c.clientId !== client.client_id || c.expires < Date.now()) throw new InvalidGrantError("Invalid or expired authorization code");
    return c.codeChallenge;
  }

  async exchangeAuthorizationCode(client: OAuthClientInformationFull, code: string, _verifier?: string, redirectUri?: string): Promise<OAuthTokens> {
    const c = this.codes.get(code);
    // Codes are single-use; delete before any other check so a replay always fails.
    this.codes.delete(code);
    if (!c || c.clientId !== client.client_id || c.expires < Date.now()) throw new InvalidGrantError("Invalid or expired authorization code");
    if (redirectUri !== undefined && redirectUri !== c.redirectUri) throw new InvalidGrantError("redirect_uri does not match");
    if (!this.o.store.getUser(c.userId)) throw new InvalidGrantError("User is no longer signed in");
    return this.issueTokens(client.client_id, c.userId);
  }

  async exchangeRefreshToken(client: OAuthClientInformationFull, refreshToken: string): Promise<OAuthTokens> {
    const t = this.o.store.find("refresh", refreshToken);
    if (!t || t.clientId !== client.client_id) throw new InvalidGrantError("Invalid or expired refresh token");
    if (!this.o.store.getUser(t.userId)) throw new InvalidGrantError("User is no longer signed in");
    // Rotation: the old refresh token stops working as soon as a new one is issued.
    this.o.store.revoke("refresh", refreshToken);
    return this.issueTokens(client.client_id, t.userId);
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    const t = this.o.store.find("access", token);
    if (!t) throw new InvalidTokenError("Invalid or expired access token");
    const u = this.o.store.getUser(t.userId);
    if (!u || !this.o.allowedEmails.includes(u.email)) throw new InvalidTokenError("User is no longer allowed");
    return { token, clientId: t.clientId, scopes: t.scopes, expiresAt: Math.floor(t.expiresAt / 1000), extra: { userId: t.userId } };
  }

  async revokeToken(_client: OAuthClientInformationFull, req: OAuthTokenRevocationRequest): Promise<void> {
    this.o.store.revoke("access", req.token);
    this.o.store.revoke("refresh", req.token);
  }

  private issueTokens(clientId: string, userId: string): OAuthTokens {
    const now = Date.now();
    const scopes = ["youtube"];
    const access = this.o.store.issue("access", { userId, clientId, scopes, expiresAt: now + ACCESS_TTL_S * 1000 });
    const refresh = this.o.store.issue("refresh", { userId, clientId, scopes, expiresAt: now + REFRESH_TTL_S * 1000 });
    return { access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL_S, refresh_token: refresh, scope: scopes.join(" ") };
  }

  private sweep() {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.expires < now) this.pending.delete(k);
    for (const [k, v] of this.codes) if (v.expires < now) this.codes.delete(k);
  }
}

export { AccessDeniedError };
