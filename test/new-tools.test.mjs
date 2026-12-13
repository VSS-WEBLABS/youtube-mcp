import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { recordUndo, latestUndo, listUndo, removeUndo, UNDO_KEEP } = await import("../dist/undo.js");
const { mergeLocalizations, channelProblems } = await import("../dist/tools/write.js");
const { requestContext } = await import("../dist/context.js");

const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ytmcp-undo-")), "undo.json");
const entry = (target, n) => ({ tool: "yt_update_video", target, label: `edit ${n}`, before: { title: `old ${n}` }, after: { title: `new ${n}` } });

test("undo journal returns the newest edit, by target, and forgets undone ones", () => {
  const f = file();
  recordUndo(entry("v1", 1), f);
  recordUndo(entry("v2", 2), f);
  recordUndo(entry("v1", 3), f);
  assert.equal(latestUndo(undefined, f).label, "edit 3");
  assert.equal(latestUndo("v2", f).label, "edit 2");
  removeUndo(latestUndo(undefined, f).id, f);
  assert.equal(latestUndo("v1", f).label, "edit 1");
  assert.deepEqual(listUndo(10, f).map((e) => e.label), ["edit 2", "edit 1"]);
  assert.equal(fs.statSync(f).mode & 0o777, 0o600);
});

test("undo journal keeps a bounded history", () => {
  const f = file();
  for (let i = 0; i < UNDO_KEEP + 5; i++) recordUndo(entry("v", i), f);
  assert.equal(listUndo(1000, f).length, UNDO_KEEP);
  assert.equal(listUndo(1000, f).at(-1).label, "edit 5");
});

test("in hosted mode each user only sees their own edits", () => {
  const f = file();
  const as = (userId, fn) => requestContext.run({ userId, email: "", auth: null, scopes: [], channel: null, signedInAt: "" }, fn);
  as("alice", () => recordUndo(entry("v1", "a"), f));
  as("bob", () => recordUndo(entry("v1", "b"), f));
  assert.equal(as("alice", () => latestUndo("v1", f)).label, "edit a");
  assert.equal(as("carol", () => latestUndo(undefined, f)), undefined);
});

test("translations merge: set, partial update and remove", () => {
  const cur = { hi: { title: "T", description: "D" }, fr: { title: "F" } };
  assert.deepEqual(mergeLocalizations(cur, { hi: { title: "T2" }, es: { title: "E", description: "ED" } }, ["fr"]), {
    hi: { title: "T2", description: "D" },
    es: { title: "E", description: "ED" },
  });
});

test("channel limits are checked in the preview", () => {
  assert.deepEqual(channelProblems({ description: "fine", country: "IN" }), []);
  assert.equal(channelProblems({ description: "x".repeat(1001) }).length, 1);
  assert.equal(channelProblems({ keywords: "k".repeat(501) }).length, 1);
  assert.equal(channelProblems({ country: "India" }).length, 1);
  assert.equal(channelProblems({ description: "<b>" }).length, 1);
});
