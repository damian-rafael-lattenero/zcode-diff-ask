// The reviewed mark's law (0.20.0): a mark means "this exact content was
// reviewed". Content wins over mtime (a no-op save keeps the mark), a deletion
// is distinct from an empty file, and the store is bounded + durable.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  REVIEW_MISSING,
  contentSig,
  createReviewStore,
  reviewSigOf,
  statSig,
} from "../diff-ask/server/review-store.mjs";

test("contentSig: identity by the bytes, not by the read", () => {
  assert.equal(contentSig("val a = 1\n"), contentSig("val a = 1\n"));
  assert.notEqual(contentSig("val a = 1\n"), contentSig("val a = 2\n"));
  assert.match(contentSig(""), /^content:[0-9a-f]{40}$/);
  assert.equal(contentSig(null), null, "no text → no content signature");
  assert.equal(contentSig(undefined), null);
});

test("statSig: the file's identity on disk, 'missing' when gone", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-stat-"));
  const file = path.join(dir, "a.bin");
  fs.writeFileSync(file, "binary-ish");
  const sig = statSig(file);
  assert.match(sig, /^stat:\d+:\d+$/);
  assert.equal(statSig(path.join(dir, "nope.bin")), REVIEW_MISSING);
});

test("reviewSigOf: text wins; a deletion never equals the empty file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-sig-"));
  const file = path.join(dir, "a.bin");
  fs.writeFileSync(file, "bytes");
  assert.equal(reviewSigOf({ after: "x", status: "M", abs: "/nowhere" }), contentSig("x"));
  assert.equal(reviewSigOf({ after: "", status: "M", abs: "/nowhere" }), contentSig(""));
  assert.equal(reviewSigOf({ after: "", status: "D", abs: "/nowhere" }), REVIEW_MISSING);
  assert.equal(reviewSigOf({ after: null, status: "M", gone: true, abs: "/nowhere" }), REVIEW_MISSING);
  assert.match(reviewSigOf({ after: undefined, status: "M", abs: file }), /^stat:/);
  assert.equal(reviewSigOf({ after: undefined, status: "M", abs: "/nowhere" }), REVIEW_MISSING);
});

test("store: mark, unmark, and persistence across instances", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-store-"));
  const file = path.join(dir, "reviewed.json");
  const sigA = contentSig("a");
  const sigB = contentSig("b");

  const s1 = createReviewStore(file);
  assert.equal(s1.has("/repo/a.kt", sigA), false);
  s1.mark("/repo/a.kt", sigA);
  assert.equal(s1.has("/repo/a.kt", sigA), true);
  assert.equal(s1.has("/repo/a.kt", sigB), false);

  const s2 = createReviewStore(file);
  assert.equal(s2.has("/repo/a.kt", sigA), true, "the mark survives a new store instance");
  s2.unmark("/repo/a.kt", sigA);
  assert.equal(createReviewStore(file).has("/repo/a.kt", sigA), false, "an unmark persists too");
});

test("store: a corrupt file degrades to an empty checklist", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-corrupt-"));
  const file = path.join(dir, "reviewed.json");
  fs.writeFileSync(file, "{not json");
  const store = createReviewStore(file);
  assert.equal(store.size(), 0);
  store.mark("/repo/a.kt", contentSig("a"));
  assert.equal(createReviewStore(file).has("/repo/a.kt", contentSig("a")), true);
});

test("store: bounded per-file history (browsing old turns cannot steal a mark)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-sigs-"));
  const file = path.join(dir, "reviewed.json");
  const store = createReviewStore(file, { maxSigs: 2 });
  const [a, b, c] = [contentSig("a"), contentSig("b"), contentSig("c")];
  store.mark("/repo/a.kt", a);
  store.mark("/repo/a.kt", b);
  store.mark("/repo/a.kt", c);
  assert.deepEqual(store.sigs("/repo/a.kt"), [b, c], "the oldest signature is dropped");
  assert.equal(store.has("/repo/a.kt", a), false);
  assert.equal(store.has("/repo/a.kt", c), true);
});

test("store: bounded file count, oldest path evicted first", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-files-"));
  const file = path.join(dir, "reviewed.json");
  const store = createReviewStore(file, { maxFiles: 2 });
  const sig = contentSig("a");
  store.mark("/repo/a.kt", sig);
  store.mark("/repo/b.kt", sig);
  store.mark("/repo/c.kt", sig);
  assert.equal(store.size(), 2);
  assert.equal(store.hasAny("/repo/a.kt"), false, "the oldest path went first");
  assert.equal(store.hasAny("/repo/b.kt"), true);
  assert.equal(store.hasAny("/repo/c.kt"), true);
});

test("store: re-marking the same content is idempotent", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-idem-"));
  const store = createReviewStore(path.join(dir, "reviewed.json"));
  const sig = contentSig("a");
  store.mark("/repo/a.kt", sig);
  store.mark("/repo/a.kt", sig);
  assert.deepEqual(store.sigs("/repo/a.kt"), [sig]);
});
