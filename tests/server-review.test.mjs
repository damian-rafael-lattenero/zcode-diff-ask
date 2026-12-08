// Reviewed flags on the wire (0.20.0): every payload carries `reviewed` per
// file, computed from the content THAT view shows. The mark is
// content-addressed, so an agent edit, a surgical revert or a new turn clears
// it by itself, while a no-op save (same bytes) and an older turn's immutable
// snapshot keep theirs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppStore, edited, written } from "./lib/app-store-fixture.mjs";

const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-state-"));
process.env.ZCODE_DIFF_ASK_STATE = STATE;
process.env.ZCODE_SESSION_ID = "";
process.env.ZCODE_DIFF_ASK_APP_DB = path.join(STATE, "no-app-db.sqlite");

const server = await import("../diff-ask/server/server.mjs");
const {
  buildCommitDiff,
  buildDiff,
  buildTurnDiff,
  buildTurnFile,
  listTurns,
  processInbox,
  readReviewedSnapshot,
  reviewFile,
  setActiveWorkspace,
} = server;

const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-review-repo-"));
  git(dir, "init", "-q", "-b", "main");
  return dir;
}
function commitAll(dir, msg) {
  git(dir, "add", "-A");
  execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=T", "commit", "-qm", msg]);
}

test("working view: the work-tree content is the identity — a change clears the mark", async () => {
  const root = makeRepo();
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "a.kt"), "val a = 1\n");
  commitAll(root, "init");
  fs.writeFileSync(path.join(root, "src", "a.kt"), "val a = 2\n"); // modified
  fs.writeFileSync(path.join(root, "src", "b.kt"), "val b = 1\n"); // untracked
  await setActiveWorkspace(root);

  const fileOf = (p, rel) => p.files.find((f) => f.path === rel);
  let p = await buildDiff({ workspace: root });
  assert.ok(fileOf(p, "src/a.kt"));
  assert.equal(fileOf(p, "src/a.kt").reviewed, false, "nothing reviewed yet");
  assert.equal(fileOf(p, "src/b.kt").reviewed, false);

  const marked = await reviewFile({ path: "src/a.kt", reviewed: true, view: "working", workspace: root });
  assert.equal(marked.ok, true);
  assert.equal(marked.reviewed, true);
  assert.equal(marked.absPath, path.join(root, "src/a.kt"));

  p = await buildDiff({ workspace: root });
  assert.equal(fileOf(p, "src/a.kt").reviewed, true, "the marked content is reviewed");
  assert.equal(fileOf(p, "src/a.kt").reviewStale, false, "nothing to diff since review yet");
  assert.equal(fileOf(p, "src/b.kt").reviewed, false, "other files stay unchecked");
  const abs = path.join(root, "src/a.kt");
  assert.equal(readReviewedSnapshot(abs), "val a = 2\n", "the reviewed TEXT is stored as the baseline");

  // SAME bytes (a no-op save): mtime moves, content does not → still reviewed.
  fs.writeFileSync(path.join(root, "src/a.kt"), "val a = 2\n");
  p = await buildDiff({ workspace: root });
  assert.equal(fileOf(p, "src/a.kt").reviewed, true, "content is the identity, not mtime");

  // Real edit → the box clears by itself, and the OLD reviewed text survives
  // as the since-review baseline.
  fs.writeFileSync(path.join(root, "src/a.kt"), "val a = 3\n");
  p = await buildDiff({ workspace: root });
  assert.equal(fileOf(p, "src/a.kt").reviewed, false, "a changed file renders unchecked");
  assert.equal(fileOf(p, "src/a.kt").reviewStale, true, "the change is against a reviewed baseline");
  assert.equal(readReviewedSnapshot(abs), "val a = 2\n", "the baseline is the text that was reviewed");

  // Review the new content: the baseline moves to it, the stale flag clears.
  await reviewFile({ path: "src/a.kt", reviewed: true, view: "working", workspace: root });
  p = await buildDiff({ workspace: root });
  assert.equal(fileOf(p, "src/a.kt").reviewed, true);
  assert.equal(fileOf(p, "src/a.kt").reviewStale, false);
  assert.equal(readReviewedSnapshot(abs), "val a = 3\n");
  // Unmark: the mark AND the baseline go (explicit "forget this review").
  await reviewFile({ path: "src/a.kt", reviewed: false, view: "working", workspace: root });
  p = await buildDiff({ workspace: root });
  assert.equal(fileOf(p, "src/a.kt").reviewed, false);
  assert.equal(fileOf(p, "src/a.kt").reviewStale, false);
  assert.equal(readReviewedSnapshot(abs), null);

  const evil = await reviewFile({ path: "../../etc/passwd", reviewed: true, view: "working", workspace: root });
  assert.equal(evil.error, "invalid_path", "the tool never reads outside the workspace");
});

test("commit view: a mark follows the blob — an old commit keeps its reviewed snapshot", async () => {
  const root = makeRepo();
  fs.writeFileSync(path.join(root, "f.txt"), "v1\n");
  commitAll(root, "one");
  const c1 = git(root, "rev-parse", "HEAD").trim();
  fs.writeFileSync(path.join(root, "f.txt"), "v2\n");
  commitAll(root, "two");
  const c2 = git(root, "rev-parse", "HEAD").trim();
  await setActiveWorkspace(root);

  const fileOf = (p) => p.files.find((f) => f.path === "f.txt");
  assert.equal(fileOf(await buildCommitDiff(c1, { workspace: root })).reviewed, false);
  assert.equal(fileOf(await buildCommitDiff(c2, { workspace: root })).reviewed, false);

  const ok = await reviewFile({ path: "f.txt", reviewed: true, view: "commit", commit: c1, workspace: root });
  assert.equal(ok.ok, true);
  assert.equal(fileOf(await buildCommitDiff(c1, { workspace: root })).reviewed, true, "the reviewed snapshot is checked");
  assert.equal(fileOf(await buildCommitDiff(c2, { workspace: root })).reviewed, false, "different content, different mark");
  assert.equal(readReviewedSnapshot(path.join(root, "f.txt")), "v1\n", "the reviewed BLOB is the baseline");

  // Marking the newer blob does NOT steal the older snapshot's mark.
  await reviewFile({ path: "f.txt", reviewed: true, view: "commit", commit: c2, workspace: root });
  assert.equal(fileOf(await buildCommitDiff(c1, { workspace: root })).reviewed, true);
  assert.equal(fileOf(await buildCommitDiff(c2, { workspace: root })).reviewed, true);
  assert.equal(readReviewedSnapshot(path.join(root, "f.txt")), "v2\n", "the latest review moves the baseline");
});

test("turn view: light payloads carry the mark; a later turn with new content clears it", async () => {
  const store = createAppStore(fs.mkdtempSync(path.join(os.tmpdir(), "da-review-appstore-")));
  Object.assign(process.env, store.env);
  const root = makeRepo();
  const T0 = Date.now() - 60 * 60_000;
  const sid = `sess_review_${Date.now().toString(36)}`;
  store.know(sid);
  const INBOX = path.join(STATE, "turn-events.jsonl");
  const iso = (ms) => new Date(ms).toISOString();
  const sendEvent = (ev) => fs.appendFileSync(INBOX, `${JSON.stringify(ev)}\n`);
  const file = path.join(root, "src", "live.ts");
  fs.mkdirSync(path.dirname(file), { recursive: true });

  await setActiveWorkspace(root);
  // Turn 1 writes v1; turn 2 edits it to v2.
  sendEvent({ type: "prompt", sid, cwd: root, prompt: "review one", at: iso(T0) });
  await processInbox();
  fs.writeFileSync(file, "export const v = 1;\n");
  store.checkpoint(sid, T0 + 10_000, "Write", [written(file, "export const v = 1;\n")]);
  sendEvent({ type: "stop", sid, cwd: root, reply: "ok", at: iso(T0 + 30_000) });
  await processInbox();

  sendEvent({ type: "prompt", sid, cwd: root, prompt: "review two", at: iso(T0 + 120_000) });
  await processInbox();
  fs.writeFileSync(file, "export const v = 2;\n");
  store.checkpoint(sid, T0 + 130_000, "Edit", [edited(file, "export const v = 1;\n", "export const v = 2;\n")]);
  sendEvent({ type: "stop", sid, cwd: root, reply: "ok", at: iso(T0 + 150_000) });
  await processInbox();

  const turns = await listTurns();
  const one = turns.turns.find((t) => t.prompt === "review one");
  const two = turns.turns.find((t) => t.prompt === "review two");
  assert.ok(one && two, "both turns are listed");

  const lightOf = (id) => buildTurnDiff(id, { withContent: false });
  const fileOf = (p) => p.files.find((f) => f.path.endsWith("/src/live.ts"));

  let l1 = await lightOf(one.id);
  assert.equal(l1.light, true);
  assert.equal(fileOf(l1).reviewed, false, "nothing reviewed yet");

  const ok = await reviewFile({ path: fileOf(l1).path, reviewed: true, view: "turn", turn: one.id, workspace: root });
  assert.equal(ok.ok, true);

  l1 = await lightOf(one.id);
  assert.equal(fileOf(l1).reviewed, true, "the light payload carries the reviewed flag");
  assert.equal(fileOf(l1).reviewStale, false);
  assert.equal(readReviewedSnapshot(file), "export const v = 1;\n", "the reviewed turn text is the baseline");

  const l2 = await lightOf(two.id);
  assert.equal(fileOf(l2).reviewed, false, "a turn with different content renders unchecked");
  assert.equal(fileOf(l2).reviewStale, true, "the later turn has a delta against the reviewed v1");
  assert.equal(readReviewedSnapshot(file), "export const v = 1;\n");
  assert.equal(fileOf(await lightOf(one.id)).reviewed, true, "the old snapshot keeps its own mark");
  assert.equal(fileOf(await lightOf(one.id)).reviewStale, false);

  // Marking turn 2 must not steal turn 1's mark either.
  await reviewFile({ path: fileOf(l2).path, reviewed: true, view: "turn", turn: two.id, workspace: root });
  assert.equal(fileOf(await lightOf(two.id)).reviewed, true);
  assert.equal(fileOf(await lightOf(one.id)).reviewed, true);
  assert.equal(readReviewedSnapshot(file), "export const v = 2;\n", "the baseline follows the latest review");
});

test("working view: the content budget omits a reviewed file's text — the delta still gets it (0.22.1)", async () => {
  const root = makeRepo();
  // MAX_CONTENT_FILES (250) keeps the FIRST entries: the reviewed file sorts
  // last, so its `after` never rides the payload — the exact case where the
  // chip used to vanish because the panel had no text to diff.
  const dirs = Array.from({ length: 250 }, (_, i) => `a${String(i).padStart(3, "0")}.txt`);
  const paths = [...dirs, "z-reviewed.txt"];
  for (const p of paths) fs.writeFileSync(path.join(root, p), "line one\n");
  commitAll(root, "init");
  for (const p of paths) fs.writeFileSync(path.join(root, p), "line one changed\n");
  await setActiveWorkspace(root);

  const abs = path.join(root, "z-reviewed.txt");
  const marked = await reviewFile({ path: "z-reviewed.txt", reviewed: true, view: "working", workspace: root });
  assert.equal(marked.ok, true);
  assert.equal(readReviewedSnapshot(abs), "line one changed\n");
  fs.writeFileSync(abs, "line two changed\n"); // same line count: no numstat signal

  const p = await buildDiff({ workspace: root });
  const f = p.files.find((x) => x.path === "z-reviewed.txt");
  assert.ok(f, "the reviewed file is in the payload");
  assert.equal(typeof f.after, "undefined", "the content budget omitted the text");
  assert.equal(f.reviewed, false, "the new content is not the reviewed one");
  assert.equal(f.reviewStale, true, "a baseline exists, so the file is stale");
  assert.equal(f.reviewAfter, "line two changed\n", "the server resolves the delta's current side");
});

test("turn view: deferred entries carry a content revision that moves with the text (0.22.1)", async () => {
  const store = createAppStore(fs.mkdtempSync(path.join(os.tmpdir(), "da-review-rev-appstore-")));
  Object.assign(process.env, store.env);
  const root = makeRepo();
  const T0 = Date.now() - 60 * 60_000;
  const sid = `sess_rev_${Date.now().toString(36)}`;
  store.know(sid);
  const INBOX = path.join(STATE, "turn-events.jsonl");
  const iso = (ms) => new Date(ms).toISOString();
  const sendEvent = (ev) => fs.appendFileSync(INBOX, `${JSON.stringify(ev)}\n`);
  const file = path.join(root, "src", "rev.ts");
  fs.mkdirSync(path.dirname(file), { recursive: true });

  await setActiveWorkspace(root);
  sendEvent({ type: "prompt", sid, cwd: root, prompt: "two writes", at: iso(T0) });
  await processInbox();
  const v1 = "export const v = 1;\n";
  const v2 = "export const v = 2;\n";
  fs.writeFileSync(file, v1);
  store.checkpoint(sid, T0 + 10_000, "Write", [written(file, v1)]);
  // A second write whose LINE COUNTS are identical: nothing in status or
  // numstat moves, so the content's identity is the only revision signal.
  fs.writeFileSync(file, v2);
  store.checkpoint(sid, T0 + 20_000, "Edit", [edited(file, v1, v2)]);
  sendEvent({ type: "stop", sid, cwd: root, reply: "ok", at: iso(T0 + 30_000) });
  await processInbox();

  const turns = await listTurns();
  const one = turns.turns.find((t) => t.prompt === "two writes");
  assert.ok(one, "the turn is listed");
  const light = await buildTurnDiff(one.id, { withContent: false });
  const f = light.files.find((x) => x.path.endsWith("/src/rev.ts"));
  assert.ok(f, "the file is in the light payload");
  assert.equal(f.deferred, true);
  assert.equal(f.contentRev, "w:2", "two checkpoints → the content revision moved");
  assert.match(f.note ?? "", /2 escrituras/);
  const c = await buildTurnFile(one.id, f.path, { workspace: root });
  assert.equal(c.after, v2, "the per-file read is the second write, not the first");
});

test("a reviewed file over the old 200k cap keeps its baseline (0.23.4)", async () => {
  const root = makeRepo();
  // 220k chars: over the old snapshot cap, under the server's 300k content
  // limit — the panel shows this text, so the baseline must cover it. Before
  // 0.23.4 the mark was stored with NO baseline: the box cleared on the next
  // change and the delta could never appear.
  const v1 = Array.from({ length: 5000 }, (_, i) => `line ${String(i).padStart(6, "0")} padding padding padding padding\n`).join("");
  assert.ok(v1.length > 200_000 && v1.length < 300_000, `fixture size ${v1.length}`);
  const abs = path.join(root, "big.txt");
  fs.writeFileSync(abs, v1);
  await setActiveWorkspace(root);

  const fileOf = (p) => p.files.find((f) => f.path === "big.txt");
  const marked = await reviewFile({ path: "big.txt", reviewed: true, view: "working", workspace: root });
  assert.equal(marked.ok, true);
  assert.equal(readReviewedSnapshot(abs), v1, "the 220k text is a baseline");
  assert.equal(fileOf(await buildDiff({ workspace: root })).reviewed, true);

  // A word-only edit: same line count, same numstat — the content sig moves.
  const v2 = v1.replace("line 000000", "line 000000-EDITED");
  fs.writeFileSync(abs, v2);
  const p = await buildDiff({ workspace: root });
  assert.equal(fileOf(p).reviewed, false, "the change clears the mark");
  assert.equal(fileOf(p).reviewStale, true, "the big file has a delta, not a silent none");
  assert.equal(readReviewedSnapshot(abs), v1, "the baseline is still the reviewed text");
});
