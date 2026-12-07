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
  listTurns,
  processInbox,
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
  assert.equal(fileOf(p, "src/b.kt").reviewed, false, "other files stay unchecked");

  // SAME bytes (a no-op save): mtime moves, content does not → still reviewed.
  fs.writeFileSync(path.join(root, "src/a.kt"), "val a = 2\n");
  p = await buildDiff({ workspace: root });
  assert.equal(fileOf(p, "src/a.kt").reviewed, true, "content is the identity, not mtime");

  // Real edit → the box clears by itself.
  fs.writeFileSync(path.join(root, "src/a.kt"), "val a = 3\n");
  p = await buildDiff({ workspace: root });
  assert.equal(fileOf(p, "src/a.kt").reviewed, false, "a changed file renders unchecked");

  // Review the new content, then unmark it — only that signature goes.
  await reviewFile({ path: "src/a.kt", reviewed: true, view: "working", workspace: root });
  p = await buildDiff({ workspace: root });
  assert.equal(fileOf(p, "src/a.kt").reviewed, true);
  await reviewFile({ path: "src/a.kt", reviewed: false, view: "working", workspace: root });
  p = await buildDiff({ workspace: root });
  assert.equal(fileOf(p, "src/a.kt").reviewed, false);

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

  // Marking the newer blob does NOT steal the older snapshot's mark.
  await reviewFile({ path: "f.txt", reviewed: true, view: "commit", commit: c2, workspace: root });
  assert.equal(fileOf(await buildCommitDiff(c1, { workspace: root })).reviewed, true);
  assert.equal(fileOf(await buildCommitDiff(c2, { workspace: root })).reviewed, true);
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

  const l2 = await lightOf(two.id);
  assert.equal(fileOf(l2).reviewed, false, "a turn with different content renders unchecked");
  assert.equal(fileOf(await lightOf(one.id)).reviewed, true, "the old snapshot keeps its own mark");

  // Marking turn 2 must not steal turn 1's mark either.
  await reviewFile({ path: fileOf(l2).path, reviewed: true, view: "turn", turn: two.id, workspace: root });
  assert.equal(fileOf(await lightOf(two.id)).reviewed, true);
  assert.equal(fileOf(await lightOf(one.id)).reviewed, true);
});
