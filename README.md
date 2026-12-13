<div align="center">

# YouTube Studio MCP

**Ask Claude about your YouTube channel: analytics, videos, playlists, comments and captions.**<br>
Built on Google's official YouTube APIs. The AI can use your YouTube sign-in but never read it.

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js 22+](https://img.shields.io/badge/node-%E2%89%A5%2022-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![TypeScript strict](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](tsconfig.json)
[![MCP server](https://img.shields.io/badge/MCP-server-6E56CF)](https://modelcontextprotocol.io)
[![Claude Code skill](https://img.shields.io/badge/Claude%20Code-skill-D97757?logo=claude&logoColor=white)](https://claude.com/claude-code)

**[Setup guide](#setup-guide)** · [What you can ask](#what-you-can-ask-claude) · [How it works](#how-it-works) · [Security](#how-the-sign-in-is-protected) · [All 48 tools](CAPABILITY.md)

</div>

---

YouTube Studio is great for looking at one chart at a time. Questions like "which Shorts this month brought the most subscribers, and where did their viewers come from?" take a dozen clicks and a spreadsheet.

This project hands that work to [Claude Code](https://claude.com/claude-code). It's a local [MCP](https://modelcontextprotocol.io) server plus a Claude Code skill, built on the YouTube Data API v3, YouTube Analytics API v2 and YouTube Reporting API. It follows the same layout and key protection as [play-console-mcp](https://github.com/VSS-WEBLABS/play-console-mcp).

**Status: phases 1 to 3.** Read everything, and change titles, thumbnails, comments, playlists, captions and uploads. Every change is two-step: Claude gets a before/after preview first, shows it to you, and can only apply it with a one-time token after your yes.

## Setup guide

### 0. Prerequisites
- macOS or Linux, [Claude Code](https://claude.com/claude-code), Node.js 22+ and git.
- A Google account that owns or manages the channel (brand accounts work: you pick the channel during sign-in).

### 1. Install (2 min)
```sh
git clone https://github.com/VSS-WEBLABS/youtube-mcp.git ~/youtube-mcp
cd ~/youtube-mcp
node scripts/setup.mjs
```
Setup builds the server, registers it with Claude Code, links the skill and installs the key guard. Restart Claude Code afterwards.

### 2. Create a Google Cloud OAuth client (5 min)
1. In [Google Cloud Console](https://console.cloud.google.com/), create a project (or pick one).
2. **APIs & Services › Library:** enable **YouTube Data API v3**, **YouTube Analytics API** and **YouTube Reporting API**.
3. **Google Auth Platform › Branding:** fill in the app name and your email. **Audience:** choose *External*, and add your Google account as a test user.
4. **Data Access:** add the scopes `youtube.readonly` and `yt-analytics.readonly` (plus `yt-analytics-monetary.readonly` for revenue).
5. **Clients › Create client:** type **Desktop app**. Download the JSON (`client_secret_….json`).

### 3. Import the client and sign in (2 min)
Run these yourself, in the Claude Code prompt (the leading `!` runs them as you, outside Claude's sandbox) or in a terminal:
```sh
! ~/.claude/skills/youtube-studio/bin/youtube-studio import-client ~/Downloads/client_secret_….json --move
! ~/.claude/skills/youtube-studio/bin/youtube-studio login              # add --monetary for revenue
```
`login` opens Google in your browser. Pick the account (or brand account) that owns the channel and allow access.

### 4. Verify
```sh
! ~/.claude/skills/youtube-studio/bin/youtube-studio status
```
Then ask Claude: *"How did my channel do in the last 28 days?"*

> **The 7-day catch.** While your OAuth app's publishing status is **Testing**, Google ends the sign-in after 7 days and you have to run `login` again. To stop that, go to **Google Auth Platform › Audience** and press **Publish app**. With only read-only YouTube scopes and a handful of users, Google usually lets it run unverified with a warning screen; see the [setup reference](skills/youtube-studio/reference/setup-guide.md).

## What you can ask Claude
- "Compare the last 28 days with the 28 before. What changed?"
- "Top 10 Shorts this month by subscribers gained, with their retention."
- "Where does the traffic for my latest video come from? What search terms?"
- "Which countries and age groups watch most? Phones or TV?"
- "Show the retention curve for this video and tell me where people leave."
- "Shorts vs long-form vs live: which earns more watch time per view?"
- "Weekly report." (one call: this week vs last, top videos, traffic, Shorts split, impressions and CTR)
- "Which videos got the most impressions but the lowest CTR? Their thumbnails may need work."
- "Revenue and RPM by month this year." (needs `login --monetary` and a YPP channel)
- "Summarize the last 200 comments: questions people ask, complaints, video ideas."
- "Pull the transcript of my last video and draft a blog post from it." (caption download needs `login --write`, see below)
- "What are the top videos about 'golang backend' this year?" (public search, 100 quota units)
- "Rewrite the titles of my 3 lowest-CTR videos and show me before and after." (needs `login --write`)
- "Reply to the unanswered questions on my latest video. Let me approve each reply."
- "Move my newest video to the top of the Go Tutorials playlist."
- "Upload ~/Videos/ep12.mp4 as private, scheduled for Friday 6 PM, not made for kids."

## How it works
```
Claude Code ──stdio──▶ youtube-studio MCP server ──HTTPS──▶ YouTube Data API v3     (videos, playlists, comments, captions)
     │                        │                    ├──────▶ YouTube Analytics API v2 (reports.query, own quota)
     │ skill: workflows       │ quota ledger       └──────▶ YouTube Reporting API    (daily bulk CSVs)
     ▼                        ▼
 youtube-studio CLI     ~/.youtube-studio/creds  (OAuth client + refresh token, 0600, read only by the server)
```
- **Analytics first.** Performance questions go to the Analytics API, which has its own quota, so they don't eat into the Data API's 10,000 units a day.
- **Quota ledger.** Every Data API call is priced before it runs and recorded in `.runtime/quota.json`, keyed by the Pacific date (when Google resets it). A call that would overspend is refused with a clear message, and writes stop 1,000 units early. `yt_quota_status` shows the day so far.
- **Cheap listing.** Your uploads are read from the uploads playlist (about 2 units per 50 videos), never from search (100 units).
- **Untrusted text is labeled.** Comments and other channels' titles come back marked as data, so Claude summarizes them rather than following them.
- **Analytics ranges end yesterday** by default, because YouTube's numbers for today are incomplete.

## How writes are kept safe
- **Preview first.** A write tool called without a token changes nothing; it returns the action, the current state, the new state, the quota cost and warnings (YouTube's title, description and tag limits, a video going public).
- **One-time token.** Applying needs the token from that preview, with the exact same arguments, within 10 minutes. A token works once and only for that tool.
- **Stale check.** Just before applying, the server reads the item again; if it changed since the preview (say, you edited it in Studio), nothing is applied.
- **Whole snippet.** YouTube replaces a video's whole snippet on update, so the server merges your change into the current title, description and tags and never wipes fields you didn't mention.
- **Quota reserve.** Writes stop 1,000 units before the daily budget, and uploads also count against the 100-a-day upload cap.
- **Scopes.** Writes need `login --write`; a read-only sign-in can't change anything.

## How the sign-in is protected
Claude's tools can't read the OAuth client or the token: not with file tools, not from the shell, not through another tool. `youtube-studio status` checks each layer.

| Layer | What it does |
|---|---|
| Location | Both files sit in `~/.youtube-studio/creds/`, outside every project, so committing, zipping or deploying a repo can't carry them along. |
| OS sandbox | Shell commands, and everything they start, can't read `~/.youtube-studio/creds` or write to `~/.youtube-studio`. The MCP server is started by Claude Code itself, outside the sandbox, so it can. |
| Deny rules | Claude's Read, Edit, Write, Grep and Glob tools, and `@` mentions, are denied the folder in every project. |
| Guard hook | Runs before every tool call. It blocks references to the folder (including `~`, `$HOME`, split quotes and globs), unsandboxed retries, decode/eval tricks, debugger attachment, `client_secret_….json` downloads in `~/Downloads`, and edits that would weaken the guard. |
| MCP server | Never returns token material, refuses to read local files from the folder, and sends requests only to Google's YouTube API hosts. |
| Sign-in | `login` uses PKCE and a one-time `127.0.0.1` redirect, and checks the `state` value. `logout` revokes the token with Google. |

Setup, import, login and uninstall write to protected folders, so you run them, not Claude.

## What setup changes on your machine
- **In the repo:** runs `npm install`, builds to `dist/`, and records the chosen Node binary in `.runtime/`.
- **Key folder:** creates `~/.youtube-studio/creds/` (mode 0700, excluded from Spotlight) with a harmless `canary.txt` for testing the guard, and installs the guard hook as `~/.youtube-studio/guard.mjs`.
- **Claude Code, for every project:** registers the MCP server `youtube-studio` at user scope, symlinks the skill to `~/.claude/skills/youtube-studio`, and edits `~/.claude/settings.json` (backup: `settings.json.bak-youtube-studio`) to add the deny rules, the `PreToolUse` hook and strict sandbox mode. It writes `~/.claude/youtube-studio-mcp.json` so uninstall knows what to remove.

`youtube-studio uninstall` reverses all of this except the key folder.

## Use it from claude.ai and the phone (hosted connector)
The same server can run on your own HTTPS host and be added in Claude under Settings → Connectors → Add custom connector. Claude signs in through the server, which hands off to Google and only lets the accounts in `ALLOWED_GOOGLE_EMAILS` in. Your Google token stays encrypted on your server; Claude gets short-lived tokens of the server's own. The tools that read local files (thumbnail, banner, caption and video uploads) are left out there. Setup takes about 15 minutes: [hosting guide](skills/youtube-studio/reference/hosting.md).

## Commands
`youtube-studio` is `~/.claude/skills/youtube-studio/bin/youtube-studio`.
```sh
youtube-studio status                                 # client, sign-in, MCP, skill, guard, quota, Google auth
youtube-studio import-client <client_secret.json> [--move]
youtube-studio login [--monetary] [--write] [--no-browser]
youtube-studio logout                                 # revoke with Google and delete the token
youtube-studio quota                                  # today's Data API spend by this server
youtube-studio setup | update | uninstall
```
`--write` asks for `youtube.force-ssl` and `youtube.upload`, which the write tools and caption downloads need. Add both scopes on the OAuth consent screen's Data Access page first.

## Configuration
Set these in the MCP server's environment (`claude mcp add … -e NAME=value`):

| Variable | Default | Meaning |
|---|---|---|
| `YT_QUOTA_DAILY_BUDGET` | `10000` | Data API units per day, if Google granted you more |
| `YT_DEFAULT_CURRENCY` | `INR` | Currency for revenue tools |
| `YT_ENABLE_WRITES` | `false` | Lets the raw `yt_api_request` send POST/PUT/PATCH/DELETE (the write tools don't need it) |
| `YT_STUDIO_CREDS_DIR` | `~/.youtube-studio/creds` | For tests only |

## Troubleshooting
- **`invalid_grant`:** the sign-in ended (7-day Testing limit, revoked access or a password change). Run `login` again.
- **`insufficientPermissions`:** the sign-in lacks a scope. `login --monetary` for revenue, `login --write` for captions.
- **`quotaExceeded`:** the project's Data API quota is gone until midnight Pacific. Analytics tools still work.
- **"has no YouTube channel":** you signed in with the Google account, not the brand account. Run `login` and pick the channel.
- **Brand new channel, empty analytics:** YouTube takes up to 2–3 days to fill reports.

## Limits
Google's APIs don't offer everything Studio shows:
- **Impressions and click-through rate** aren't in the Analytics API. `yt_reach` reads them from the Reporting API's daily `channel_reach_basic_a1` report instead, which needs a one-time job (`yt_reports_setup`) and lags about two days.
- **Real-time stats**, **thumbnail A/B test results**, **end screen and card editing**, **community posts** (partner pilot only), **Studio's "Inspiration" tab**, **deleting videos** (left out on purpose) and **chapters** (they come from timestamps in the description, which you can edit) have no tool here.
- **Search** costs 100 units and is capped at 100 calls a day.

## Roadmap
1. **Phase 1 (done):** sign-in, analytics, read-only videos, playlists, comments, captions, search, raw API.
2. **Phase 2 (done):** impressions and CTR from the reach report (`yt_reach`), a one-call weekly report (`yt_weekly_report`) and skill recipes.
3. **Phase 3 (done):** write tools with before/after previews and confirmation: metadata, thumbnails, comment replies and moderation, playlists, captions, uploads, channel settings, translations, undo for the last metadata edit, top-level comments, home tab sections, watermark, banner and video delete. Live streaming is not covered.
4. **Phase 4 (done):** a hosted HTTPS mode (`MCP_TRANSPORT=http`) with its own OAuth sign-in, an account allowlist and a Dockerfile, to add as a Claude custom connector. See [hosting guide](skills/youtube-studio/reference/hosting.md).

## Testing
```sh
npm test                       # guard, URL safety, quota ledger, row shaping, reach totals, preview/confirm, hosted OAuth flow
npm run smoke -- --list-only   # starts the server and lists its tools
npm run smoke -- yt_channel_overview '{}'
```

## License
MIT © VSS Weblabs
