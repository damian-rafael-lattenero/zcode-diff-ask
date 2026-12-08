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

test("snapshots: the reviewed TEXT is the delta baseline, one per file", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-snap-"));
  const file = path.join(dir, "reviewed.json");
  const store = createReviewStore(file);
  const abs = "/repo/a.kt";
  const sig = contentSig("reviewed content\n");
  store.mark(abs, sig, "reviewed content\n");
  assert.equal(store.readSnapshot(abs), "reviewed content\n");
  assert.equal(store.snapshot(abs)?.sig, sig);

  // A signature-only call (older callers/tests) keeps the baseline.
  store.mark(abs, contentSig("other"), undefined);
  assert.equal(store.readSnapshot(abs), "reviewed content\n");

  // A new review REPLACES the baseline.
  const sig2 = contentSig("newer review\n");
  store.mark(abs, sig2, "newer review\n");
  assert.equal(store.readSnapshot(abs), "newer review\n");

  // null content = no text: the baseline goes, the mark stays.
  store.mark(abs, contentSig("binary"), null);
  assert.equal(store.readSnapshot(abs), null);
  assert.equal(store.has(abs, contentSig("binary")), true);
});

test("snapshots: persistence across instances; unmarking the baseline forgets it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-snap-persist-"));
  const file = path.join(dir, "reviewed.json");
  const sig = contentSig("x\n");
  const s1 = createReviewStore(file);
  s1.mark("/repo/a.kt", sig, "x\n");

  const s2 = createReviewStore(file);
  assert.equal(s2.readSnapshot("/repo/a.kt"), "x\n", "the snapshot survives a new instance");
  s2.unmark("/repo/a.kt", sig);
  assert.equal(createReviewStore(file).readSnapshot("/repo/a.kt"), null, "unmarking the baseline forgets the delta");
  assert.equal(createReviewStore(file).hasAny("/repo/a.kt"), false);
});

test("snapshots: per-file cap and total budget (oldest evicted, marks stay)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-snap-caps-"));
  const file = path.join(dir, "reviewed.json");
  const store = createReviewStore(file, { maxSnapshotChars: 4, maxSnapshotBytes: 5 });
  // Over the char cap: no baseline, the mark still lands. canSnapshot is the
  // callers' pre-check, so a backfill never re-offers an unwritable text.
  const bigSig = contentSig("abcdef");
  assert.equal(store.canSnapshot("abcdef"), false);
  assert.equal(store.canSnapshot("abc"), true);
  assert.equal(store.canSnapshot(null), false);
  store.mark("/repo/big.kt", bigSig, "abcdef");
  assert.equal(store.readSnapshot("/repo/big.kt"), null);
  assert.equal(store.has("/repo/big.kt", bigSig), true);

  // Total budget: two 4-byte snapshots cannot coexist.
  const a = contentSig("aaaa");
  const b = contentSig("bbbb");
  store.mark("/repo/a.kt", a, "aaaa");
  store.mark("/repo/b.kt", b, "bbbb");
  assert.equal(store.readSnapshot("/repo/a.kt"), null, "the oldest baseline was evicted");
  assert.equal(store.readSnapshot("/repo/b.kt"), "bbbb");
  assert.equal(store.hasAny("/repo/a.kt"), true, "the mark itself stays");
});

test("snapshots: the default cap holds a 700k baseline and refuses 1.1M (0.23.5)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-snap-default-"));
  const store = createReviewStore(path.join(dir, "reviewed.json"));
  // A turn's app-checkpoint text has no reader cap, so the baseline must
  // outgrow the working view's CONTENT_LIMIT (300k bytes).
  const big = "x".repeat(700_000);
  assert.equal(store.canSnapshot(big), true);
  store.mark("/repo/turn.kt", contentSig(big), big);
  assert.equal(store.readSnapshot("/repo/turn.kt"), big, "the 700k baseline is kept");
  const huge = "y".repeat(1_000_001);
  assert.equal(store.canSnapshot(huge), false, "past 1M chars the baseline is refused, the mark is not");
  store.mark("/repo/huge.kt", contentSig(huge), huge);
  assert.equal(store.readSnapshot("/repo/huge.kt"), null);
  assert.equal(store.hasAny("/repo/huge.kt"), true);
});

test("snapshots: a v1 file loads (marks only) and a v2 write upgrades it", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-snap-v1-"));
  const file = path.join(dir, "reviewed.json");
  const sig = contentSig("a");
  fs.writeFileSync(file, JSON.stringify({ version: 1, files: { "/repo/a.kt": [sig] } }));
  const store = createReviewStore(file);
  assert.equal(store.has("/repo/a.kt", sig), true);
  assert.equal(store.readSnapshot("/repo/a.kt"), null);
  store.mark("/repo/a.kt", sig, "a");
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.version, 2);
  assert.ok(saved.snapshots["/repo/a.kt"]);
});

test("snapshots: a ref that escapes the dir is ignored; orphans are swept", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-snap-gc-"));
  const file = path.join(dir, "reviewed.json");
  const snapDir = path.join(dir, "reviewed-snapshots");
  fs.mkdirSync(snapDir, { recursive: true });
  fs.writeFileSync(path.join(snapDir, "orphan.txt"), "orphan");
  const sig = contentSig("a");
  fs.writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      files: { "/repo/a.kt": [sig] },
      snapshots: { "/repo/a.kt": { sig, file: "../escape.txt", bytes: 1, at: 1 } },
    }),
  );
  const store = createReviewStore(file);
  assert.equal(store.readSnapshot("/repo/a.kt"), null, "a path-y ref never points outside");
  assert.equal(fs.existsSync(path.join(snapDir, "orphan.txt")), false, "an unreferenced snapshot is swept");
});
