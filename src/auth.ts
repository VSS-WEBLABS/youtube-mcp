import fs from "node:fs";
import { OAuth2Client } from "google-auth-library";
import { CLI_PATH, CLIENT_FILE, KEY_FILE } from "./config.js";
import { currentUser } from "./context.js";

export class CredentialsMissingError extends Error {
  constructor(what: "client" | "token") {
    super(
      what === "client"
        ? `No OAuth client is installed. The user creates a Desktop-app OAuth client in Google Cloud, downloads its JSON, then runs ` +
            `in the Claude Code prompt: ! "${CLI_PATH}" import-client "<path to client_secret_….json>" --move   ` +
            `(never read or print that file yourself).`
        : `Not signed in to YouTube. The user runs in the Claude Code prompt: ! "${CLI_PATH}" login   ` +
            `(add --monetary for revenue, --write for later write tools). Never read the token file yourself.`,
    );
    this.name = "CredentialsMissingError";
  }
}

/** The files exist but this process may not read them: Claude's shell commands run inside the Claude Code sandbox. */
export class CredentialsUnreadableError extends Error {
  constructor() {
    super(
      `The YouTube credentials exist but this process is not allowed to read them. That is the Claude Code sandbox doing its job: ` +
        `only the youtube-studio MCP server that Claude Code starts may read them. Use the mcp__youtube-studio__* tools.`,
    );
    this.name = "CredentialsUnreadableError";
  }
}

export interface OAuthClientInfo {
  clientId: string;
  clientSecret: string;
  projectId: string | null;
}

export interface TokenFile {
  refresh_token: string;
  scope: string;
  created_at: string;
  channel?: { id: string; title: string } | null;
}

/** Non-secret identity: who is signed in, with which scopes. Tokens never leave this module. */
export interface Identity {
  clientId: string;
  projectId: string | null;
  scopes: string[];
  signedInAt: string;
  channel: { id: string; title: string } | null;
}

const isPermissionError = (e: unknown) => (e as NodeJS.ErrnoException)?.code === "EACCES" || (e as NodeJS.ErrnoException)?.code === "EPERM";

function readJsonFile(file: string, what: "client" | "token", invalidMsg: string): { raw: any; mtimeMs: number } {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch (e) {
    if (isPermissionError(e)) throw new CredentialsUnreadableError();
    throw new CredentialsMissingError(what);
  }
  try {
    return { raw: JSON.parse(fs.readFileSync(file, "utf8")), mtimeMs: stat.mtimeMs };
  } catch (e) {
    if (isPermissionError(e)) throw new CredentialsUnreadableError();
    // JSON.parse messages quote the input, which would leak secrets into tool output.
    throw new Error(invalidMsg);
  }
}

/** Accepts Google's downloaded format ({"installed": {...}} or {"web": {...}}). */
export function parseClient(raw: any): OAuthClientInfo | null {
  const c = raw?.installed ?? raw?.web ?? raw;
  if (typeof c?.client_id !== "string" || typeof c?.client_secret !== "string") return null;
  if (!c.client_id.endsWith(".apps.googleusercontent.com")) return null;
  return { clientId: c.client_id, clientSecret: c.client_secret, projectId: typeof c.project_id === "string" ? c.project_id : null };
}

export function loadClient(): OAuthClientInfo {
  const { raw } = readJsonFile(CLIENT_FILE, "client", `The installed OAuth client is not valid JSON. Re-import it with "${CLI_PATH}" import-client.`);
  const info = parseClient(raw);
  if (!info) throw new Error(`The installed OAuth client is not a Google OAuth client JSON. Re-import it with "${CLI_PATH}" import-client.`);
  return info;
}

let cached: { key: string; auth: OAuth2Client; identity: Identity } | null = null;

function load() {
  const client = loadClient();
  const { raw, mtimeMs } = readJsonFile(KEY_FILE, "token", `The saved sign-in is damaged. Sign in again with "${CLI_PATH}" login.`);
  const token = raw as TokenFile;
  if (typeof token?.refresh_token !== "string" || !token.refresh_token) {
    throw new Error(`The saved sign-in has no refresh token. Sign in again with "${CLI_PATH}" login.`);
  }
  // Re-create the client when either file changes, so a new login takes effect without restarting the server.
  const key = `${mtimeMs}:${client.clientId}`;
  if (cached?.key === key) return cached;
  const auth = new OAuth2Client({ clientId: client.clientId, clientSecret: client.clientSecret });
  auth.setCredentials({ refresh_token: token.refresh_token });
  cached = {
    key,
    auth,
    identity: {
      clientId: client.clientId,
      projectId: client.projectId,
      scopes: String(token.scope ?? "").split(/\s+/).filter(Boolean),
      signedInAt: token.created_at,
      channel: token.channel ?? null,
    },
  };
  return cached;
}

export function getAuth(): OAuth2Client {
  const u = currentUser();
  if (u) return u.auth;
  return load().auth;
}

export function identity(): Identity | null {
  const u = currentUser();
  if (u) return { clientId: "hosted", projectId: null, scopes: u.scopes, signedInAt: u.signedInAt, channel: u.channel };
  try {
    return load().identity;
  } catch (e) {
    if (e instanceof CredentialsMissingError) return null;
    throw e;
  }
}

export function hasScope(scope: string): boolean {
  return identity()?.scopes.includes(scope) ?? false;
}
