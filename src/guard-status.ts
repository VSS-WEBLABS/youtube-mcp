import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CLI_PATH, CONFIG_DIR, CREDS_DIR, REPO_ROOT } from "./config.js";

/** The state of each layer that keeps Claude away from the key, read from the user's Claude Code settings. */
export interface GuardStatus {
  ok: boolean;
  problems: string[];
  fix?: string;
  hook: "every tool" | "Bash only" | "missing";
  /** Installed copy identical to scripts/guard-creds.mjs; null when the installed copy is missing. */
  hookCurrent: boolean | null;
  denyRules: boolean;
  sandbox: { enabled: boolean; strict: boolean; denyRead: boolean; denyWrite: boolean };
  /** Project settings files in cwd that set sandbox options (they can override the user settings). */
  projectOverrides: string[];
  /** Managed settings exist, the only place a sandbox config can't be loosened from. */
  managed: boolean;
}

const USER_SETTINGS = path.join(os.homedir(), ".claude", "settings.json");
const MANAGED_SETTINGS = ["/Library/Application Support/ClaudeCode/managed-settings.json", "/etc/claude-code/managed-settings.json"];

function readJson(file: string): any {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

function sha256(file: string): string | undefined {
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  } catch {
    return undefined;
  }
}

const mentions = (arr: unknown, needle: string) =>
  Array.isArray(arr) && arr.some((x) => typeof x === "string" && x.replace(/^~(?=\/|$)/, os.homedir()).includes(needle));

export function guardStatus(cwd = process.cwd()): GuardStatus {
  const s = readJson(USER_SETTINGS) ?? {};
  const problems: string[] = [];

  const hooks: { matcher?: string; command?: string }[] = (s.hooks?.PreToolUse ?? []).flatMap((m: any) =>
    (m?.hooks ?? []).map((h: any) => ({ matcher: m?.matcher, command: h?.command })),
  );
  const guard = hooks.find((h) => typeof h.command === "string" && /guard/.test(h.command));
  const hook: GuardStatus["hook"] = !guard ? "missing" : guard.matcher === undefined || [".*", "", "*"].includes(guard.matcher) ? "every tool" : "Bash only";
  const installed = path.join(CONFIG_DIR, "guard.mjs");
  const hookCurrent = fs.existsSync(installed) ? sha256(installed) === sha256(path.join(REPO_ROOT, "scripts", "guard-creds.mjs")) : null;

  const deny = s.permissions?.deny;
  const denyRules = mentions(deny, `${CREDS_DIR}/**`) && mentions(deny, `${CONFIG_DIR}/**`) && mentions(deny, "mcp__ide__executeCode");

  const sb = s.sandbox ?? {};
  const sandbox = {
    enabled: sb.enabled === true,
    strict: sb.allowUnsandboxedCommands === false,
    denyRead: mentions(sb.filesystem?.denyRead, CREDS_DIR),
    denyWrite: mentions(sb.filesystem?.denyWrite, CONFIG_DIR),
  };
  const projectOverrides = [".claude/settings.json", ".claude/settings.local.json"].map((f) => path.join(cwd, f)).filter((f) => readJson(f)?.sandbox !== undefined);
  const managed = MANAGED_SETTINGS.some((f) => fs.existsSync(f));

  if (hook === "missing") problems.push("the guard hook is not registered");
  else if (hook === "Bash only") problems.push("the guard hook only covers Bash, not the other tools");
  if (hookCurrent === null) problems.push(`the installed guard copy (${installed}) is missing`);
  else if (!hookCurrent) problems.push("the installed guard copy is older than scripts/guard-creds.mjs");
  if (!denyRules) problems.push("the deny rules for the key folder are missing");
  if (!sandbox.enabled) problems.push("the Claude Code sandbox is off, so shell commands can read any file");
  else {
    if (!sandbox.strict) problems.push("the sandbox allows unsandboxed retries (allowUnsandboxedCommands), which bypasses it");
    if (!sandbox.denyRead) problems.push("the sandbox does not deny reading the key folder");
    if (!sandbox.denyWrite) problems.push("the sandbox does not deny writing the key folder");
  }
  for (const f of projectOverrides) problems.push(`${f} sets sandbox options and can override the user settings`);

  return {
    ok: problems.length === 0,
    problems,
    ...(problems.length ? { fix: `the user runs "${CLI_PATH}" setup (Claude's shell may not write the protected folders), then restarts Claude Code` } : {}),
    hook,
    hookCurrent,
    denyRules,
    sandbox,
    projectOverrides,
    managed,
  };
}
