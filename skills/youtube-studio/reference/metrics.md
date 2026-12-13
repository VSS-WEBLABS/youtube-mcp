# YouTube Analytics: what you can ask for

`yt_analytics_query` passes these straight to `reports.query` with `ids=channel==MINE`. Google only accepts certain combinations; when a query fails with a 400, simplify it.

## Core metrics
`views`, `estimatedMinutesWatched`, `averageViewDuration` (seconds), `averageViewPercentage`, `subscribersGained`, `subscribersLost`, `likes`, `dislikes`, `comments`, `shares`, `videosAddedToPlaylists`, `videosRemovedFromPlaylists`, `engagedViews`.

## Revenue metrics (monetary scope, YPP channel)
`estimatedRevenue`, `estimatedAdRevenue`, `grossRevenue`, `estimatedRedPartnerRevenue`, `monetizedPlaybacks`, `playbackBasedCpm`, `adImpressions`, `cpm`. Pass `currency` (ISO 4217).

## Common dimensions
| Dimension | Use with | Notes |
|---|---|---|
| `day`, `month` | core, revenue | `month` needs whole months |
| `video` | core, revenue | needs `sort` and `maxResults` (≤ 200) |
| `creatorContentType` | core | `SHORTS`, `VIDEO_ON_DEMAND`, `LIVE_STREAM`, `STORY` |
| `insightTrafficSourceType` | views, estimatedMinutesWatched | e.g. `YT_SEARCH`, `RELATED_VIDEO`, `SHORTS`, `SUBSCRIBER`, `EXT_URL` |
| `insightTrafficSourceDetail` | views, estimatedMinutesWatched | needs a filter `insightTrafficSourceType==…`, `sort`, `maxResults` ≤ 25 |
| `country`, `province` | core | `province` needs `country==US` |
| `deviceType`, `operatingSystem` | views, estimatedMinutesWatched | |
| `ageGroup`, `gender` | `viewerPercentage` only | |
| `subscribedStatus` | core | |
| `insightPlaybackLocationType` | views, estimatedMinutesWatched | |
| `elapsedVideoTimeRatio` | `audienceWatchRatio`, `relativeRetentionPerformance` | needs `video==ID` filter |
| `sharingService` | `shares` | |

## Filters
Semicolon-separated: `video==ID`, `video==ID1,ID2`, `country==IN`, `creatorContentType==SHORTS`, `subscribedStatus==SUBSCRIBED`.

## Not available
Impressions and impression click-through rate (Studio's "Reach" tab; use `yt_reach`, which reads the Reporting API's `channel_reach_basic_a1` report), unique viewers per video, real-time hourly data.

Reference: https://developers.google.com/youtube/analytics/channel_reports and https://developers.google.com/youtube/analytics/metrics
