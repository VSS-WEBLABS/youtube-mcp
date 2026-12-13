// A short journal of metadata edits, so the last one can be put back with yt_undo_last.
// Holds only the edited fields' old and new values (titles, descriptions, tags and the like), never credentials.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { RUNTIME_DIR } from "./config.js";
import { currentUser } from "./context.js";

export const UNDOABLE = ["yt_update_video", "yt_update_localizations", "yt_update_channel"] as const;
export type UndoableTool = (typeof UNDOABLE)[number];

export interface UndoEntry {
  id: string;
  at: string;
  user: string;
  tool: UndoableTool;
  /** Video ID, or the channel ID for channel edits. */
  target: string;
  label: string;
  before: Record<string, unknown>;
  after: Record<string, unknown>;
}

/** Entries kept per user. */
export const UNDO_KEEP = 50;
export const undoFile = () => path.join(RUNTIME_DIR, "undo-journal.json");
const me = () => currentUser()?.userId ?? "local";

function readAll(file: string): UndoEntry[] {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8"));
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}

function writeAll(file: string, entries: UndoEntry[]) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 1), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

export function recordUndo(e: Omit<UndoEntry, "id" | "at" | "user">, file = undoFile(), now = new Date()): UndoEntry {
  const user = me();
  const entry: UndoEntry = { id: crypto.randomBytes(6).toString("base64url"), at: now.toISOString(), user, ...e };
  const all = [...readAll(file), entry];
  const mine = all.filter((x) => x.user === user);
  const drop = new Set(mine.slice(0, Math.max(0, mine.length - UNDO_KEEP)).map((x) => x.id));
  writeAll(file, all.filter((x) => !drop.has(x.id)));
  return entry;
}

/** The newest edit by the current user, optionally on one video or channel. */
export function latestUndo(target?: string, file = undoFile()): UndoEntry | undefined {
  const user = me();
  return readAll(file)
    .filter((x) => x.user === user && (!target || x.target === target))
    .at(-1);
}

export function listUndo(limit = 10, file = undoFile()): UndoEntry[] {
  const user = me();
  return readAll(file).filter((x) => x.user === user).slice(-limit).reverse();
}

export function removeUndo(id: string, file = undoFile()) {
  writeAll(file, readAll(file).filter((x) => x.id !== id));
}
