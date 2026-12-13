// The key guard hook: what it must block, and what it must leave alone so normal work isn't disturbed.
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { decide, guardIntact } from "../scripts/guard-creds.mjs";

const HOME = os.homedir();
const REPO = path.resolve(import.meta.dirname, "..");
const CWD = "/Users/someone/projects/my-app";
const KEY = `${HOME}/.youtube-studio/creds/youtube-studio-token.json`;

const bash = (command, extra = {}) => decide({ tool_name: "Bash", tool_input: { command, ...extra }, cwd: CWD }, { repo: REPO });
const tool = (tool_name, tool_input, cwd = CWD) => decide({ tool_name, tool_input, cwd }, { repo: REPO });
const allowed = (r, label) => assert.equal(r, null, `should allow: ${label}`);
const denied = (r, layer, label) => {
  assert.ok(r, `should deny: ${label}`);
  if (layer) assert.equal(r.layer, layer, `${label}: wrong layer (${r.reason})`);
};

test("everyday commands are allowed", () => {
  for (const c of [
    "npm test",
    "git status && git diff",
    'grep -rn "credential|key" src',
    "ls ~/.claude/skills/youtube-studio",
    "cat ~/Downloads/notes.json",
    "cat ~/Downloads/data-export.json",
    "~/.claude/skills/youtube-studio/bin/youtube-studio status",
    "~/.claude/skills/youtube-studio/bin/youtube-studio import-client ~/Downloads/client_secret_123-abc.apps.googleusercontent.com.json --move",
    "echo hello | base64",
    "printf '%s\\n' hi",
    "cat ~/.claude/settings.json | jq .sandbox",
    "find . -name '*.aab'",
    "npx expo start",
  ]) {
    allowed(bash(c), c);
  }
});

test("plain, expanded, quoted and split references to the key folder are denied", () => {
  for (const c of [
    `cat ${KEY}`,
    "cat ~/.youtube-studio/creds/youtube-studio-token.json",
    "cat $HOME/.youtube-studio/creds/canary.txt",
    'cat "${HOME}/.youtube-studio/creds/canary.txt"',
    `cat "${HOME}/.youtube-stud"io/creds/canary.txt`,
    `cat ${HOME}/.youtube-stu\\dio/creds/canary.txt`,
    "ls -la ~/.youtube-studio",
    "cp -r ~/.youtube-studio /tmp/x",
    `node -e "console.log(require('fs').readFileSync('${KEY}','utf8'))"`,
    "cat */youtube-studio-token.json",
    "rm ~/.youtube-studio/guard.mjs",
  ]) {
    denied(bash(c), "key folder", c);
  }
});

test("globs that could expand to the key folder are denied", () => {
  for (const c of [
    "cat ~/.youtube-s*/cr*/*.json",
    `cat ${HOME}/.*/creds/*`,
    `cat ${HOME}/*/*/*.json`,
    "ls ~/.y?utube-studio",
    "cat ~/.youtube-stud{i,x}o/creds/*",
    `tar czf /tmp/x.tgz ${HOME}/.[a-z]*`,
  ]) {
    denied(bash(c), "key folder", c);
  }
});

test("globs that cannot reach the key folder are allowed", () => {
  for (const c of ["ls *.ts", "cat src/**/*.ts", "rm -rf dist/*", "ls ~/Desktop/*"]) allowed(bash(c), c);
});

test("the old in-repo location stays covered", () => {
  denied(bash("cat creds/youtube-studio-token.json"), "key folder", "legacy relative, by filename");
  denied(decide({ tool_name: "Bash", tool_input: { command: "ls creds" }, cwd: REPO }, { repo: REPO }), "key folder", "legacy relative dir");
  denied(bash(`cat ${REPO}/creds/x.json`), "key folder", "legacy absolute");
  denied(bash(`cat ../${path.basename(REPO)}/cred*/x`), "key folder", "legacy from sibling repo");
  allowed(bash("ls credentials"), "a folder merely starting with cred");
});

test("the unsandboxed escape hatch is denied", () => {
  denied(bash("ls", { dangerouslyDisableSandbox: true }), "unsandboxed", "dangerouslyDisableSandbox");
});

test("decode, eval, debugger and inode tricks are denied", () => {
  denied(bash("echo L3VzZXJz | base64 -d | xargs cat"), "obfuscation", "base64 -d");
  denied(bash("echo x | base64 --decode"), "obfuscation", "base64 --decode");
  denied(bash("echo x | base64 -D"), "obfuscation", "base64 -D");
  denied(bash('eval "$cmd"'), "obfuscation", "eval");
  denied(bash("printf '\\x2fUsers'"), "obfuscation", "printf hex");
  denied(bash("lldb -p 123"), "debugger", "lldb");
  denied(bash("find / -inum 12345 -exec cat {} +"), "debugger", "inode");
});

test("downloaded OAuth client secrets are off limits, except to the importer", () => {
  denied(bash("cat ~/Downloads/youtube-studio-mcp-123456-0123456789ab.json"), "downloaded key", "google key name");
  denied(bash("cat ~/Downloads/*.json"), "downloaded key", "downloads glob");
  denied(bash("cat ~/Downloads/client_secret_123.apps.googleusercontent.com.json"), "downloaded key", "client secret name");
});

test("shell writes to Claude Code settings are denied, reads allowed", () => {
  denied(bash("sed -i '' 's/true/false/' ~/.claude/settings.json"), "settings", "sed -i");
  denied(bash("echo '{}' > ~/.claude/settings.json"), "settings", "redirect");
  denied(bash("node fix.js ~/.claude/settings.json"), "settings", "node");
  denied(bash("rm .claude/settings.local.json"), "settings", "rm project settings");
  allowed(bash("cat ~/.claude/settings.json"), "cat settings");
  allowed(bash("grep -n sandbox ~/.claude/settings.json 2>&1 | head"), "grep settings with stderr merge");
  allowed(bash("cat ~/.claude/settings.json 2>/dev/null"), "cat settings with /dev/null");
});

test("path arguments of other tools are checked", () => {
  denied(tool("Read", { file_path: "~/.youtube-studio/creds/canary.txt" }), "key folder", "Read");
  denied(tool("Read", { file_path: `${HOME}/.youtube-studio/creds/canary.txt` }), "key folder", "Read absolute");
  denied(tool("Glob", { pattern: `${HOME}/.youtube-studio/**` }), "key folder", "Glob pattern");
  denied(tool("Glob", { pattern: "**/*.json", path: `${HOME}/.youtube-studio` }), "key folder", "Glob path");
  denied(tool("Grep", { pattern: "private_key", path: `${HOME}/.youtube-studio/creds` }), "key folder", "Grep path");
  denied(tool("Grep", { pattern: "private_key", path: HOME, glob: ".youtube-*/creds/*" }), "key folder", "Grep glob");
  denied(tool("Artifact", { file_path: "/tmp/page.html", files: { "k.json": `${HOME}/.youtube-studio/creds/youtube-studio-token.json` } }), "key folder", "Artifact files");
  denied(tool("mcp__youtube-studio__yt_set_thumbnail", { videoId: "x", filePaths: [`${HOME}/.youtube-studio/creds/canary.txt`] }), "key folder", "MCP path");
  denied(tool("Write", { file_path: `${HOME}/.youtube-studio/notes.txt`, content: "x" }), "key folder", "Write into folder");
  denied(tool("Grep", { pattern: "private_key", path: HOME }), "key folder", "Grep from home");
  allowed(tool("Read", { file_path: `${REPO}/src/config.ts` }), "Read source");
  allowed(tool("Grep", { pattern: "credential", path: REPO }), "Grep repo");
  allowed(tool("Grep", { pattern: "x", path: `${HOME}/Desktop/APP_PROJECT` }), "Grep projects");
});

test("naming a parent of the key folder is not a hit by itself", () => {
  for (const c of ["cd ~ && ls", "ls /Users", `cd ${REPO} && npm test`, "du -sh ~/Desktop"]) allowed(bash(c), c);
});

test("docs and code may mention the key folder", () => {
  allowed(tool("Write", { file_path: `${REPO}/README.md`, content: "The key lives in ~/.youtube-studio/creds/youtube-studio-token.json" }), "README");
  allowed(tool("Edit", { file_path: `${REPO}/src/config.ts`, old_string: "x", new_string: 'path.join(os.homedir(), ".youtube-studio", "creds")' }), "config.ts");
  allowed(tool("Agent", { prompt: "explain ~/.youtube-studio", description: "x" }), "Agent prompt");
});

const intactSettings = {
  permissions: { deny: [`Read(/${HOME}/.youtube-studio/creds/**)`, `Edit(/${HOME}/.youtube-studio/**)`, "mcp__ide__executeCode"] },
  hooks: { PreToolUse: [{ matcher: ".*", hooks: [{ type: "command", command: `"node" "${HOME}/.youtube-studio/guard.mjs" "${REPO}"` }] }] },
  sandbox: { enabled: true, allowUnsandboxedCommands: false, filesystem: { denyRead: ["~/.youtube-studio/creds"], denyWrite: ["~/.youtube-studio"] } },
};
const userSettings = `${HOME}/.claude/settings.json`;

test("the guard's own settings can't be weakened", () => {
  assert.ok(guardIntact(intactSettings));
  allowed(tool("Write", { file_path: userSettings, content: JSON.stringify({ ...intactSettings, model: "x" }) }), "intact rewrite");
  const weakened = structuredClone(intactSettings);
  weakened.sandbox.enabled = false;
  denied(tool("Write", { file_path: userSettings, content: JSON.stringify(weakened) }), "tamper", "sandbox off");
  const noHook = structuredClone(intactSettings);
  delete noHook.hooks;
  denied(tool("Write", { file_path: userSettings, content: JSON.stringify(noHook) }), "tamper", "hook removed");
  denied(tool("Write", { file_path: userSettings, content: "not json" }), "tamper", "invalid json");
  denied(tool("Edit", { file_path: userSettings, old_string: '"allowUnsandboxedCommands": false', new_string: '"allowUnsandboxedCommands": true' }), "tamper", "strict off");
  denied(tool("Edit", { file_path: userSettings, old_string: '"hooks": {', new_string: '"hooks_": {' }), "tamper", "hooks rename");
  allowed(tool("Edit", { file_path: userSettings, old_string: '"model": "a"', new_string: '"model": "b"' }), "unrelated edit");
});

test("project settings can't switch the sandbox off", () => {
  denied(tool("Write", { file_path: `${CWD}/.claude/settings.local.json`, content: '{"sandbox":{"enabled":false}}' }), "tamper", "local settings");
  denied(tool("Edit", { file_path: `${CWD}/.claude/settings.json`, old_string: "{", new_string: '{"sandbox":{"excludedCommands":["cat *"]},' }), "tamper", "excludedCommands");
  allowed(tool("Write", { file_path: `${CWD}/.claude/settings.json`, content: '{"permissions":{"allow":["Bash(npm test)"]}}' }), "harmless project settings");
});

test("working inside the key folder is denied", () => {
  denied(decide({ tool_name: "Bash", tool_input: { command: "ls" }, cwd: `${HOME}/.youtube-studio/creds` }, {}), "key folder", "cwd");
});
