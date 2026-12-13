// yt_api_request URL building: Google's paths must work, and the token must never leave Google's API base.
import assert from "node:assert/strict";
import { test } from "node:test";
import { buildApiUrl } from "../dist/tools/raw.js";
import { assertReportUrl } from "../dist/tools/reports.js";

test("plain and nested paths resolve on the API base", () => {
  assert.equal(buildApiUrl("youtube", "videos").toString(), "https://youtube.googleapis.com/youtube/v3/videos");
  assert.equal(buildApiUrl("youtubeAnalytics", "reports").toString(), "https://youtubeanalytics.googleapis.com/v2/reports");
  assert.equal(buildApiUrl("youtubeReporting", "jobs/123/reports").toString(), "https://youtubereporting.googleapis.com/v1/jobs/123/reports");
});

test("custom methods with a colon still resolve", () => {
  assert.equal(buildApiUrl("youtubeReporting", "jobs:list").toString(), "https://youtubereporting.googleapis.com/v1/jobs:list");
});

test("paths that could leave the API base are refused", () => {
  for (const p of ["https://evil.example/x", "//evil.example/x", "/youtube/v3/videos", "\\\\evil", "../v2/reports", "videos/../../x", "./videos", "", "videos?key=x", "videos#x"]) {
    assert.throws(() => buildApiUrl("youtube", p), undefined, p);
  }
});

test("report downloads must stay on the Reporting API host", () => {
  assert.equal(assertReportUrl("https://youtubereporting.googleapis.com/v1/media/CHANNEL/x?alt=media").hostname, "youtubereporting.googleapis.com");
  for (const u of ["https://evil.example/v1/media/x", "http://youtubereporting.googleapis.com/v1/media/x", "https://youtubereporting.googleapis.com.evil.example/x"]) {
    assert.throws(() => assertReportUrl(u), undefined, u);
  }
});
