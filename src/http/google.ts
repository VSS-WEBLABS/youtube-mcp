// The Google side of the hosted sign-in: a "Web application" OAuth client whose redirect URI is
// <PUBLIC_URL>/oauth/google/callback.
import { CodeChallengeMethod, OAuth2Client } from "google-auth-library";
import { youtube } from "@googleapis/youtube";
import { scopesFor } from "../config.js";
import type { GoogleIdp, GoogleLogin } from "./provider.js";

export function googleIdp(o: { clientId: string; clientSecret: string; monetary: boolean; write: boolean }): GoogleIdp {
  const scopes = ["openid", "email", ...scopesFor({ monetary: o.monetary, write: o.write })];
  return {
    authUrl({ state, codeChallenge, redirectUri }) {
      return new OAuth2Client({ clientId: o.clientId, clientSecret: o.clientSecret, redirectUri }).generateAuthUrl({
        access_type: "offline",
        prompt: "consent select_account",
        scope: scopes,
        state,
        code_challenge_method: CodeChallengeMethod.S256,
        code_challenge: codeChallenge,
      });
    },
    async exchange({ code, codeVerifier, redirectUri }): Promise<GoogleLogin> {
      const client = new OAuth2Client({ clientId: o.clientId, clientSecret: o.clientSecret, redirectUri });
      const { tokens } = await client.getToken({ code, codeVerifier, redirect_uri: redirectUri });
      if (!tokens.id_token) throw new Error("Google returned no ID token");
      const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: o.clientId });
      const p = ticket.getPayload();
      if (!p?.sub || !p.email) throw new Error("Google ID token has no subject or email");
      client.setCredentials(tokens);
      let channel: GoogleLogin["channel"] = null;
      try {
        const ch = (await youtube({ version: "v3", auth: client as any }).channels.list({ part: ["snippet"], mine: true })).data.items?.[0];
        if (ch?.id) channel = { id: ch.id, title: ch.snippet?.title ?? "" };
      } catch {
        // No channel or no YouTube scope granted: tools will say so.
      }
      return {
        sub: p.sub,
        email: p.email,
        emailVerified: p.email_verified === true,
        refreshToken: tokens.refresh_token ?? "",
        scopes: String(tokens.scope ?? "").split(/\s+/).filter(Boolean),
        channel,
      };
    },
  };
}
