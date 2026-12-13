import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { hasScope } from "../auth.js";
import { analytics, data } from "../clients.js";
import { CLI_PATH, DEFAULT_CURRENCY, SCOPE } from "../config.js";
import { charge, COST, pacificDate } from "../quota.js";
import { chunk, defineTool, isoDate, READ_ONLY, shapeRows, videoId } from "../util.js";

const DAY = 86_400_000;

/** Default window: the 28 days ending yesterday (Pacific), like Studio's default. Today's data is never complete. */
export function defaultRange(now = new Date(), days = 28): { startDate: string; endDate: string } {
  const end = new Date(`${pacificDate(new Date(now.getTime() - DAY))}T00:00:00Z`);
  const start = new Date(end.getTime() - (days - 1) * DAY);
  return { startDate: start.toISOString().slice(0, 10), endDate: end.toISOString().slice(0, 10) };
}

const range = {
  startDate: isoDate.optional().describe("YYYY-MM-DD. Default: 28 days before endDate"),
  endDate: isoDate.optional().describe("YYYY-MM-DD. Default: yesterday (Pacific); analytics for today are incomplete"),
};

function resolveRange(a: { startDate?: string; endDate?: string }) {
  const d = defaultRange();
  const endDate = a.endDate ?? d.endDate;
  const startDate = a.startDate ?? (a.endDate ? new Date(new Date(`${endDate}T00:00:00Z`).getTime() - 27 * DAY).toISOString().slice(0, 10) : d.startDate);
  if (startDate > endDate) throw new Error(`startDate ${startDate} is after endDate ${endDate}.`);
  return { startDate, endDate };
}

export interface QueryArgs {
  startDate?: string;
  endDate?: string;
  metrics: string;
  dimensions?: string;
  filters?: string;
  sort?: string;
  maxResults?: number;
  currency?: string;
}

export async function runReport(a: QueryArgs) {
  const { startDate, endDate } = resolveRange(a);
  const res = await analytics().reports.query({
    ids: "channel==MINE",
    startDate,
    endDate,
    metrics: a.metrics,
    dimensions: a.dimensions,
    filters: a.filters,
    sort: a.sort,
    maxResults: a.maxResults,
    currency: a.currency,
  });
  return { startDate, endDate, rows: shapeRows(res.data as any) };
}

/** Adds titles to rows that carry a video ID: one Data API unit per 50 videos. */
export async function withTitles(rows: Record<string, unknown>[]) {
  const ids = [...new Set(rows.map((r) => r.video).filter((v): v is string => typeof v === "string"))];
  const titles = new Map<string, { title: string; publishedAt: string; duration: string }>();
  for (const batch of chunk(ids, 50)) {
    charge({ method: "videos.list", units: COST.list });
    const res = await data().videos.list({ part: ["snippet", "contentDetails"], id: batch, maxResults: 50 });
    for (const v of res.data.items ?? []) {
      titles.set(v.id!, { title: v.snippet?.title ?? "", publishedAt: v.snippet?.publishedAt ?? "", duration: v.contentDetails?.duration ?? "" });
    }
  }
  return rows.map((r) => (typeof r.video === "string" ? { ...r, ...titles.get(r.video) } : r));
}

const CORE = "views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,subscribersLost,likes,comments,shares";

export function registerAnalyticsTools(server: McpServer) {
  defineTool(
    server,
    "yt_channel_overview",
    {
      title: "Channel overview",
      description:
        "Totals for the channel over a date range (default: last 28 days ending yesterday): views, watch time (minutes), average view duration and " +
        "percentage, subscribers gained/lost, likes, comments, shares. Set compareToPrevious to also get the same-length period before it. " +
        "Uses the YouTube Analytics API, not the Data API quota. Impressions and click-through rate are not in this API; use yt_reach.",
      inputSchema: {
        ...range,
        compareToPrevious: z.boolean().optional().describe("Also return the previous period of equal length, with % change"),
      },
      annotations: READ_ONLY,
    },
    async (a) => {
      const cur = await runReport({ ...a, metrics: CORE });
      const totals = cur.rows[0] ?? {};
      if (!a.compareToPrevious) return { range: { startDate: cur.startDate, endDate: cur.endDate }, totals };
      const len = (Date.parse(cur.endDate) - Date.parse(cur.startDate)) / DAY + 1;
      const prevEnd = new Date(Date.parse(cur.startDate) - DAY).toISOString().slice(0, 10);
      const prevStart = new Date(Date.parse(prevEnd) - (len - 1) * DAY).toISOString().slice(0, 10);
      const prev = await runReport({ startDate: prevStart, endDate: prevEnd, metrics: CORE });
      const previous = prev.rows[0] ?? {};
      const change = Object.fromEntries(
        Object.entries(totals).map(([k, v]) => {
          const p = previous[k];
          return [k, typeof v === "number" && typeof p === "number" && p !== 0 ? `${(((v - p) / p) * 100).toFixed(1)}%` : null];
        }),
      );
      return { range: { startDate: cur.startDate, endDate: cur.endDate }, totals, previous: { startDate: prevStart, endDate: prevEnd, totals: previous }, change };
    },
  );

  defineTool(
    server,
    "yt_daily_metrics",
    {
      title: "Daily or monthly trend",
      description: "Channel metrics per day (or per month) over a date range, for trend charts. Default metrics: views, watch minutes, subscribers gained and lost.",
      inputSchema: {
        ...range,
        granularity: z.enum(["day", "month"]).default("day").describe("month needs whole months: startDate on the 1st, endDate on the last day"),
        metrics: z.string().default("views,estimatedMinutesWatched,subscribersGained,subscribersLost").describe("Comma-separated Analytics metrics"),
      },
      annotations: READ_ONLY,
    },
    async (a) => runReport({ ...a, dimensions: a.granularity, sort: a.granularity }),
  );

  defineTool(
    server,
    "yt_top_videos",
    {
      title: "Top videos",
      description:
        "The channel's best videos in a date range, ranked by a metric (default views), with titles. Optionally only Shorts or only long-form. " +
        "Costs 1 Data API unit per 50 videos for the titles.",
      inputSchema: {
        ...range,
        sortBy: z.enum(["views", "estimatedMinutesWatched", "subscribersGained", "likes", "comments", "shares", "averageViewPercentage"]).default("views"),
        limit: z.number().int().min(1).max(200).default(10),
        contentType: z.enum(["all", "shorts", "longform", "live"]).default("all"),
      },
      annotations: READ_ONLY,
    },
    async (a) => {
      const filters =
        a.contentType === "shorts" ? "creatorContentType==SHORTS" : a.contentType === "longform" ? "creatorContentType==VIDEO_ON_DEMAND" : a.contentType === "live" ? "creatorContentType==LIVE_STREAM" : undefined;
      const r = await runReport({
        ...a,
        dimensions: "video",
        metrics: "views,estimatedMinutesWatched,averageViewDuration,averageViewPercentage,subscribersGained,likes,comments,shares",
        sort: `-${a.sortBy}`,
        maxResults: a.limit,
        filters,
      });
      return { range: { startDate: r.startDate, endDate: r.endDate }, videos: await withTitles(r.rows) };
    },
  );

  defineTool(
    server,
    "yt_video_analytics",
    {
      title: "One video's analytics",
      description: "Totals for one video in a date range, plus a per-day series when daily is true. Default range is the last 28 days; pass the publish date as startDate for lifetime.",
      inputSchema: { videoId, ...range, daily: z.boolean().optional() },
      annotations: READ_ONLY,
    },
    async (a) => {
      const filters = `video==${a.videoId}`;
      const total = await runReport({ ...a, metrics: CORE, filters });
      const out: Record<string, unknown> = { videoId: a.videoId, range: { startDate: total.startDate, endDate: total.endDate }, totals: total.rows[0] ?? {} };
      if (a.daily) out.daily = (await runReport({ ...a, metrics: "views,estimatedMinutesWatched,subscribersGained", dimensions: "day", sort: "day", filters })).rows;
      return out;
    },
  );

  defineTool(
    server,
    "yt_traffic_sources",
    {
      title: "Traffic sources",
      description:
        "Where views came from (YouTube search, suggested videos, browse features, Shorts feed, external, playlists...). With detail=true, the top " +
        "search terms or referring videos/sites for one source type (e.g. sourceType YT_SEARCH gives search terms). Optional videoId narrows to one video.",
      inputSchema: {
        ...range,
        videoId: videoId.optional(),
        detailFor: z
          .enum(["YT_SEARCH", "RELATED_VIDEO", "EXT_URL", "PLAYLIST", "YT_CHANNEL", "SHORTS", "ADVERTISING", "NOTIFICATION", "SUBSCRIBER"])
          .optional()
          .describe("Break one source type down into its details (search terms, referring videos, sites)"),
        limit: z.number().int().min(1).max(25).default(25),
      },
      annotations: READ_ONLY,
    },
    async (a) => {
      const parts = [a.videoId ? `video==${a.videoId}` : null, a.detailFor ? `insightTrafficSourceType==${a.detailFor}` : null].filter(Boolean);
      return runReport({
        ...a,
        dimensions: a.detailFor ? "insightTrafficSourceDetail" : "insightTrafficSourceType",
        metrics: "views,estimatedMinutesWatched",
        filters: parts.length ? parts.join(";") : undefined,
        sort: "-views",
        maxResults: a.detailFor ? a.limit : undefined,
      });
    },
  );

  defineTool(
    server,
    "yt_audience",
    {
      title: "Audience",
      description: "Who watches: age and gender (share of views), top countries, devices, and subscribed vs not subscribed. Pick one breakdown per call.",
      inputSchema: {
        ...range,
        breakdown: z.enum(["age_gender", "country", "device", "subscribed", "playback_location"]).default("age_gender"),
        videoId: videoId.optional(),
        limit: z.number().int().min(1).max(50).default(25).describe("For country"),
      },
      annotations: READ_ONLY,
    },
    async (a) => {
      const filters = a.videoId ? `video==${a.videoId}` : undefined;
      switch (a.breakdown) {
        case "age_gender":
          return runReport({ ...a, dimensions: "ageGroup,gender", metrics: "viewerPercentage", filters, sort: "gender,ageGroup" });
        case "country":
          return runReport({ ...a, dimensions: "country", metrics: "views,estimatedMinutesWatched,averageViewDuration", filters, sort: "-views", maxResults: a.limit });
        case "device":
          return runReport({ ...a, dimensions: "deviceType", metrics: "views,estimatedMinutesWatched", filters, sort: "-views" });
        case "subscribed":
          return runReport({ ...a, dimensions: "subscribedStatus", metrics: "views,estimatedMinutesWatched,averageViewDuration", filters });
        case "playback_location":
          return runReport({ ...a, dimensions: "insightPlaybackLocationType", metrics: "views,estimatedMinutesWatched", filters, sort: "-views" });
      }
    },
  );

  defineTool(
    server,
    "yt_retention",
    {
      title: "Audience retention curve",
      description:
        "How much of one video viewers watch: audienceWatchRatio and relativeRetentionPerformance at 100 points from start (0.01) to end (1.0). " +
        "Big drops show where viewers leave. Optional audienceType: ORGANIC, AD_INSTREAM or AD_INDISPLAY.",
      inputSchema: { videoId, ...range, audienceType: z.enum(["ORGANIC", "AD_INSTREAM", "AD_INDISPLAY"]).optional() },
      annotations: READ_ONLY,
    },
    async (a) => {
      const filters = [`video==${a.videoId}`, a.audienceType ? `audienceType==${a.audienceType}` : null].filter(Boolean).join(";");
      const r = await runReport({ ...a, dimensions: "elapsedVideoTimeRatio", metrics: "audienceWatchRatio,relativeRetentionPerformance", filters, sort: "elapsedVideoTimeRatio" });
      return { videoId: a.videoId, range: { startDate: r.startDate, endDate: r.endDate }, points: r.rows };
    },
  );

  defineTool(
    server,
    "yt_shorts_vs_longform",
    {
      title: "Shorts vs long-form vs live",
      description: "Splits the channel's views, watch time, subscribers gained and engagement by content type: Shorts, long-form videos and live streams.",
      inputSchema: range,
      annotations: READ_ONLY,
    },
    async (a) => runReport({ ...a, dimensions: "creatorContentType", metrics: "views,estimatedMinutesWatched,averageViewDuration,subscribersGained,likes,comments,shares", sort: "-views" }),
  );

  defineTool(
    server,
    "yt_revenue",
    {
      title: "Revenue",
      description:
        `Estimated revenue, ad revenue, gross revenue, CPM and playback-based CPM, totals or per day/month. Needs a channel in the YouTube Partner Program and ` +
        `a sign-in with --monetary. Currency defaults to ${DEFAULT_CURRENCY} (YT_DEFAULT_CURRENCY). Revenue is an estimate until YouTube finalizes the month.`,
      inputSchema: {
        ...range,
        by: z.enum(["total", "day", "month", "video", "country"]).default("total"),
        currency: z.string().regex(/^[A-Z]{3}$/).optional(),
        limit: z.number().int().min(1).max(200).default(25).describe("For by=video or country"),
      },
      annotations: READ_ONLY,
    },
    async (a) => {
      if (!hasScope(SCOPE.monetary)) {
        throw new Error(`Revenue needs the monetary scope. The user signs in again with: ! "${CLI_PATH}" login --monetary`);
      }
      const metrics = a.by === "video" || a.by === "country" ? "estimatedRevenue,estimatedAdRevenue,cpm,playbackBasedCpm" : "estimatedRevenue,estimatedAdRevenue,grossRevenue,cpm,playbackBasedCpm,monetizedPlaybacks";
      const dimensions = a.by === "total" ? undefined : a.by;
      const r = await runReport({
        ...a,
        metrics,
        dimensions,
        sort: a.by === "day" || a.by === "month" ? a.by : a.by === "total" ? undefined : "-estimatedRevenue",
        maxResults: a.by === "video" || a.by === "country" ? a.limit : undefined,
        currency: a.currency ?? DEFAULT_CURRENCY,
      });
      return { currency: a.currency ?? DEFAULT_CURRENCY, ...r, rows: a.by === "video" ? await withTitles(r.rows) : r.rows };
    },
  );

  defineTool(
    server,
    "yt_analytics_query",
    {
      title: "Custom analytics query",
      description:
        "Any YouTube Analytics API v2 reports.query for the signed-in channel (ids is always channel==MINE). Use when the other tools don't fit. " +
        "Only some metric/dimension combinations are allowed; see skills/youtube-studio/reference/metrics.md. Example: dimensions 'day,deviceType', metrics 'views'.",
      inputSchema: {
        ...range,
        metrics: z.string().describe("Comma-separated, e.g. views,estimatedMinutesWatched"),
        dimensions: z.string().optional(),
        filters: z.string().optional().describe("Semicolon-separated, e.g. video==abc;country==IN"),
        sort: z.string().optional().describe("e.g. -views"),
        maxResults: z.number().int().min(1).max(200).optional(),
        currency: z.string().regex(/^[A-Z]{3}$/).optional(),
        addTitles: z.boolean().optional().describe("When dimensions include video, add titles (1 Data API unit per 50 videos)"),
      },
      annotations: READ_ONLY,
    },
    async (a) => {
      const r = await runReport(a);
      return a.addTitles ? { ...r, rows: await withTitles(r.rows) } : r;
    },
  );
}
