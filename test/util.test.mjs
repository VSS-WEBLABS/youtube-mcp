import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultRange } from "../dist/tools/analytics.js";
import { srtToText } from "../dist/tools/content.js";
import { describeError, parseCsv, shapeRows } from "../dist/util.js";

test("analytics rows become objects keyed by column name", () => {
  const rows = shapeRows({ columnHeaders: [{ name: "video" }, { name: "views" }], rows: [["abc", 10], ["def", 4]] });
  assert.deepEqual(rows, [{ video: "abc", views: 10 }, { video: "def", views: 4 }]);
  assert.deepEqual(shapeRows({ columnHeaders: [{ name: "views" }] }), []);
});

test("the default range is the 28 days ending yesterday (Pacific)", () => {
  assert.deepEqual(defaultRange(new Date("2026-12-13T12:00:00Z")), { startDate: "2026-11-15", endDate: "2026-12-12" });
  // Early on Dec 13 UTC it is still Dec 12 in California, so yesterday is Dec 11.
  assert.deepEqual(defaultRange(new Date("2026-12-13T05:00:00Z")), { startDate: "2026-11-14", endDate: "2026-12-11" });
});

test("CSV parsing handles quotes, commas and CRLF", () => {
  assert.deepEqual(parseCsv('date,video_id,title\r\n20261201,abc,"Hello, ""world"""\r\n'), [
    ["date", "video_id", "title"],
    ["20261201", "abc", 'Hello, "world"'],
  ]);
});

test("SRT becomes a plain transcript", () => {
  assert.equal(srtToText("1\n00:00:01,000 --> 00:00:02,000\nHello <i>there</i>\n\n2\n00:00:03,000 --> 00:00:04,000\nfriend\n"), "Hello there friend");
});

test("errors carry the API message and a hint, never the request config", () => {
  const e = Object.assign(new Error("x"), {
    config: { headers: { Authorization: "Bearer SECRET" } },
    response: { status: 400, data: { error: "invalid_grant", error_description: "Token has been expired or revoked." } },
  });
  const out = describeError(e);
  assert.equal(out.status, 400);
  assert.match(String(out.hint), /7 days/);
  assert.doesNotMatch(JSON.stringify(out), /SECRET/);
  const q = describeError({ response: { status: 403, data: { error: { message: "quota", errors: [{ reason: "quotaExceeded" }] } } } });
  assert.deepEqual(q.reasons, ["quotaExceeded"]);
  assert.match(String(q.hint), /midnight Pacific/);
});
