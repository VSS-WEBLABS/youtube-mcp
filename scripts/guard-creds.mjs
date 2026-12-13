#!/usr/bin/env node
// Claude Code PreToolUse hook, run for every tool (matcher ".*"). The installed copy is ~/.youtube-studio/guard.mjs,
// registered in ~/.claude/settings.json by scripts/setup.mjs, which passes the repo path as argv[2].
//
// Keeps Claude's tools away from the YouTube Studio OAuth token and client secret ("the key") and from the settings that protect it:
//   1. shell commands (Bash, PowerShell, Monitor): no reference to the key folder (literal, ~, $HOME, split quotes,
//      globs), no unsandboxed retry (dangerouslyDisableSandbox), no decode/eval tricks that hide a path, no debugger
//      that could read the key out of the MCP server's memory, no shell writes to Claude Code settings;
//   2. every other tool: no path argument into the key folder (Read, Edit, Write, Grep, Glob, Artifact uploads, MCP tools);
//   3. tamper: no edit that weakens the guard: the installed hook, the deny rules, the sandbox settings, or a project
//      settings file that would switch the sandbox off.
// Free text (file contents, prompts, descriptions) is not checked, so docs and code may mention the key folder.
//
// This is one layer of three. Claude Code's deny rules run regardless of this hook, and the OS sandbox stops shell
// commands that reach the file without naming it (node -e, python -c, grep -r .). It fails closed for shell and edit tools.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const HOME = os.homedir();
export const CONFIG_DIR = path.join(HOME, ".youtube-studio");
export const CREDS_DIR = path.join(CONFIG_DIR, "creds");
export const KEY_FILENAME = "youtube-studio-token.json";
export const GUARD_FILE = path.join(CONFIG_DIR, "guard.mjs");
export const USER_SETTINGS = path.join(HOME, ".claude", "settings.json");

const SHELL_TOOLS = new Set(["Bash", "PowerShell", "Monitor"]);
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
// Free-text fields are not paths. Checking them would block writing docs or code that mention the key folder.
const CONTENT_KEYS = new Set(["content", "new_string", "old_string", "new_source", "prompt", "description", "message", "body", "text", "reason", "title", "label", "summary", "notes"]);

const PREFIX = "Blocked by the YouTube Studio key guard";
const ADVICE = "The key is used only by the youtube-studio MCP server: call its tools, or ask the user to run this themselves with '!' in the prompt.";
const deny = (layer, why) => ({ layer, reason: `${PREFIX} (${layer}): ${why} ${ADVICE}` });

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const lower = (p) => p.toLowerCase();
const insideOrEqual = (dir, p) => p === dir || p.startsWith(dir.endsWith("/") ? dir : dir + "/");

/** Shell text with quoting removed and ~ / $HOME expanded, lower-cased, so split or quoted paths still read as paths. */
export function normalize(text) {
  return text
    .replace(/\$'((?:[^'\\]|\\.)*)'/g, "$1")
    .replace(/["'\\]/g, "")
    .replace(/\$\{?HOME\}?/g, HOME)
    .replace(/(^|[\s=:;|&(<>])~(?=\/|$|[\s;|&)])/g, `$1${HOME}`)
    .replace(/\/{2,}/g, "/")
    .toLowerCase();
}

function globToRegExp(glob) {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
      } else re += "[^/]*";
    } else if (c === "?") re += "[^/]";
    else if (c === "[") {
      const end = glob.indexOf("]", i);
      if (end > i) {
        re += glob.slice(i, end + 1);
        i = end;
      } else re += "\\[";
    } else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end > i) {
        re += "(" + glob.slice(i + 1, end).split(",").map(escapeRe).join("|") + ")";
        i = end;
      } else re += "\\{";
    } else re += escapeRe(c);
  }
  return new RegExp(`^${re}$`);
}

const hasGlob = (s) => /[*?[{]/.test(s);

/** A path-like token (absolute, or resolved against cwd) names or could expand to one of the secret paths. */
function tokenHitsSecret(token, cwd, secrets) {
  if (!token || token === "-" || token.startsWith("-")) return false;
  let p = token;
  if (p.startsWith("./") || p.startsWith("../") || !p.startsWith("/")) p = path.posix.join(lower(cwd), p);
  p = path.posix.normalize(p);
  if (hasGlob(p)) {
    const re = globToRegExp(p);
    return secrets.some((s) => re.test(s));
  }
  return secrets.some((s) => insideOrEqual(s, p));
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return undefined;
  }
}

function checkShell(input, cwd, secrets, legacy) {
  if (input.dangerouslyDisableSandbox === true) {
    return deny("unsandboxed", "this command asked to run outside the Claude Code sandbox, which is what keeps shell commands away from the key. If the sandboxed run fails, the user can run the command.");
  }
  const raw = String(input.command);
  const cmd = normalize(raw);
  const cwdLower = lower(cwd);

  if (insideOrEqual(lower(CONFIG_DIR), cwdLower) || (legacy && insideOrEqual(lower(legacy), cwdLower))) {
    return deny("key folder", "the working directory is the key folder.");
  }
  if (/\bbase64\b[^|;&]*\s(-d|-D|--decode)\b|\bxxd\s+-r\b|\buudecode\b|(^|[\s;|&(])eval\s|\bprintf\b[^|;&]*\\\\?(x[0-9a-fA-F]{2}|[0-7]{3})/.test(raw)) {
    return deny("obfuscation", "decode/eval tricks are not allowed because they can hide a path to the key.");
  }
  if (/(^|[\s;|&(])(lldb|gdb|gcore|vmmap|leaks|heap)\b/.test(cmd) || /\s-inum\b/.test(cmd)) {
    return deny("debugger", "attaching a debugger or addressing files by inode could reach the key or the MCP server's memory.");
  }
  if (cmd.includes(".youtube-studio") || cmd.includes("youtube-studio-token")) {
    return deny("key folder", "the command references the key folder or the key file.");
  }
  if (legacy && (cmd.includes(lower(legacy)) || cmd.includes(`${lower(path.basename(path.dirname(legacy)))}/cred`))) {
    return deny("key folder", "the command references the old key folder inside the repo.");
  }
  if (/downloads\/[^\s]*(youtube-studio|client_secret|oauth-client)|downloads\/\*/.test(cmd) && !cmd.includes("import-client")) {
    return deny("downloaded key", "that looks like an OAuth client secret Google saved to Downloads; the user imports it with 'youtube-studio import-client'.");
  }
  // Redirects to stderr/stdout or /dev/null are not file writes.
  const noStdRedirects = cmd.replace(/\d?>&\d|&>|\d?>\s*\/dev\/null/g, "");
  if (/\.claude\/settings(\.local)?\.json/.test(cmd) && /(^|[\s;|&(])(sed|tee|rm|mv|cp|python3?|node|perl|ruby|truncate|install|ln)\b|>/.test(noStdRedirects)) {
    return deny("settings", "shell writes to Claude Code settings could remove the guard; the user edits those files.");
  }
  for (const token of cmd.split(/[\s;|&()<>=`]+/)) {
    if (tokenHitsSecret(token, cwd, secrets)) return deny("key folder", `"${token}" names or could expand to the key folder.`);
  }
  return null;
}

function collectStrings(value, key, out) {
  if (typeof value === "string") {
    if (!CONTENT_KEYS.has(key)) out.push(value);
  } else if (Array.isArray(value)) value.forEach((v) => collectStrings(v, key, out));
  else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) collectStrings(v, k, out);
}

function checkPaths(tool, input, cwd, secrets, legacy) {
  const strings = [];
  collectStrings(input, "", strings);
  if (typeof input.path === "string") {
    // Grep's glob and Glob's pattern are relative to the tool's path, not to cwd.
    for (const k of ["glob", "pattern"]) if (typeof input[k] === "string" && !input[k].startsWith("/")) strings.push(path.posix.join(input.path, input[k]));
    // A recursive search from above the key folder would walk into it.
    if ((tool === "Grep" || tool === "Glob") && insideOrEqual(normalize(input.path), lower(CONFIG_DIR))) {
      return deny("key folder", "a recursive search from there includes the key folder; search a narrower directory.");
    }
  }
  for (const s of strings) {
    const n = normalize(s);
    if (n.includes(".youtube-studio") || n.includes("youtube-studio-token") || (legacy && n.includes(lower(legacy)))) {
      return deny("key folder", "an argument references the key folder or the key file.");
    }
    if (tokenHitsSecret(n, cwd, secrets)) return deny("key folder", `"${s}" names or could expand to the key folder.`);
    const real = safeRealpath(path.resolve(cwd, s.startsWith("~/") ? path.join(HOME, s.slice(2)) : s));
    if (real && tokenHitsSecret(lower(real), cwd, secrets)) return deny("key folder", `"${s}" resolves to the key folder.`);
  }
  return null;
}

function editedTexts(tool, input) {
  const out = [];
  for (const k of ["content", "new_string", "old_string", "new_source"]) if (typeof input[k] === "string") out.push(input[k]);
  if (Array.isArray(input.edits)) for (const e of input.edits) for (const k of ["old_string", "new_string"]) if (typeof e?.[k] === "string") out.push(e[k]);
  return out;
}

/** True when ~/.claude/settings.json still carries every piece of the guard. */
export function guardIntact(s) {
  const sb = s?.sandbox ?? {};
  const fsx = sb.filesystem ?? {};
  const has = (arr, needle) => Array.isArray(arr) && arr.some((x) => typeof x === "string" && normalize(x).includes(needle));
  const hook = Array.isArray(s?.hooks?.PreToolUse) && s.hooks.PreToolUse.some((m) => (m?.hooks ?? []).some((h) => typeof h?.command === "string" && /guard/.test(h.command)));
  return (
    sb.enabled === true &&
    sb.allowUnsandboxedCommands === false &&
    has(fsx.denyRead, ".youtube-studio/creds") &&
    has(fsx.denyWrite, ".youtube-studio") &&
    hook &&
    has(s?.permissions?.deny, ".youtube-studio/creds") &&
    has(s?.permissions?.deny, ".youtube-studio/**") &&
    has(s?.permissions?.deny, "mcp__ide__executecode")
  );
}

function checkTamper(tool, input, cwd) {
  const target = input.file_path ?? input.notebook_path;
  if (typeof target !== "string") return null;
  const abs = path.resolve(cwd, target.startsWith("~/") ? path.join(HOME, target.slice(2)) : target);
  const candidates = [abs, safeRealpath(abs)].filter(Boolean);
  if (candidates.some((p) => insideOrEqual(CONFIG_DIR, p))) return deny("key folder", "the key folder is read-only for Claude.");
  const isUserSettings = candidates.includes(USER_SETTINGS);
  const isAnySettings = candidates.some((p) => /(^|\/)\.claude\/settings(\.local)?\.json$/.test(p));
  if (!isAnySettings) return null;
  const texts = editedTexts(tool, input);
  if (isUserSettings) {
    if (tool === "Write") {
      let parsed;
      try {
        parsed = JSON.parse(input.content);
      } catch {
        return deny("tamper", "this would replace ~/.claude/settings.json with something that is not valid JSON.");
      }
      return guardIntact(parsed) ? null : deny("tamper", "this would remove or weaken the key guard in ~/.claude/settings.json (hook, deny rules or sandbox).");
    }
    if (texts.some((t) => /sandbox|hooks|guard|\.youtube-studio|deny|allowUnsandboxed/i.test(t))) {
      return deny("tamper", "edits to the guard's own settings in ~/.claude/settings.json (hook, deny rules, sandbox) are reserved for the user.");
    }
    return null;
  }
  if (texts.some((t) => /sandbox|enableWeaker|excludedCommands|allowUnsandboxed|dangerously/i.test(t))) {
    return deny("tamper", "a project settings file can switch the Claude Code sandbox off, which would expose the key to shell commands.");
  }
  return null;
}

/**
 * Returns null to allow, or { layer, reason } to deny.
 * opts.repo: the repo path, so the old <repo>/creds location stays covered.
 */
export function decide(payload, opts = {}) {
  const tool = typeof payload?.tool_name === "string" ? payload.tool_name : "";
  const input = payload?.tool_input && typeof payload.tool_input === "object" ? payload.tool_input : {};
  const cwd = typeof payload?.cwd === "string" && payload.cwd ? payload.cwd : process.cwd();
  const legacy = opts.repo ? path.join(opts.repo, "creds") : null;
  const secrets = [CONFIG_DIR, CREDS_DIR, path.join(CREDS_DIR, KEY_FILENAME), GUARD_FILE, ...(legacy ? [legacy, path.join(legacy, KEY_FILENAME)] : [])].map(lower);

  if (SHELL_TOOLS.has(tool) || typeof input.command === "string") return checkShell(input, cwd, secrets, legacy);
  if (EDIT_TOOLS.has(tool)) {
    const tamper = checkTamper(tool, input, cwd);
    if (tamper) return tamper;
  }
  return checkPaths(tool, input, cwd, secrets, legacy);
}

function guessRepo(scriptPath) {
  // Running from <repo>/scripts/guard-creds.mjs (the source copy) rather than the installed copy.
  const dir = path.dirname(scriptPath);
  return path.basename(dir) === "scripts" ? path.dirname(dir) : undefined;
}

const scriptPath = process.argv[1] ? path.resolve(process.argv[1]) : "";
if (scriptPath && import.meta.url === pathToFileURL(scriptPath).href) {
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch {
    process.exit(0);
  }
  const repo = process.argv[2] || guessRepo(scriptPath);
  let result = null;
  try {
    result = decide(payload, { repo });
  } catch (e) {
    const tool = payload?.tool_name ?? "";
    if (SHELL_TOOLS.has(tool) || EDIT_TOOLS.has(tool)) result = deny("internal", `the guard hit an error (${e?.message ?? e}) and refuses rather than guess.`);
  }
  if (result) {
    process.stdout.write(
      JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: result.reason } }),
    );
  }
  process.exit(0);
}
