// Hosted connector: full OAuth flow with a fake Google, then MCP calls over HTTP.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.MCP_TRANSPORT = "http";
process.env.YT_HTTP_NO_LISTEN = "1";
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ytmcp-http-"));
process.env.YT_DATA_DIR = tmp;

const { buildApp, configFromEnv } = await import("../dist/http/main.js");
const { redirectAllowed } = await import("../dist/http/provider.js");
const { Store, deriveKey, encrypt, decrypt } = await import("../dist/http/store.js");

const CLAUDE_CB = "https://claude.ai/api/mcp/auth_callback";
const env = {
  PUBLIC_URL: "http://localhost:0",
  GOOGLE_CLIENT_ID: "x.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "s",
  CONNECTOR_SECRET: "a".repeat(40),
  ALLOWED_GOOGLE_EMAILS: "Owner@Example.com",
  YT_DATA_DIR: tmp,
};

function fakeGoogle(login) {
  const seen = {};
  return {
    seen,
    authUrl: ({ state, codeChallenge, redirectUri }) => {
      Object.assign(seen, { state, codeChallenge, redirectUri });
      return `https://accounts.google.com/o/oauth2/v2/auth?state=${state}`;
    },
    exchange: async ({ codeVerifier }) => {
      assert.equal(crypto.createHash("sha256").update(codeVerifier).digest("base64url"), seen.codeChallenge, "PKCE to Google");
      return login();
    },
  };
}

const goodLogin = () => ({
  sub: "g-123",
  email: "owner@example.com",
  emailVerified: true,
  refreshToken: "google-refresh",
  scopes: ["https://www.googleapis.com/auth/youtube.readonly"],
  channel: { id: "UC1", title: "Chan" },
});

async function start(login = goodLogin, googleClient) {
  const cfg = { ...configFromEnv(env), storeFile: path.join(tmp, `store-${crypto.randomUUID()}.enc`) };
  const google = fakeGoogle(login);
  const built = buildApp(cfg, google, { googleClient: googleClient ?? (() => ({ getAccessToken: async () => ({ token: "t" }) })) });
  const server = await new Promise((r) => {
    const s = built.app.listen(0, "127.0.0.1", () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { ...built, google, base, close: () => new Promise((r) => server.close(r)) };
}

async function signIn(h) {
  const reg = await (await fetch(`${h.base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [CLAUDE_CB], client_name: "Claude", token_endpoint_auth_method: "none" }) })).json();
  assert.ok(reg.client_id, JSON.stringify(reg));
  const verifier = crypto.randomBytes(32).toString("base64url");
  const challenge = crypto.createHash("sha256").update(verifier).digest("base64url");
  const authz = new URL(`${h.base}/authorize`);
  for (const [k, v] of Object.entries({ response_type: "code", client_id: reg.client_id, redirect_uri: CLAUDE_CB, code_challenge: challenge, code_challenge_method: "S256", state: "st8" })) authz.searchParams.set(k, v);
  const a = await fetch(authz, { redirect: "manual" });
  assert.equal(a.status, 302);
  assert.match(a.headers.get("location"), /^https:\/\/accounts\.google\.com\//);
  const cb = await fetch(`${h.base}/oauth/google/callback?state=${h.google.seen.state}&code=gcode`, { redirect: "manual" });
  assert.equal(cb.status, 302);
  const back = new URL(cb.headers.get("location"));
  return { reg, verifier, back };
}

async function token(h, body) {
  const r = await fetch(`${h.base}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body) });
  return { status: r.status, json: await r.json() };
}

const rpc = (h, tok, method, params = {}) =>
  fetch(`${h.base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(tok ? { authorization: `Bearer ${tok}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });

test("store encrypts at rest and round-trips", () => {
  const key = deriveKey("b".repeat(40));
  assert.equal(decrypt(key, encrypt(key, "hello")), "hello");
  assert.throws(() => decrypt(deriveKey("c".repeat(40)), encrypt(key, "hello")));
  const f = path.join(tmp, "s1.enc");
  const s = new Store(f, key);
  s.putUser({ userId: "u", email: "e", googleRefreshToken: "SECRET-REFRESH", scopes: [], channel: null, signedInAt: "now" });
  const tok = s.issue("access", { userId: "u", clientId: "c", scopes: [], expiresAt: Date.now() + 60_000 });
  const raw = fs.readFileSync(f, "utf8");
  assert.ok(!raw.includes("SECRET-REFRESH") && !raw.includes(tok), "no plaintext secrets on disk");
  assert.equal(new Store(f, key).find("access", tok)?.userId, "u");
});

test("redirect allowlist", () => {
  assert.ok(redirectAllowed(CLAUDE_CB));
  assert.ok(redirectAllowed("https://claude.com/api/mcp/auth_callback"));
  assert.ok(redirectAllowed("http://localhost:6274/oauth/callback"));
  assert.ok(!redirectAllowed("https://evil.example/cb"));
  assert.ok(!redirectAllowed("http://localhost.evil.example/cb"));
  assert.ok(redirectAllowed("https://evil.example/cb", ["https://evil.example/cb"]));
});

test("config refuses weak or missing settings", () => {
  assert.throws(() => configFromEnv({ ...env, CONNECTOR_SECRET: "short" }), /32/);
  assert.throws(() => configFromEnv({ ...env, PUBLIC_URL: "http://example.com" }), /https/);
  assert.throws(() => configFromEnv({ ...env, ALLOWED_GOOGLE_EMAILS: "" }), /ALLOWED_GOOGLE_EMAILS/);
});

test("discovery and 401 challenge", async () => {
  const h = await start();
  try {
    const r = await rpc(h, null, "tools/list");
    assert.equal(r.status, 401);
    assert.match(r.headers.get("www-authenticate"), /resource_metadata=".*\/\.well-known\/oauth-protected-resource\/mcp"/);
    const prm = await (await fetch(`${h.base}/.well-known/oauth-protected-resource/mcp`)).json();
    assert.match(prm.resource, /\/mcp$/);
    const as = await (await fetch(`${h.base}/.well-known/oauth-authorization-server`)).json();
    assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
    assert.ok(as.registration_endpoint);
    assert.equal((await fetch(`${h.base}/mcp`)).status, 405);
    assert.equal((await (await fetch(`${h.base}/healthz`)).json()).ok, true);
  } finally {
    await h.close();
  }
});

test("registration refuses unknown redirect URIs", async () => {
  const h = await start();
  try {
    const r = await fetch(`${h.base}/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }) });
    assert.equal(r.status, 400);
  } finally {
    await h.close();
  }
});

test("full sign-in, MCP call, refresh rotation, code replay", async () => {
  const h = await start();
  try {
    const { reg, verifier, back } = await signIn(h);
    assert.equal(back.origin + back.pathname, CLAUDE_CB);
    assert.equal(back.searchParams.get("state"), "st8");
    const code = back.searchParams.get("code");
    assert.ok(code);

    const bad = await token(h, { grant_type: "authorization_code", client_id: reg.client_id, code, code_verifier: "wrong-verifier-wrong-verifier-wrong-verifier-123", redirect_uri: CLAUDE_CB });
    assert.equal(bad.status, 400, "wrong PKCE verifier refused");

    const t = await token(h, { grant_type: "authorization_code", client_id: reg.client_id, code, code_verifier: verifier, redirect_uri: CLAUDE_CB });
    assert.equal(t.status, 200, JSON.stringify(t.json));
    assert.ok(t.json.access_token && t.json.refresh_token);
    assert.ok(!JSON.stringify(t.json).includes("google-refresh"), "Google token never handed out");

    const replay = await token(h, { grant_type: "authorization_code", client_id: reg.client_id, code, code_verifier: verifier, redirect_uri: CLAUDE_CB });
    assert.equal(replay.status, 400, "code is single-use");

    const r = await rpc(h, t.json.access_token, "tools/list");
    assert.equal(r.status, 200);
    const names = (await r.json()).result.tools.map((x) => x.name);
    assert.ok(names.includes("yt_channel_overview") && names.includes("yt_update_video"));
    for (const t of ["yt_post_comment", "yt_manage_sections", "yt_watermark", "yt_delete_video", "yt_update_caption", "yt_undo_last"]) assert.ok(names.includes(t), `${t} offered in hosted mode`);
    assert.equal(names.length, 44);
    for (const local of ["yt_set_thumbnail", "yt_upload_caption", "yt_upload_video", "yt_set_banner"]) assert.ok(!names.includes(local), `${local} hidden in hosted mode`);

    const st = await rpc(h, t.json.access_token, "tools/call", { name: "yt_auth_status", arguments: {} });
    const text = (await st.json()).result.content[0].text;
    assert.match(text, /hosted/);
    assert.match(text, /UC1/);

    const r1 = await token(h, { grant_type: "refresh_token", client_id: reg.client_id, refresh_token: t.json.refresh_token });
    assert.equal(r1.status, 200);
    const r2 = await token(h, { grant_type: "refresh_token", client_id: reg.client_id, refresh_token: t.json.refresh_token });
    assert.equal(r2.status, 400, "old refresh token stops working after rotation");
  } finally {
    await h.close();
  }
});

test("accounts outside the allowlist are refused", async () => {
  const h = await start(() => ({ ...goodLogin(), sub: "g-999", email: "someone@else.com" }));
  try {
    const { back } = await signIn(h);
    assert.equal(back.searchParams.get("error"), "access_denied");
    assert.equal(back.searchParams.get("code"), null);
  } finally {
    await h.close();
  }
});

test("expired Google sign-in makes Claude sign in again", async () => {
  const dead = () => ({ getAccessToken: async () => { const e = new Error("invalid_grant"); e.response = { data: { error: "invalid_grant" } }; throw e; } });
  const h = await start(goodLogin, dead);
  try {
    const { reg, verifier, back } = await signIn(h);
    const t = await token(h, { grant_type: "authorization_code", client_id: reg.client_id, code: back.searchParams.get("code"), code_verifier: verifier, redirect_uri: CLAUDE_CB });
    const r = await rpc(h, t.json.access_token, "tools/list");
    assert.equal(r.status, 401);
    assert.match(r.headers.get("www-authenticate"), /invalid_token/);
    assert.equal(h.store.getUser("g-123"), undefined, "user dropped");
    const again = await token(h, { grant_type: "refresh_token", client_id: reg.client_id, refresh_token: t.json.refresh_token });
    assert.equal(again.status, 400, "refresh refused once the Google sign-in is gone");
  } finally {
    await h.close();
  }
});
