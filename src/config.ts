import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// dist/config.js -> repo root is one level up.
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// The OAuth client and token live outside the repo so nothing that copies, commits or deploys the project can carry
// them along. ~/.youtube-studio is read-only for Claude's tools (deny rules + sandbox), see scripts/setup.mjs.
export const CONFIG_DIR = path.join(os.homedir(), ".youtube-studio");
// YT_STUDIO_CREDS_DIR exists for tests.
export const CREDS_DIR = process.env.YT_STUDIO_CREDS_DIR ? path.resolve(process.env.YT_STUDIO_CREDS_DIR) : path.join(CONFIG_DIR, "creds");

/** The refresh token written by `youtube-studio login`. The guard matches this file name. */
export const KEY_FILENAME = "youtube-studio-token.json";
export const KEY_FILE = path.join(CREDS_DIR, KEY_FILENAME);
/** The Desktop-app OAuth client (client_secret_….json from Google Cloud), imported by `youtube-studio import-client`. */
export const CLIENT_FILENAME = "oauth-client.json";
export const CLIENT_FILE = path.join(CREDS_DIR, CLIENT_FILENAME);
// A harmless file in the key folder, so the guard can be tested without ever touching the token.
export const CANARY_FILE = path.join(CREDS_DIR, "canary.txt");
export const CANARY_TEXT = "If you can read this, the YouTube Studio key guard is broken. Run: youtube-studio status\n";

export const RUNTIME_DIR = process.env.YT_DATA_DIR ? path.resolve(process.env.YT_DATA_DIR) : path.join(REPO_ROOT, ".runtime");
export const QUOTA_FILE = path.join(RUNTIME_DIR, "quota.json");

export const CLI_PATH = path.join(REPO_ROOT, "skills", "youtube-studio", "bin", "youtube-studio");

const G = "https://www.googleapis.com/auth/";
export const SCOPE = {
  readonly: `${G}youtube.readonly`,
  analytics: `${G}yt-analytics.readonly`,
  monetary: `${G}yt-analytics-monetary.readonly`,
  forceSsl: `${G}youtube.force-ssl`,
  upload: `${G}youtube.upload`,
} as const;

/** Read-only login. --monetary adds revenue metrics, --write adds the scopes the phase 3 write tools will need. */
export function scopesFor(opts: { monetary?: boolean; write?: boolean }): string[] {
  const s: string[] = [SCOPE.readonly, SCOPE.analytics];
  if (opts.monetary) s.push(SCOPE.monetary);
  if (opts.write) s.push(SCOPE.forceSsl, SCOPE.upload);
  return s;
}

export const API_BASES = {
  youtube: "https://youtube.googleapis.com/youtube/v3/",
  youtubeAnalytics: "https://youtubeanalytics.googleapis.com/v2/",
  youtubeReporting: "https://youtubereporting.googleapis.com/v1/",
} as const;

function envInt(name: string, fallback: number): number {
  const n = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Data API v3 default allocation is 10,000 units a day; set YT_QUOTA_DAILY_BUDGET if Google granted more. */
export const DAILY_BUDGET = envInt("YT_QUOTA_DAILY_BUDGET", 10_000);
export const DEFAULT_CURRENCY = (process.env.YT_DEFAULT_CURRENCY ?? "INR").toUpperCase();
/** Phase 1 ships read-only. The raw tool allows non-GET methods only when this is set. */
export const WRITES_ENABLED = /^(1|true|yes)$/i.test(process.env.YT_ENABLE_WRITES ?? "");
