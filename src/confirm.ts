// Two-step writes: the first call returns a preview and a one-time token; only a second call with that token and the
// same arguments changes the channel. Claude shows the preview to the user and calls again only after their yes.
import crypto from "node:crypto";
import { currentUser } from "./context.js";

const TTL_MS = 10 * 60_000;

interface Pending {
  key: string;
  before: string;
  expires: number;
}

const pending = new Map<string, Pending>();

/** JSON with sorted keys, so the same arguments always hash the same. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableStringify).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object)
      .filter((k) => (v as any)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify((v as any)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

const hash = (s: string) => crypto.createHash("sha256").update(s).digest("hex");

export interface Preview {
  /** What the change does, in one line. */
  action: string;
  /** Current state of the thing being changed (compared again before applying). */
  before: unknown;
  /** What it will look like after. */
  after: unknown;
  quotaUnits: number;
  warnings?: string[];
}

export class ConfirmError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "ConfirmError";
  }
}

/**
 * Without confirmToken: builds the preview, stores a token, returns both.
 * With confirmToken: checks the token belongs to these exact arguments, is unused and fresh, and that the current state
 * still matches the preview's "before"; then applies.
 */
export async function confirmed<A extends { confirmToken?: string }>(
  tool: string,
  args: A,
  preview: () => Promise<Preview>,
  apply: () => Promise<unknown>,
  now = () => Date.now(),
): Promise<unknown> {
  const { confirmToken, ...rest } = args;
  // Bound to the user too, so in hosted mode one user's token can never apply another user's change.
  const key = hash(`${currentUser()?.userId ?? "local"}\n${tool}\n${stableStringify(rest)}`);
  for (const [t, p] of pending) if (p.expires < now()) pending.delete(t);

  if (!confirmToken) {
    const p = await preview();
    const token = crypto.randomBytes(12).toString("base64url");
    pending.set(token, { key, before: hash(stableStringify(p.before)), expires: now() + TTL_MS });
    return {
      status: "preview_only",
      nothingChanged: true,
      ...p,
      confirmToken: token,
      next:
        "Show the user the action, before and after (and any warnings). Only after they say yes to this exact change, call this tool again with the same arguments plus confirmToken. The token expires in 10 minutes and works once.",
    };
  }

  const p = pending.get(confirmToken);
  if (!p || p.expires < now()) throw new ConfirmError("This confirmToken is unknown, used or expired. Call the tool without it to get a fresh preview, and ask the user again.");
  if (p.key !== key) throw new ConfirmError("The arguments differ from the previewed ones. Call without confirmToken for a new preview, and ask the user again.");
  pending.delete(confirmToken);
  const current = await preview();
  if (hash(stableStringify(current.before)) !== p.before) {
    throw new ConfirmError("The item changed since the preview (someone edited it in Studio?). Nothing was applied. Get a new preview and ask the user again.");
  }
  const result = await apply();
  return { status: "applied", action: current.action, result };
}

/** For tests. */
export function _pendingCount() {
  return pending.size;
}
