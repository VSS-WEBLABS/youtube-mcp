import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BUCKET_CAPS, charge, pacificDate, readLedger, usage, WRITE_RESERVE } from "../dist/quota.js";

const tmp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ytq-")), "quota.json");

test("the ledger is keyed by the Pacific date", () => {
  // 07:30 UTC on Dec 13 is still Dec 12 in California.
  assert.equal(pacificDate(new Date("2026-12-13T07:30:00Z")), "2026-12-12");
  assert.equal(pacificDate(new Date("2026-12-13T09:00:00Z")), "2026-12-13");
});

test("charges add up and reset on a new Pacific day", () => {
  const file = tmp();
  const now = new Date("2026-12-13T12:00:00Z");
  charge({ method: "videos.list", units: 1 }, { file, now });
  charge({ method: "videos.list", units: 1 }, { file, now });
  charge({ method: "captions.list", units: 50 }, { file, now });
  const l = readLedger(file, now);
  assert.equal(l.units, 52);
  assert.equal(l.calls["videos.list"], 2);
  assert.equal(readLedger(file, new Date("2026-12-14T12:00:00Z")).units, 0);
  assert.equal(usage(file, now, 10_000).unitsLeft, 9_948);
});

test("a call that would pass the budget is refused before it runs", () => {
  const file = tmp();
  charge({ method: "x", units: 9_990 }, { file, budget: 10_000 });
  assert.throws(() => charge({ method: "captions.download", units: 200 }, { file, budget: 10_000 }), /only 10 of 10000/);
  assert.equal(readLedger(file).units, 9_990);
});

test("writes stop early so reads can't strand them", () => {
  const file = tmp();
  charge({ method: "x", units: 10_000 - WRITE_RESERVE - 10 }, { file, budget: 10_000 });
  assert.throws(() => charge({ method: "videos.update", units: 50, write: true }, { file, budget: 10_000 }), /writes stop/);
  charge({ method: "videos.list", units: 1 }, { file, budget: 10_000 });
});

test("search has its own daily call cap", () => {
  const file = tmp();
  for (let i = 0; i < BUCKET_CAPS.search; i++) charge({ method: "search.list", units: 0, bucket: "search" }, { file, budget: 10_000 });
  assert.throws(() => charge({ method: "search.list", units: 0, bucket: "search" }, { file, budget: 10_000 }), /search cap/);
});
