# Hosting the connector (phase 4)

Run the same server over HTTPS and add it to Claude as a **custom connector**, so you can use your channel tools
from claude.ai, the desktop app and the phone app, not only from Claude Code on your machine.

## How it works

```
Claude ──(our OAuth: DCR + PKCE)──▶ your server ──(Google OAuth, offline)──▶ YouTube APIs
```

- Claude registers itself, then sends you to `/authorize`. The server sends you on to Google.
- After Google, the server checks your email (and channel, if set) against the allowlist, stores your Google
  refresh token **encrypted** (AES-256-GCM, key from `CONNECTOR_SECRET`) and gives Claude its **own** tokens:
  1-hour access tokens and 30-day refresh tokens that rotate on every use. Claude never sees a Google token.
- Tokens are stored only as SHA-256 hashes. Authorization codes are single-use and live 5 minutes.
- Each MCP request runs as the signed-in user, with a fresh stateless server.
- If Google revokes the sign-in (or the 7-day Testing limit hits), the server drops it and answers 401, and Claude
  asks you to reconnect.
- Tools that read local files (`yt_set_thumbnail`, `yt_upload_caption`, `yt_upload_video`, `yt_set_banner`) are not offered here, and `yt_watermark` can only remove a watermark. `yt_update_caption` takes caption text, so it works here.

## 1. Google Cloud

1. Same project as local setup, with YouTube Data API v3, YouTube Analytics API and YouTube Reporting API enabled.
2. **OAuth consent screen → Publishing status → In production.** In Testing, Google refresh tokens die after 7
   days and you'd reconnect weekly. Unverified apps still work for you: you click through the warning once.
3. **Credentials → Create OAuth client → Web application.** Authorized redirect URI:
   `https://<your-domain>/oauth/google/callback`.

## 2. Configure

Copy `.env.example` to `.env` on the server and fill it in. Required: `PUBLIC_URL`, `GOOGLE_CLIENT_ID`,
`GOOGLE_CLIENT_SECRET`, `CONNECTOR_SECRET` (≥32 characters, `openssl rand -base64 48`), `ALLOWED_GOOGLE_EMAILS`.
The server refuses to start without them, and with an empty allowlist nobody can sign in.

| Variable | Meaning |
|---|---|
| `PUBLIC_URL` | The https address Claude reaches, e.g. `https://yt-mcp.example.com` |
| `ALLOWED_CHANNEL_IDS` | Optional: only these channel IDs |
| `YT_SCOPE_MONETARY=1` | Ask Google for revenue access |
| `YT_SCOPE_WRITE=1` | Ask Google for write scopes (needed by phase 3 tools) |
| `YT_ENABLE_WRITES=1` | Let `yt_api_request` send non-GET calls |
| `EXTRA_REDIRECT_URIS` | Extra OAuth client callbacks besides Claude's and localhost |
| `YT_DATA_DIR` | Where the encrypted store and quota ledger live (mount a volume) |

Keep `CONNECTOR_SECRET` stable: changing it makes the store unreadable, so everyone signs in again.

## 3. Run it

Docker (any VPS, Cloud Run with a volume, Fly.io, Railway):

```sh
docker build -t youtube-studio-mcp .
docker run -d --name yt-mcp --restart unless-stopped --env-file .env -p 8080:8080 -v yt-mcp-data:/data youtube-studio-mcp
```

Without Docker: `npm run setup && MCP_TRANSPORT=http node --env-file=.env dist/index.js`.

Put it behind HTTPS (Caddy is the shortest: `yt-mcp.example.com { reverse_proxy 127.0.0.1:8080 }`).
Run **one** instance: sign-in state and the quota ledger are per process and per volume.

Check: `curl https://<domain>/healthz` → `{"ok":true,...}` and `curl -X POST https://<domain>/mcp` → `401`.

## 4. Add it to Claude

Claude → Settings → Connectors → **Add custom connector** → URL `https://<your-domain>/mcp` → Connect →
pick your Google account and channel → allow. Then turn the tools on in a chat.

For Claude Code: `claude mcp add --transport http youtube-studio https://<your-domain>/mcp`.

## Endpoints

| Path | Purpose |
|---|---|
| `POST /mcp` | MCP (Streamable HTTP, stateless, JSON responses) |
| `/.well-known/oauth-protected-resource/mcp` | Resource metadata |
| `/.well-known/oauth-authorization-server` | Auth server metadata |
| `/register`, `/authorize`, `/token`, `/revoke` | OAuth 2.1 (DCR, S256 PKCE only) |
| `/oauth/google/callback` | Google's return |
| `/healthz` | Health check |

## Revoking access

- One device: disconnect the connector in Claude.
- Everything: remove the app at myaccount.google.com/permissions (the next request returns 401), or delete
  `connector-store.enc` from the data volume.
