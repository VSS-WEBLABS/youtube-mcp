// Phase 2: impressions and click-through rate from the Reporting API's reach report, and a one-call weekly report.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { defineTool, READ_ONLY } from "../util.js";
import { defaultRange, runReport, withTitles } from "./analytics.js";
import { fetchJobRows, findJob } from "./reports.js";

export const REACH_REPORT = "channel_reach_basic_a1";

export interface ReachTotals {
  impressions: number;
  /** Impression-weighted click-through rate, in the unit Google's file uses. */
  ctr: number | null;
  estimatedClicks: number;
}

const toNum = (s: unknown) => {
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
};

function totals(rows: Record<string, string>[]): ReachTotals {
  let imp = 0;
  let clicks = 0;
  for (const r of rows) {
    const i = toNum(r.video_thumbnail_impressions);
    imp += i;
    clicks += i * toNum(r.video_thumbnail_impressions_ctr);
  }
  return { impressions: imp, ctr: imp ? clicks / imp : null, estimatedClicks: Math.round(clicks) };
}

/** Sums the daily per-video reach rows into channel totals, a per-day series and per-video totals. CTR is impression-weighted. */
export function aggregateReach(rows: Record<string, string>[]) {
  const byDay = new Map<string, Record<string, string>[]>();
  const byVideo = new Map<string, Record<string, string>[]>();
  for (const r of rows) {
    (byDay.get(r.date) ?? byDay.set(r.date, []).get(r.date)!).push(r);
    if (r.video_id) (byVideo.get(r.video_id) ?? byVideo.set(r.video_id, []).get(r.video_id)!).push(r);
  }
  return {
    total: totals(rows),
    daily: [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([date, rs]) => ({ date, ...totals(rs) })),
    videos: [...byVideo.entries()].map(([video, rs]) => ({ video, ...totals(rs) })).sort((a, b) => b.impressions - a.impressions),
  };
}

const NO_JOB = {
  available: false,
  why: `Impressions and CTR come only from the Reporting API's ${REACH_REPORT} report, and no job is scheduled for it yet.`,
  next: `Ask the user, then call yt_reports_setup with createFor "${REACH_REPORT}". Google delivers the first daily file about 48 hours later.`,
};

async function reach(days: number, videoId?: string) {
  const job = await findJob(REACH_REPORT);
  if (!job?.id) return null;
  const r = await fetchJobRows(job.id, days, (o) => !videoId || o.video_id === videoId);
  return { jobId: job.id, files: r.files, ...aggregateReach(r.rows) };
}

export function registerInsightTools(server: McpServer) {
  defineTool(
    server,
    "yt_reach",
    {
      title: "Impressions and click-through rate",
      description:
        "Thumbnail impressions and impressions click-through rate (Studio's Reach tab), from the Reporting API's daily reach report: channel totals, " +
        "a per-day series and the top videos by impressions, or one video. Needs a reporting job for channel_reach_basic_a1 (see yt_reports_setup); " +
        "data lags about two days. CTR is impression-weighted and in the unit Google's file uses (check whether it reads as a fraction or a percent).",
      inputSchema: {
        days: z.number().int().min(1).max(60).default(28).describe("How many of the newest daily files to combine"),
        videoId: z.string().optional(),
        topVideos: z.number().int().min(0).max(50).default(10),
      },
      annotations: READ_ONLY,
    },
    async (a) => {
      const r = await reach(a.days, a.videoId);
      if (!r) return NO_JOB;
      if (!r.files.length) return { available: false, why: "The reach job exists but Google has not delivered a file yet (about 48 hours after scheduling)." };
      const top = await withTitles(r.videos.slice(0, a.topVideos));
      return { available: true, days: r.files.length, from: r.files.at(-1)?.start, to: r.files[0]?.end, total: r.total, daily: r.daily, topVideos: top };
    },
  );

  defineTool(
    server,
    "yt_weekly_report",
    {
      title: "Weekly channel report",
      description:
        "Everything for a weekly review in one call: the last 7 days (ending yesterday) against the 7 before, the top videos, traffic sources for both weeks, " +
        "Shorts vs long-form vs live, and impressions/CTR when a reach job exists. Set days to 28 for a monthly version.",
      inputSchema: { days: z.number().int().min(7).max(90).default(7), topVideos: z.number().int().min(1).max(20).default(5) },
      annotations: READ_ONLY,
    },
    async (a) => {
      const cur = defaultRange(new Date(), a.days);
      const DAY = 86_400_000;
      const prevEnd = new Date(Date.parse(cur.startDate) - DAY).toISOString().slice(0, 10);
      const prev = { startDate: new Date(Date.parse(prevEnd) - (a.days - 1) * DAY).toISOString().slice(0, 10), endDate: prevEnd };
      const core = "views,estimatedMinutesWatched,averageViewDuration,subscribersGained,subscribersLost,likes,comments,shares";
      const [nowT, prevT, top, srcNow, srcPrev, types] = await Promise.all([
        runReport({ ...cur, metrics: core }),
        runReport({ ...prev, metrics: core }),
        runReport({ ...cur, dimensions: "video", metrics: "views,estimatedMinutesWatched,subscribersGained,averageViewPercentage", sort: "-views", maxResults: a.topVideos }),
        runReport({ ...cur, dimensions: "insightTrafficSourceType", metrics: "views", sort: "-views" }),
        runReport({ ...prev, dimensions: "insightTrafficSourceType", metrics: "views", sort: "-views" }),
        runReport({ ...cur, dimensions: "creatorContentType", metrics: "views,estimatedMinutesWatched,subscribersGained", sort: "-views" }),
      ]);
      const t = nowT.rows[0] ?? {};
      const p = prevT.rows[0] ?? {};
      const change = Object.fromEntries(
        Object.keys(t).map((k) => {
          const v = t[k];
          const q = p[k];
          return [k, typeof v === "number" && typeof q === "number" && q ? `${(((v - q) / q) * 100).toFixed(1)}%` : null];
        }),
      );
      const prevBySource = new Map(srcPrev.rows.map((r) => [r.insightTrafficSourceType, r.views as number]));
      const traffic = srcNow.rows.map((r) => ({ source: r.insightTrafficSourceType, views: r.views, previous: prevBySource.get(r.insightTrafficSourceType) ?? 0 }));
      let reachSummary: unknown = NO_JOB;
      try {
        const r = await reach(a.days);
        const rp = await (async () => {
          if (!r) return null;
          const both = await reach(a.days * 2);
          if (!both || both.daily.length <= r.daily.length) return null;
          const older = both.daily.slice(0, both.daily.length - r.daily.length);
          const imp = older.reduce((s, d) => s + d.impressions, 0);
          const clicks = older.reduce((s, d) => s + d.estimatedClicks, 0);
          return { impressions: imp, ctr: imp ? clicks / imp : null };
        })();
        if (r) reachSummary = { total: r.total, previous: rp, note: "Reach data lags about two days, so its window ends earlier than the rest." };
      } catch (e) {
        reachSummary = { available: false, error: e instanceof Error ? e.message : String(e) };
      }
      return {
        period: cur,
        previousPeriod: prev,
        totals: t,
        previous: p,
        change,
        watchHours: typeof t.estimatedMinutesWatched === "number" ? Math.round(t.estimatedMinutesWatched / 60) : null,
        netSubscribers: typeof t.subscribersGained === "number" && typeof t.subscribersLost === "number" ? t.subscribersGained - t.subscribersLost : null,
        topVideos: await withTitles(top.rows),
        trafficSources: traffic,
        contentTypes: types.rows,
        reach: reachSummary,
      };
    },
  );
}
