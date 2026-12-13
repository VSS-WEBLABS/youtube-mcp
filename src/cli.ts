#!/usr/bin/env node
// youtube-studio CLI: imports the OAuth client and signs in to YouTube without ever printing a secret or token.
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { CodeChallengeMethod, OAuth2Client } from "google-auth-library";
import { youtube } from "@googleapis/youtube";
import { CredentialsUnreadableError, getAuth, identity, loadClient, parseClient, type TokenFile } from "./auth.js";
import { CANARY_FILE, CANARY_TEXT, CLI_PATH, CLIENT_FILE, CONFIG_DIR, CREDS_DIR, KEY_FILE, scopesFor } from "./config.js";
import { guardStatus } from "./guard-status.js";
import { usage } from "./quota.js";
import { describeError, expandHome } from "./util.js";

const USAGE = `Usage: youtube-studio <command>

  status                                 Show OAuth client / sign-in / MCP / skill / guard state and today's quota
  import-client <client_secret.json> [--move]
                                         Install the Desktop-app OAuth client from Google Cloud (--move deletes the original)
  login [--monetary] [--write] [--no-browser]
                                         Sign in to the YouTube channel in your browser (PKCE, loopback redirect)
                                           --monetary  adds revenue metrics (YouTube Partner Program channels)
                                           --write     adds the scopes later write tools and caption downloads need
  logout                                 Revoke the sign-in with Google and delete the saved token
  quota                                  Today's YouTube Data API spend by this server
  setup | update | uninstall             Install, upgrade (with rollback) or remove the Claude Code integration
`;

function fail(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}

function sandboxHint(cmd: string) {
  return (
    `writing to ${CREDS_DIR} was blocked. If Claude ran this, that is the Claude Code sandbox working as designed: the key folder is off limits ` +
    `to Claude's shell. Run it yourself, in the Claude Code prompt as\n  ! "${CLI_PATH}" ${cmd}\nor in a terminal.`
  );
}

function prepareCredsDir() {
  fs.mkdirSync(CREDS_DIR, { recursive: true, mode: 0o700 });
  fs.chmodSync(CREDS_DIR, 0o700);
  if (path.dirname(CREDS_DIR) === CONFIG_DIR) fs.chmodSync(CONFIG_DIR, 0o700);
  // Spotlight must not index the folder; the canary lets the guard be tested without touching a secret.
  fs.writeFileSync(path.join(CREDS_DIR, ".metadata_never_index"), "");
  if (!fs.existsSync(CANARY_FILE)) fs.writeFileSync(CANARY_FILE, CANARY_TEXT, { mode: 0o600 });
}

function writeSecret(file: string, value: unknown) {
  const tmp = path.join(CREDS_DIR, `.write-${process.pid}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}

function importClient(args: string[]) {
  const src = args.find((a) => !a.startsWith("--"));
  if (!src) fail("import-client needs the path to the downloaded client_secret_….json.");
  const source = path.resolve(expandHome(src));
  if (!fs.existsSync(source)) fail(`File not found: ${source}`);
  let parsed: any;
  try {
    parsed = JSON.parse(fs.readFileSync(source, "utf8"));
  } catch {
    fail("File is not valid JSON. Download it again from Google Cloud > APIs & Services > Credentials > your OAuth client > Download JSON.");
  }
  if (parsed?.type === "service_account") fail("That is a service-account key. YouTube channels need an OAuth client of type 'Desktop app' instead.");
  const info = parseClient(parsed);
  if (!info) fail("Not a Google OAuth client JSON (expected client_id ending in .apps.googleusercontent.com and client_secret).");
  if (parsed.web) console.warn("warning: this is a 'Web application' client. 'Desktop app' is recommended; a web client needs http://127.0.0.1 redirect URIs added by hand.");
  try {
    prepareCredsDir();
    writeSecret(CLIENT_FILE, parsed.installed ? { installed: parsed.installed } : parsed);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") fail(sandboxHint(`import-client "${src}" --move`));
    throw e;
  }
  const moved = args.includes("--move");
  if (moved) fs.unlinkSync(source);
  console.log(`Imported OAuth client.
  client id : ${info.clientId.slice(0, 12)}…
  project   : ${info.projectId ?? "(unknown)"}
  stored at : ${CLIENT_FILE} (0600, outside the repo)
  original  : ${moved ? "deleted" : `${source} (delete it once you're done)`}

Next: ! "${CLI_PATH}" login`);
}

function openBrowser(url: string): boolean {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "cmd" : "xdg-open";
  const args = process.platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(cmd, args, { stdio: "ignore", detached: true });
    child.on("error", () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/** Waits for Google's redirect to the loopback server; resolves with the authorization code. */
function waitForCode(server: http.Server, state: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Timed out waiting for the browser sign-in (5 minutes).")), timeoutMs);
    server.on("request", (req, res) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      if (u.pathname !== "/callback") {
        res.writeHead(404).end();
        return;
      }
      const done = (status: number, msg: string) => {
        res.writeHead(status, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><title>YouTube Studio MCP</title><p style="font:16px system-ui">${msg}</p>`);
      };
      if (u.searchParams.get("state") !== state) {
        done(400, "Sign-in state did not match. Close this tab and run login again.");
        return;
      }
      const err = u.searchParams.get("error");
      const code = u.searchParams.get("code");
      clearTimeout(timer);
      if (err || !code) {
        done(400, `Sign-in was not completed (${err ?? "no code"}). You can close this tab.`);
        reject(new Error(`Google returned ${err ?? "no authorization code"}.`));
        return;
      }
      done(200, "Signed in. You can close this tab and go back to Claude Code.");
      resolve(code);
    });
  });
}

async function login(args: string[]) {
  let client;
  try {
    client = loadClient();
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
  }
  try {
    prepareCredsDir();
    fs.accessSync(CREDS_DIR, fs.constants.W_OK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") fail(sandboxHint(`login ${args.join(" ")}`.trim()));
    throw e;
  }
  const scopes = scopesFor({ monetary: args.includes("--monetary"), write: args.includes("--write") });
  const server = http.createServer();
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const redirectUri = `http://127.0.0.1:${port}/callback`;
  const oauth = new OAuth2Client({ clientId: client.clientId, clientSecret: client.clientSecret, redirectUri });
  const { codeVerifier, codeChallenge } = await oauth.generateCodeVerifierAsync();
  const state = crypto.randomBytes(16).toString("hex");
  const url = oauth.generateAuthUrl({
    access_type: "offline",
    prompt: "consent select_account",
    scope: scopes,
    include_granted_scopes: false,
    state,
    code_challenge_method: CodeChallengeMethod.S256,
    code_challenge: codeChallenge,
  });

  console.log(`Opening Google sign-in. Pick the Google account (or brand account) that owns the channel.\nScopes: ${scopes.map((s) => s.split("/").pop()).join(", ")}`);
  if (args.includes("--no-browser") || !openBrowser(url)) console.log(`\nOpen this URL in a browser on this computer:\n${url}\n`);
  else console.log(`If no browser opened, visit:\n${url}\n`);

  let code: string;
  try {
    code = await waitForCode(server, state, 5 * 60_000);
  } finally {
    server.close();
  }
  const { tokens } = await oauth.getToken({ code, codeVerifier, redirect_uri: redirectUri });
  if (!tokens.refresh_token) fail("Google did not return a refresh token. Remove this app's access at https://myaccount.google.com/permissions and run login again.");
  oauth.setCredentials(tokens);

  let channel: TokenFile["channel"] = null;
  try {
    const res = await youtube({ version: "v3", auth: oauth as any }).channels.list({ part: ["snippet"], mine: true });
    const ch = res.data.items?.[0];
    if (ch) channel = { id: ch.id!, title: ch.snippet?.title ?? "" };
  } catch (e) {
    console.warn(`warning: signed in, but reading the channel failed: ${JSON.stringify(describeError(e))}`);
  }
  const record: TokenFile = { refresh_token: tokens.refresh_token, scope: tokens.scope ?? scopes.join(" "), created_at: new Date().toISOString(), channel };
  writeSecret(KEY_FILE, record);
  const granted = record.scope.split(/\s+/).map((s) => s.split("/").pop());
  console.log(`Signed in.
  channel : ${channel ? `${channel.title} (${channel.id})` : "none found on this Google account; sign in again and pick the brand account that owns the channel"}
  scopes  : ${granted.join(", ")}
  token   : ${KEY_FILE} (0600, never shown)

The MCP server picks this up on its next call; no restart needed.
While the Google Cloud OAuth app is in "Testing", Google ends this sign-in after 7 days. Publish it to "In production" to keep it.`);
  if (scopes.some((s) => !record.scope.includes(s))) console.warn("warning: you did not grant every requested scope; some tools will refuse.");
}

async function logout() {
  if (!fs.existsSync(KEY_FILE)) {
    console.log("Not signed in.");
    return;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(KEY_FILE, "utf8")) as TokenFile;
    const c = loadClient();
    await new OAuth2Client({ clientId: c.clientId, clientSecret: c.clientSecret }).revokeToken(raw.refresh_token);
    console.log("Revoked the sign-in with Google.");
  } catch {
    console.log("Could not revoke with Google (already revoked or offline); deleting the local token anyway.");
  }
  try {
    fs.unlinkSync(KEY_FILE);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "EPERM" || code === "EACCES") fail(sandboxHint("logout"));
    throw e;
  }
  console.log(`Deleted ${KEY_FILE}.`);
}

async function status() {
  const lines: string[] = [];
  let id: ReturnType<typeof identity> = null;
  let unreadable = false;
  let clientOk = false;
  try {
    loadClient();
    clientOk = true;
    id = identity();
  } catch (e) {
    if (e instanceof CredentialsUnreadableError) unreadable = true;
  }
  if (unreadable) lines.push("credentials    : present, but not readable from this process (Claude Code sandbox, as designed; the MCP server reads them)");
  else {
    lines.push(`oauth client   : ${clientOk ? `installed at ${CLIENT_FILE}` : `NOT installed -> run yourself: ! "${CLI_PATH}" import-client <client_secret_….json> --move`}`);
    lines.push(
      `sign-in        : ${
        id ? `${id.channel ? `${id.channel.title} (${id.channel.id})` : "no channel"}, since ${id.signedInAt}; scopes ${id.scopes.map((s) => s.split("/").pop()).join(", ")}` : `NOT signed in -> run yourself: ! "${CLI_PATH}" login`
      }`,
    );
  }
  const mcp = spawnSync("claude", ["mcp", "get", "youtube-studio"], { encoding: "utf8", timeout: 20_000 });
  lines.push(`mcp server     : ${mcp.status === 0 ? "registered (youtube-studio)" : "not registered -> youtube-studio setup"}`);
  const link = path.join(os.homedir(), ".claude", "skills", "youtube-studio");
  let skill = "not linked -> youtube-studio setup";
  try {
    skill = `linked -> ${fs.realpathSync(link)}`;
  } catch {}
  lines.push(`skill          : ${skill}`);
  const g = guardStatus();
  const sandbox = !g.sandbox.enabled ? "OFF" : `on${g.sandbox.strict ? ", strict" : ", NOT strict"}${g.sandbox.denyRead && g.sandbox.denyWrite ? "" : ", key folder NOT denied"}`;
  lines.push(`key guard      : ${g.ok ? "complete" : "INCOMPLETE"} (hook: ${g.hook}${g.hookCurrent === false ? ", outdated copy" : ""}; deny rules: ${g.denyRules ? "yes" : "no"}; sandbox: ${sandbox})`);
  for (const p of g.problems) lines.push(`                 ! ${p}`);
  if (g.fix) lines.push(`                 fix: ${g.fix}`);
  const u = usage();
  lines.push(`data api quota : ${u.unitsUsed}/${u.dailyBudget} units today (Pacific ${u.pacificDate}), search ${u.searchCalls}`);
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  lines.push(`node           : ${process.versions.node}${nodeMajor < 22 ? "  <-- Google's libraries need 22+; run: youtube-studio setup" : ""}`);
  console.log(lines.join("\n"));
  if (id) {
    try {
      await getAuth().getAccessToken();
      console.log("google auth    : sign-in accepted");
    } catch (e) {
      console.log(`google auth    : FAILED ${JSON.stringify(describeError(e))}`);
    }
  }
}

const [cmd, ...rest] = process.argv.slice(2);
switch (cmd) {
  case "import-client":
    importClient(rest);
    break;
  case "login":
    await login(rest);
    break;
  case "logout":
    await logout();
    break;
  case "status":
    await status();
    break;
  case "quota":
    console.log(JSON.stringify(usage(), null, 2));
    break;
  case undefined:
  case "help":
  case "--help":
  case "-h":
    console.log(USAGE);
    break;
  default:
    fail(`unknown command "${cmd}"\n\n${USAGE}`);
}
