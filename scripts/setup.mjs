#!/usr/bin/env node
// Installs the YouTube Studio MCP into Claude Code (user scope). Idempotent; re-run after moving the repo
// or switching Node versions.
//   --uninstall  reverses everything except the creds folder
//   --update     upgrades the Google/MCP libraries, verifies (build + tests + server start), rolls back on failure
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
// Secrets live outside the repo, in a folder that is read-only for Claude's tools (deny rules + sandbox below).
const CONFIG_DIR = path.join(os.homedir(), ".youtube-studio");
const CREDS = path.join(CONFIG_DIR, "creds");
const LEGACY_CREDS = path.join(REPO, "creds");
const KEY_FILENAME = "youtube-studio-token.json";
const CANARY = path.join(CREDS, "canary.txt");
const CANARY_TEXT = "If you can read this, the YouTube Studio key guard is broken. Run: youtube-studio status\n";
const GUARD_INSTALLED = path.join(CONFIG_DIR, "guard.mjs");
const RUNTIME = path.join(REPO, ".runtime");
const SERVER = path.join(REPO, "dist", "index.js");
const GUARD = path.join(REPO, "scripts", "guard-creds.mjs");
const SKILL_SRC = path.join(REPO, "skills", "youtube-studio");
const CLAUDE_DIR = path.join(os.homedir(), ".claude");
const SKILL_LINK = path.join(CLAUDE_DIR, "skills", "youtube-studio");
const SETTINGS = path.join(CLAUDE_DIR, "settings.json");
const MARKER = path.join(CLAUDE_DIR, "youtube-studio-mcp.json");
const MCP_NAME = "youtube-studio";
const MIN_NODE_MAJOR = 22;
const UPDATABLE = ["@googleapis/youtube", "@googleapis/youtubeanalytics", "@googleapis/youtubereporting", "google-auth-library", "@modelcontextprotocol/sdk", "zod"];

// "//abs/path" is Claude Code's syntax for an absolute path in permission rules. Read rules also cover Grep, Glob and
// @-mentions; mcp__ide__executeCode runs code outside the sandbox, so it is denied too.
const DENY_RULES = [`Read(/${CREDS}/**)`, `Edit(/${CONFIG_DIR}/**)`, "mcp__ide__executeCode"];
// Sandbox paths use ~ for the home directory.
const SANDBOX_DENY_READ = ["~/.youtube-studio/creds"];
const SANDBOX_DENY_WRITE = ["~/.youtube-studio"];
// Applied only when the user has no sandbox settings yet: keep network and the usual tool caches working, so the strict
// sandbox (no unsandboxed retries) does not get in the way of normal development.
const SANDBOX_DEFAULTS = {
  allowWrite: ["~/.npm", "~/.cache", "~/.config", "~/.local", "~/.gradle", "~/.android", "~/.m2", "~/.expo", "~/.cocoapods", "~/.yarn", "~/.pub-cache", "~/Library/Caches", "~/Library/Developer"],
  network: { allowedDomains: ["*"], allowLocalBinding: true, allowAllUnixSockets: true },
};
const isGuardHook = (h) => typeof h?.command === "string" && /guard-creds\.mjs|[\\/]\.youtube-studio[\\/]guard\.mjs/.test(h.command);
const LEGACY_README = `# Credentials have moved

Credentials are never stored in the repo. \`youtube-studio setup\` keeps the OAuth client and token in
\`~/.youtube-studio/creds/\` (mode 0600, outside any project, read-only for Claude's tools). See the README section
"How the key is protected". This folder only remains so old checkouts don't break; it can be deleted.
`;

const args = process.argv.slice(2);
const log = (s) => console.log(s);

// ---------------------------------------------------------------- node selection

function nodeVersion(bin) {
  const r = spawnSync(bin, ["-p", "process.versions.node"], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : undefined;
}

function cmpVersion(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** Newest Node >= 22 on this machine; prefers system installs (stable paths) over nvm ones. */
function pickNode() {
  const candidates = new Set([process.execPath, "/opt/homebrew/bin/node", "/usr/local/bin/node"]);
  for (const line of (spawnSync("which", ["-a", "node"], { encoding: "utf8" }).stdout ?? "").split("\n")) if (line.trim()) candidates.add(line.trim());
  const nvm = path.join(os.homedir(), ".nvm", "versions", "node");
  if (fs.existsSync(nvm)) for (const v of fs.readdirSync(nvm)) candidates.add(path.join(nvm, v, "bin", "node"));
  const found = [...candidates]
    .filter((bin) => fs.existsSync(bin))
    .map((bin) => ({ bin, version: nodeVersion(bin) }))
    .filter((x) => x.version && Number(x.version.split(".")[0]) >= MIN_NODE_MAJOR);
  if (!found.length) {
    throw new Error(`Node.js ${MIN_NODE_MAJOR}+ is required (Google's client libraries). Install it (e.g. \`nvm install ${MIN_NODE_MAJOR}\`) and re-run setup.`);
  }
  const stable = (bin) => (bin.includes(`${path.sep}.nvm${path.sep}`) ? 0 : 1);
  found.sort((a, b) => stable(b.bin) - stable(a.bin) || cmpVersion(b.version, a.version));
  return found[0];
}

const NODE = pickNode();
const NODE_DIR = path.dirname(NODE.bin);
const NPM = fs.existsSync(path.join(NODE_DIR, "npm")) ? path.join(NODE_DIR, "npm") : "npm";
const CHILD_ENV = { ...process.env, PATH: `${NODE_DIR}${path.delimiter}${process.env.PATH ?? ""}` };
// The hook runs the installed copy (in the read-only folder) and is told where the repo is, for the old creds location.
const GUARD_COMMAND = `"${NODE.bin}" "${GUARD_INSTALLED}" "${REPO}"`;

function run(cmd, cmdArgs, opts = {}) {
  return spawnSync(cmd, cmdArgs, { cwd: REPO, encoding: "utf8", env: CHILD_ENV, ...opts });
}

function must(label, r) {
  if (r.status !== 0) throw new Error(`${label} failed${r.stderr ? `:\n${r.stderr.slice(-2000)}` : ""}`);
}

// ---------------------------------------------------------------- steps

function build() {
  log(`• using Node ${NODE.version} (${NODE.bin})`);
  log("• npm install");
  must("npm install", run(NPM, ["install", "--no-audit", "--no-fund"], { stdio: ["ignore", "ignore", "pipe"] }));
  log("• npm run build");
  must("build", run(NPM, ["run", "build"], { stdio: ["ignore", "ignore", "pipe"] }));
  fs.mkdirSync(RUNTIME, { recursive: true });
  fs.writeFileSync(path.join(RUNTIME, "node-path"), NODE.bin + "\n");
}

function verify() {
  log("• npm test");
  must("tests", run(NPM, ["test"], { stdio: ["ignore", "pipe", "pipe"] }));
  log("• server start check");
  must("server start", run(NODE.bin, [path.join(REPO, "scripts", "smoke-test.mjs"), "--list-only"], { stdio: ["ignore", "pipe", "pipe"] }));
}

function update() {
  const files = ["package.json", "package-lock.json"].map((f) => path.join(REPO, f));
  const backups = files.map((f) => (fs.existsSync(f) ? fs.readFileSync(f) : undefined));
  const before = Object.fromEntries(UPDATABLE.map((p) => [p, installedVersion(p)]));
  log(`• upgrading ${UPDATABLE.join(", ")}`);
  try {
    must("npm install @latest", run(NPM, ["install", "--no-audit", "--no-fund", ...UPDATABLE.map((p) => `${p}@latest`)], { stdio: ["ignore", "ignore", "pipe"] }));
    build();
    verify();
  } catch (e) {
    log(`! update failed, rolling back: ${e.message.split("\n")[0]}`);
    files.forEach((f, i) => backups[i] && fs.writeFileSync(f, backups[i]));
    build();
    throw new Error("Update rolled back; the previous versions are still installed.");
  }
  for (const p of UPDATABLE) {
    const now = installedVersion(p);
    log(`    ${p}: ${before[p] ?? "?"}${now !== before[p] ? ` -> ${now}` : " (already latest)"}`);
  }
}

function installedVersion(pkg) {
  try {
    return JSON.parse(fs.readFileSync(path.join(REPO, "node_modules", pkg, "package.json"), "utf8")).version;
  } catch {
    return undefined;
  }
}

function ensureCreds() {
  for (const dir of [CONFIG_DIR, CREDS]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  }
  // Spotlight must not index the key folder; the canary lets the guard be tested without touching the key.
  fs.writeFileSync(path.join(CREDS, ".metadata_never_index"), "");
  if (!fs.existsSync(CANARY)) fs.writeFileSync(CANARY, CANARY_TEXT, { mode: 0o600 });

  const legacyKey = path.join(LEGACY_CREDS, KEY_FILENAME);
  const key = path.join(CREDS, KEY_FILENAME);
  if (fs.existsSync(legacyKey) && !fs.existsSync(key)) {
    try {
      fs.renameSync(legacyKey, key);
    } catch {
      fs.copyFileSync(legacyKey, key);
      fs.unlinkSync(legacyKey);
    }
    fs.chmodSync(key, 0o600);
    log(`• key moved out of the repo: ${legacyKey} -> ${key}`);
  }
  if (fs.existsSync(LEGACY_CREDS)) fs.writeFileSync(path.join(LEGACY_CREDS, "README.md"), LEGACY_README);
  log(`• key folder ready (0700, not indexed): ${CREDS}`);
}

function hasClaude() {
  return run("claude", ["--version"]).status === 0;
}

function registerMcp() {
  if (!hasClaude()) {
    log(`! claude CLI not found on PATH. Register manually:\n    claude mcp add -s user ${MCP_NAME} -- "${NODE.bin}" "${SERVER}"`);
    return;
  }
  run("claude", ["mcp", "remove", MCP_NAME, "-s", "user"]);
  must("claude mcp add", run("claude", ["mcp", "add", "-s", "user", MCP_NAME, "--", NODE.bin, SERVER]));
  log(`• MCP server registered (user scope): ${MCP_NAME} -> node ${NODE.version} ${SERVER}`);
}

function unregisterMcp() {
  if (!hasClaude()) return log("! claude CLI not found; remove the MCP server manually with: claude mcp remove youtube-studio -s user");
  const r = run("claude", ["mcp", "remove", MCP_NAME, "-s", "user"]);
  log(r.status === 0 ? "• MCP server removed" : "• MCP server was not registered");
}

function linkSkill() {
  fs.mkdirSync(path.dirname(SKILL_LINK), { recursive: true });
  let st;
  try {
    st = fs.lstatSync(SKILL_LINK);
  } catch {}
  if (st && !st.isSymbolicLink()) {
    log(`! ${SKILL_LINK} exists and is not a symlink; leaving it alone. Remove it and re-run to link this repo's skill.`);
    return;
  }
  if (st) fs.unlinkSync(SKILL_LINK);
  fs.symlinkSync(SKILL_SRC, SKILL_LINK, "dir");
  fs.chmodSync(path.join(SKILL_SRC, "bin", "youtube-studio"), 0o755);
  log(`• skill linked: ${SKILL_LINK} -> ${SKILL_SRC}`);
}

function unlinkSkill() {
  try {
    if (fs.lstatSync(SKILL_LINK).isSymbolicLink() && fs.readlinkSync(SKILL_LINK) === SKILL_SRC) {
      fs.unlinkSync(SKILL_LINK);
      return log("• skill link removed");
    }
  } catch {}
  log("• skill link not present");
}

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw new Error(`${file} is not valid JSON; fix it first (nothing was changed).`);
  }
}

function writeSettings(before, after) {
  const next = JSON.stringify(after, null, 2) + "\n";
  if (JSON.stringify(before, null, 2) + "\n" === next) return false;
  if (fs.existsSync(SETTINGS)) fs.copyFileSync(SETTINGS, `${SETTINGS}.bak-youtube-studio`);
  fs.mkdirSync(CLAUDE_DIR, { recursive: true });
  fs.writeFileSync(SETTINGS, next);
  return true;
}

/** Removes what a previous install added (from the marker, even if the repo has moved since) plus any guard hook. */
function stripOurEntries(s, { uninstall = false } = {}) {
  const previous = readJson(MARKER, {});
  const ours = new Set([...(previous.denyRules ?? []), ...DENY_RULES]);
  if (s.permissions?.deny) s.permissions.deny = s.permissions.deny.filter((r) => !ours.has(r));
  if (s.hooks?.PreToolUse) {
    s.hooks.PreToolUse = s.hooks.PreToolUse.map((m) => ({ ...m, hooks: (m.hooks ?? []).filter((h) => !isGuardHook(h)) })).filter((m) => m.hooks.length);
  }
  if (s.sandbox) {
    if (uninstall && previous.sandbox?.created) delete s.sandbox;
    else {
      if (uninstall && previous.sandbox?.before) Object.assign(s.sandbox, previous.sandbox.before);
      const drop = new Set([...(previous.sandbox?.denyRead ?? []), ...SANDBOX_DENY_READ, ...(previous.sandbox?.denyWrite ?? []), ...SANDBOX_DENY_WRITE]);
      for (const k of ["denyRead", "denyWrite"]) {
        if (Array.isArray(s.sandbox.filesystem?.[k])) s.sandbox.filesystem[k] = s.sandbox.filesystem[k].filter((p) => !drop.has(p));
      }
    }
  }
  return s;
}

function installGuards() {
  const before = readJson(SETTINGS, {});
  const previous = readJson(MARKER, {});
  const s = stripOurEntries(structuredClone(before));
  s.permissions ??= {};
  s.permissions.deny ??= [];
  s.permissions.deny.push(...DENY_RULES);
  s.hooks ??= {};
  s.hooks.PreToolUse ??= [];
  s.hooks.PreToolUse.push({ matcher: ".*", hooks: [{ type: "command", command: GUARD_COMMAND, timeout: 10 }] });

  // OS-level enforcement for shell commands. Strict: a command that fails inside the sandbox can't be retried outside it.
  const created = !before.sandbox || previous.sandbox?.created === true;
  const sandboxBefore = previous.sandbox?.before ?? { enabled: before.sandbox?.enabled, allowUnsandboxedCommands: before.sandbox?.allowUnsandboxedCommands };
  s.sandbox ??= {};
  s.sandbox.enabled = true;
  s.sandbox.allowUnsandboxedCommands = false;
  s.sandbox.filesystem ??= {};
  s.sandbox.filesystem.denyRead = [...new Set([...(s.sandbox.filesystem.denyRead ?? []), ...SANDBOX_DENY_READ])];
  s.sandbox.filesystem.denyWrite = [...new Set([...(s.sandbox.filesystem.denyWrite ?? []), ...SANDBOX_DENY_WRITE])];
  if (created) {
    s.sandbox.filesystem.allowWrite ??= SANDBOX_DEFAULTS.allowWrite;
    s.sandbox.network ??= SANDBOX_DEFAULTS.network;
  }

  // The hook runs the copy inside the read-only folder, so Claude can't edit it. The repo copy is the source.
  fs.copyFileSync(GUARD, GUARD_INSTALLED);
  fs.chmodSync(GUARD_INSTALLED, 0o600);

  const changed = writeSettings(before, s);
  const marker = {
    repo: REPO,
    node: NODE.bin,
    denyRules: DENY_RULES,
    hookCommand: GUARD_COMMAND,
    sandbox: { created, before: created ? undefined : sandboxBefore, denyRead: SANDBOX_DENY_READ, denyWrite: SANDBOX_DENY_WRITE },
    installedAt: new Date().toISOString(),
  };
  fs.writeFileSync(MARKER, JSON.stringify(marker, null, 2) + "\n");
  log(`• key guard ${changed ? "installed" : "already installed"} in ${SETTINGS}${changed ? ` (backup: ${path.basename(SETTINGS)}.bak-youtube-studio)` : ""}`);
  log(`    deny rules : ${DENY_RULES.join(", ")}`);
  log(`    hook       : PreToolUse, every tool -> ${GUARD_INSTALLED}`);
  log(
    `    sandbox    : on, strict (no unsandboxed retries); denyRead ${SANDBOX_DENY_READ.join(", ")}; denyWrite ${SANDBOX_DENY_WRITE.join(", ")}` +
      (created ? "; network open; common tool caches writable" : "; your other sandbox settings were kept"),
  );
}

function removeGuards() {
  const before = readJson(SETTINGS, {});
  const s = stripOurEntries(structuredClone(before), { uninstall: true });
  if (s.hooks?.PreToolUse && !s.hooks.PreToolUse.length) delete s.hooks.PreToolUse;
  if (s.hooks && !Object.keys(s.hooks).length) delete s.hooks;
  for (const k of ["denyRead", "denyWrite"]) if (s.sandbox?.filesystem?.[k] && !s.sandbox.filesystem[k].length) delete s.sandbox.filesystem[k];
  log(writeSettings(before, s) ? "• key guard removed from settings" : "• key guard not present in settings");
  fs.rmSync(MARKER, { force: true });
  fs.rmSync(GUARD_INSTALLED, { force: true });
}

const blockedBySandbox = (e) => e?.code === "EPERM" || e?.code === "EACCES";

try {
  if (args.includes("--uninstall")) {
    log("Uninstalling YouTube Studio MCP integration...");
    unregisterMcp();
    unlinkSkill();
    removeGuards();
    log(`Done. The key folder (${CREDS}) was left untouched.`);
  } else {
    log(args.includes("--update") ? "Updating YouTube Studio MCP..." : "Installing YouTube Studio MCP integration...");
    if (args.includes("--update")) update();
    else build();
    ensureCreds();
    registerMcp();
    linkSkill();
    installGuards();
    log(`
Done. Restart Claude Code: the sandbox and the guard hook load at startup.
Credentials: run these yourself (Claude's shell is not allowed to write the key folder, by design):
  ! "${path.join(SKILL_SRC, "bin", "youtube-studio")}" import-client <downloaded client_secret_….json> --move
  ! "${path.join(SKILL_SRC, "bin", "youtube-studio")}" login            (add --write and/or --monetary as needed)`);
  }
} catch (e) {
  if (blockedBySandbox(e)) {
    console.error(
      `setup failed: ${e.message}\nThe Claude Code sandbox blocked a write to a protected folder. That is expected when Claude runs setup: ` +
        `run it yourself, in the Claude Code prompt as\n  ! "${path.join(SKILL_SRC, "bin", "youtube-studio")}" setup\nor in a terminal.`,
    );
  } else console.error(`setup failed: ${e.message}`);
  process.exit(1);
}
