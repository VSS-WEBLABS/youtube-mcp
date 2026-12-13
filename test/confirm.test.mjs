// Write tools must never change anything without a preview and a matching, fresh, single-use token.
import assert from "node:assert/strict";
import { test } from "node:test";
import { confirmed, stableStringify } from "../dist/confirm.js";
import { diff, metadataProblems } from "../dist/tools/write.js";

function fake(before = { title: "Old" }) {
  const state = { before, applied: 0 };
  return {
    state,
    preview: async () => ({ action: "edit", before: state.before, after: { title: "New" }, quotaUnits: 51 }),
    apply: async () => {
      state.applied++;
      return { ok: true };
    },
  };
}

test("the first call only previews", async () => {
  const f = fake();
  const r = await confirmed("t", { videoId: "x", title: "New" }, f.preview, f.apply);
  assert.equal(r.status, "preview_only");
  assert.equal(r.nothingChanged, true);
  assert.ok(r.confirmToken);
  assert.equal(f.state.applied, 0);
});

test("the token applies once, for the same arguments only", async () => {
  const f = fake();
  const args = { videoId: "x", title: "New" };
  const { confirmToken } = await confirmed("t", args, f.preview, f.apply);
  await assert.rejects(confirmed("t", { ...args, title: "Other", confirmToken }, f.preview, f.apply), /arguments differ/);
  // A mismatch burns nothing: the right call still works, once.
  const { confirmToken: t2 } = await confirmed("t", args, f.preview, f.apply);
  const r = await confirmed("t", { ...args, confirmToken: t2 }, f.preview, f.apply);
  assert.equal(r.status, "applied");
  assert.equal(f.state.applied, 1);
  await assert.rejects(confirmed("t", { ...args, confirmToken: t2 }, f.preview, f.apply), /unknown, used or expired/);
  assert.equal(f.state.applied, 1);
});

test("a token from one tool can't be used on another", async () => {
  const f = fake();
  const { confirmToken } = await confirmed("yt_update_video", { videoId: "x" }, f.preview, f.apply);
  await assert.rejects(confirmed("yt_delete_comment", { videoId: "x", confirmToken }, f.preview, f.apply), /arguments differ/);
  assert.equal(f.state.applied, 0);
});

test("tokens expire after 10 minutes", async () => {
  const f = fake();
  let now = 1_000_000;
  const clock = () => now;
  const { confirmToken } = await confirmed("t", { a: 1 }, f.preview, f.apply, clock);
  now += 10 * 60_000 + 1;
  await assert.rejects(confirmed("t", { a: 1, confirmToken }, f.preview, f.apply, clock), /expired/);
  assert.equal(f.state.applied, 0);
});

test("if the item changed since the preview, nothing is applied", async () => {
  const f = fake();
  const { confirmToken } = await confirmed("t", { a: 2 }, f.preview, f.apply);
  f.state.before = { title: "Edited in Studio meanwhile" };
  await assert.rejects(confirmed("t", { a: 2, confirmToken }, f.preview, f.apply), /changed since the preview/);
  assert.equal(f.state.applied, 0);
});

test("argument order doesn't matter, undefined is ignored", () => {
  assert.equal(stableStringify({ b: 1, a: [2, { d: 3, c: undefined }] }), stableStringify({ a: [2, { d: 3 }], b: 1 }));
});

test("diff lists only changed fields", () => {
  assert.deepEqual(diff({ title: "A", tags: ["x"], privacy: "private" }, { title: "B", tags: ["x"], privacy: "private" }), { title: { from: "A", to: "B" } });
});

test("YouTube's metadata limits are caught in the preview", () => {
  assert.deepEqual(metadataProblems({ title: "Fine title", description: "ok", tags: ["go", "backend"] }), []);
  assert.match(metadataProblems({ title: "x".repeat(101) })[0], /limit is 100/);
  assert.match(metadataProblems({ title: "  " })[0], /empty/);
  assert.match(metadataProblems({ title: "a <b>" })[0], /< or >/);
  assert.match(metadataProblems({ description: "é".repeat(2600) })[0], /5000/);
  // 50 tags of 9 chars with a space: 50 * (9 + 2) + 49 commas = 599
  assert.match(metadataProblems({ tags: Array(50).fill("go lang x") })[0], /limit is 500/);
});
