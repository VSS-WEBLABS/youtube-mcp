// The hosted connector's state: registered Claude clients, signed-in users (with their Google refresh token), and the
// connector's own access and refresh tokens (stored only as SHA-256 hashes). The file is encrypted with AES-256-GCM
// using a key derived from CONNECTOR_SECRET, so a copied data volume alone gives nothing away.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";

export interface StoredUser {
  userId: string;
  email: string;
  googleRefreshToken: string;
  scopes: string[];
  channel: { id: string; title: string } | null;
  signedInAt: string;
}

export interface StoredToken {
  userId: string;
  clientId: string;
  scopes: string[];
  expiresAt: number;
}

interface State {
  v: 1;
  clients: Record<string, OAuthClientInformationFull>;
  users: Record<string, StoredUser>;
  access: Record<string, StoredToken>;
  refresh: Record<string, StoredToken>;
}

export const tokenHash = (t: string) => crypto.createHash("sha256").update(t).digest("base64url");

export function deriveKey(secret: string): Buffer {
  if (!secret || secret.length < 32) throw new Error("CONNECTOR_SECRET must be at least 32 characters (for example: openssl rand -base64 48).");
  return crypto.createHash("sha256").update(`youtube-studio-mcp:${secret}`).digest();
}

export function encrypt(key: Buffer, plain: string): string {
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}

export function decrypt(key: Buffer, blob: string): string {
  const raw = Buffer.from(blob, "base64");
  const d = crypto.createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  d.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8");
}

export class Store {
  private state: State;
  constructor(
    private file: string,
    private key: Buffer,
  ) {
    this.state = { v: 1, clients: {}, users: {}, access: {}, refresh: {} };
    if (fs.existsSync(file)) {
      try {
        this.state = JSON.parse(decrypt(key, fs.readFileSync(file, "utf8")));
      } catch {
        throw new Error(`Can't decrypt ${file}. CONNECTOR_SECRET changed? Restore it, or delete the file to make every user sign in again.`);
      }
    }
    this.prune();
  }

  private save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, encrypt(this.key, JSON.stringify(this.state)), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  prune(now = Date.now()) {
    for (const bag of [this.state.access, this.state.refresh]) for (const [k, t] of Object.entries(bag)) if (t.expiresAt < now) delete bag[k];
  }

  getClient(id: string) {
    return this.state.clients[id];
  }
  putClient(c: OAuthClientInformationFull) {
    this.state.clients[c.client_id] = c;
    this.save();
  }

  getUser(id: string) {
    return this.state.users[id];
  }
  putUser(u: StoredUser) {
    this.state.users[u.userId] = u;
    this.save();
  }
  /** Removes the user and every token issued for them (used when Google says their refresh token is dead). */
  dropUser(id: string) {
    delete this.state.users[id];
    for (const bag of [this.state.access, this.state.refresh]) for (const [k, t] of Object.entries(bag)) if (t.userId === id) delete bag[k];
    this.save();
  }

  issue(kind: "access" | "refresh", t: StoredToken): string {
    const token = crypto.randomBytes(32).toString("base64url");
    this.state[kind][tokenHash(token)] = t;
    this.prune();
    this.save();
    return token;
  }
  find(kind: "access" | "refresh", token: string, now = Date.now()): StoredToken | undefined {
    const t = this.state[kind][tokenHash(token)];
    return t && t.expiresAt >= now ? t : undefined;
  }
  revoke(kind: "access" | "refresh", token: string) {
    if (delete this.state[kind][tokenHash(token)]) this.save();
  }
}
