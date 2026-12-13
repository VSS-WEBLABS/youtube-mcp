// A local ledger of YouTube Data API v3 spend, so Claude can see what a call will cost before making it.
// Google resets the quota at midnight Pacific time, so the ledger is keyed by the Pacific date.
// It is an estimate: other apps on the same Google Cloud project spend from the same pool.
import fs from "node:fs";
import path from "node:path";
import { DAILY_BUDGET, QUOTA_FILE } from "./config.js";

/** Unit costs from Google's quota calculator. search.list and videos.insert also count against their own daily call caps. */
export const COST = {
  list: 1,
  write: 50,
  searchList: 100,
  captionsList: 50,
  captionsDownload: 200,
  captionsInsert: 400,
  captionsUpdate: 450,
  videosInsert: 1600,
  thumbnailsSet: 50,
} as const;

export const BUCKET_CAPS = { search: 100, upload: 100 } as const;
/** Writes are refused past this many units, so a busy day of reading can't strand a pending write. */
export const WRITE_RESERVE = 1_000;

export interface Ledger {
  date: string;
  units: number;
  search: number;
  upload: number;
  calls: Record<string, number>;
}

export function pacificDate(now = new Date()): string {
  // en-CA formats as YYYY-MM-DD.
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

const empty = (date: string): Ledger => ({ date, units: 0, search: 0, upload: 0, calls: {} });

export function readLedger(file = QUOTA_FILE, now = new Date()): Ledger {
  const today = pacificDate(now);
  try {
    const l = JSON.parse(fs.readFileSync(file, "utf8")) as Ledger;
    return l?.date === today && typeof l.units === "number" ? { ...empty(today), ...l } : empty(today);
  } catch {
    return empty(today);
  }
}

export interface Charge {
  method: string;
  units: number;
  bucket?: "search" | "upload";
  write?: boolean;
}

/** Throws before the call when it would overspend; otherwise records it. */
export function charge(c: Charge, opts: { file?: string; now?: Date; budget?: number } = {}): Ledger {
  const file = opts.file ?? QUOTA_FILE;
  const budget = opts.budget ?? DAILY_BUDGET;
  const l = readLedger(file, opts.now);
  if (c.bucket && l[c.bucket] >= BUCKET_CAPS[c.bucket]) {
    throw new QuotaError(`Today's ${c.bucket} cap (${BUCKET_CAPS[c.bucket]} calls, resets at midnight Pacific) is used up.`);
  }
  if (c.write && l.units + c.units > budget - WRITE_RESERVE) {
    throw new QuotaError(`This write costs ${c.units} units and only ${Math.max(0, budget - l.units)} of ${budget} are left today; writes stop ${WRITE_RESERVE} units early.`);
  }
  if (l.units + c.units > budget) {
    throw new QuotaError(`This call costs ${c.units} units and only ${Math.max(0, budget - l.units)} of ${budget} are left today (resets at midnight Pacific).`);
  }
  l.units += c.units;
  if (c.bucket) l[c.bucket] += 1;
  l.calls[c.method] = (l.calls[c.method] ?? 0) + 1;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(l, null, 2));
    fs.renameSync(tmp, file);
  } catch {
    // A read-only checkout still works; the ledger is advisory.
  }
  return l;
}

export function usage(file = QUOTA_FILE, now = new Date(), budget = DAILY_BUDGET) {
  const l = readLedger(file, now);
  return {
    pacificDate: l.date,
    unitsUsed: l.units,
    unitsLeft: Math.max(0, budget - l.units),
    dailyBudget: budget,
    searchCalls: `${l.search}/${BUCKET_CAPS.search}`,
    uploadCalls: `${l.upload}/${BUCKET_CAPS.upload}`,
    byMethod: l.calls,
    note: "Local estimate of YouTube Data API v3 spend by this server. Analytics and Reporting API calls use separate quotas and are not counted. Google Cloud Console > APIs & Services > Quotas has the exact figure.",
  };
}

export class QuotaError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "QuotaError";
  }
}
