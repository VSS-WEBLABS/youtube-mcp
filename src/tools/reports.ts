// YouTube Reporting API: daily bulk CSV reports. Google starts generating a report type only after a job exists for it,
// and the first files appear about 48 hours later. Uses its own quota, not the Data API's.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { getAuth } from "../auth.js";
import { reporting } from "../clients.js";
import { API_BASES } from "../config.js";
import { defineTool, parseCsv, READ_ONLY } from "../util.js";

/** Report files must come from the Reporting API host, so the token is never sent anywhere else. */
export function assertReportUrl(u: string): URL {
  const url = new URL(u);
  const base = new URL(API_BASES.youtubeReporting);
  if (url.protocol !== "https:" || url.hostname !== base.hostname) throw new Error("Report download URL is not on the YouTube Reporting API host; refusing.");
  return url;
}

/** Finds the scheduled job for a report type, if any. */
export async function findJob(reportTypeId: string) {
  const jobs = (await reporting().jobs.list({})).data.jobs ?? [];
  return jobs.find((j) => j.reportTypeId === reportTypeId) ?? null;
}

/** Downloads the newest `days` daily files of a job and returns their rows as objects. */
export async function fetchJobRows(jobId: string, days: number, keep: (row: Record<string, string>) => boolean = () => true) {
  const list = await reporting().jobs.reports.list({ jobId, pageSize: 100 });
  const reports = (list.data.reports ?? []).sort((x, y) => String(y.startTime).localeCompare(String(x.startTime))).slice(0, days);
  let columns: string[] = [];
  const rows: Record<string, string>[] = [];
  for (const rep of reports) {
    const url = assertReportUrl(String(rep.downloadUrl));
    const res = await getAuth().request<string>({ url: url.toString(), responseType: "text" });
    const [h, ...body] = parseCsv(String(res.data)).filter((r) => r.length > 1 || r[0] !== "");
    if (!h) continue;
    columns = h;
    for (const r of body) {
      const o = Object.fromEntries(h.map((k, i) => [k, r[i]]));
      if (keep(o)) rows.push(o);
    }
  }
  return { files: reports.map((r) => ({ id: r.id, start: r.startTime, end: r.endTime })), columns, rows };
}

export function registerReportTools(server: McpServer) {
  defineTool(
    server,
    "yt_reports_setup",
    {
      title: "Bulk report jobs",
      description:
        "Lists the channel report types YouTube can generate and the jobs already scheduled. With createFor, schedules a daily job for one report type " +
        "(for example channel_basic_a3, channel_reach_basic_a1, channel_traffic_source_a3). Creating a job changes nothing on the channel; the first " +
        "file arrives about two days later. Ask the user before creating jobs.",
      inputSchema: { createFor: z.string().regex(/^[a-z0-9_]+$/).optional().describe("Report type ID to schedule") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (a) => {
      const r = reporting();
      if (a.createFor) {
        const existing = (await r.jobs.list({})).data.jobs ?? [];
        const already = existing.find((j) => j.reportTypeId === a.createFor);
        if (already) return { created: false, reason: "A job for this report type already exists", job: already };
        const created = await r.jobs.create({ requestBody: { reportTypeId: a.createFor, name: `youtube-studio-mcp ${a.createFor}` } });
        return { created: true, job: created.data, note: "Google generates the first report in about 48 hours, then one per day, kept for 60 days (backfills up to 30 days for new jobs)." };
      }
      const [types, jobs] = await Promise.all([r.reportTypes.list({}), r.jobs.list({})]);
      return {
        jobs: (jobs.data.jobs ?? []).map((j) => ({ id: j.id, reportTypeId: j.reportTypeId, created: j.createTime })),
        reportTypes: (types.data.reportTypes ?? []).filter((t) => !t.deprecateTime).map((t) => ({ id: t.id, name: t.name })),
      };
    },
  );

  defineTool(
    server,
    "yt_reports_fetch",
    {
      title: "Fetch bulk report",
      description:
        "Downloads the newest report file (or the one for a given date) for a scheduled job and returns its columns and rows as objects, " +
        "optionally filtered to one video. Files are per day; pass several days with days to combine them.",
      inputSchema: {
        jobId: z.string().min(3).describe("From yt_reports_setup"),
        days: z.number().int().min(1).max(30).default(1).describe("How many of the newest daily files to combine"),
        videoId: z.string().optional().describe("Keep only rows whose video_id matches"),
        maxRows: z.number().int().min(1).max(5000).default(500),
      },
      annotations: READ_ONLY,
    },
    async (a) => {
      const r = await fetchJobRows(a.jobId, a.days, (o) => !a.videoId || o.video_id === a.videoId);
      if (!r.files.length) return { rows: [], note: "No files yet. Google produces the first one about 48 hours after the job is created." };
      return { files: r.files, columns: r.columns, totalRows: r.rows.length, truncated: r.rows.length > a.maxRows, rows: r.rows.slice(0, a.maxRows) };
    },
  );
}
