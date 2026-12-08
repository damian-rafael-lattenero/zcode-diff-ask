// A review mark can predate its baseline (a v1 store, or a review written when
// the text was over the cap). The mark names the exact content that was
// reviewed, so the first payload that sees that content backfills the
// snapshot — from then on a change shows the delta instead of silently none
// (0.23.4). Each test owns one legacy path, seeded BEFORE the server module
// loads the store (the singleton reads reviewed.json once).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppStore, written } from "./lib/app-store-fixture.mjs";

const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "da-backfill-state-"));
process.env.ZCODE_DIFF_ASK_STATE = STATE;
process.env.ZCODE_SESSION_ID = "";
process.env.ZCODE_DIFF_ASK_APP_DB = path.join(STATE, "no-app-db.sqlite");

const sha1 = (text) => createHash("sha1").update(text, "utf8").digest("hex");
const git = (cwd, ...args) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
function makeRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "da-backfill-repo-")));
  git(dir, "init", "-q", "-b", "main");
  return dir;
}

// Two legacy marks, both written with NO snapshot: the pre-0.22.0 shape.
const WORK_ROOT = makeRepo();
const WORK_REL = "src/legacy-work.kt";
const WORK_ABS = path.join(WORK_ROOT, WORK_REL);
const WORK_TEXT = "val legacy = 1\n";
fs.mkdirSync(path.dirname(WORK_ABS), { recursive: true });
fs.writeFileSync(WORK_ABS, WORK_TEXT);

const TURN_ROOT = makeRepo();
const TURN_ABS = path.join(TURN_ROOT, "src", "legacy-turn.ts");
const TURN_TEXT = "export const legacy = 1;\n";
fs.mkdirSync(path.dirname(TURN_ABS), { recursive: true });
fs.writeFileSync(TURN_ABS, TURN_TEXT);

fs.writeFileSync(
  path.join(STATE, "reviewed.json"),
  JSON.stringify({
    version: 2,
    files: {
      [WORK_ABS]: [`content:${sha1(WORK_TEXT)}`],
      [TURN_ABS]: [`content:${sha1(TURN_TEXT)}`],
    },
    snapshots: {},
  }),
);

const server = await import("../diff-ask/server/server.mjs");
const { buildDiff, buildTurnDiff, listTurns, processInbox, readReviewedSnapshot, setActiveWorkspace } = server;

test("turn view: a legacy mark without a baseline backfills from its checkpoint (0.23.4)", async () => {
  const store = createAppStore(fs.mkdtempSync(path.join(os.tmpdir(), "da-backfill-appstore-")));
  Object.assign(process.env, store.env);
  const T0 = Date.now() - 60 * 60_000;
  const sid = `sess_backfill_${Date.now().toString(36)}`;
  store.know(sid);
  const INBOX = path.join(STATE, "turn-events.jsonl");
  const iso = (ms) => new Date(ms).toISOString();
  const sendEvent = (ev) => fs.appendFileSync(INBOX, `${JSON.stringify(ev)}\n`);

  await setActiveWorkspace(TURN_ROOT);
  sendEvent({ type: "prompt", sid, cwd: TURN_ROOT, prompt: "legacy write", at: iso(T0) });
  await processInbox();
  store.checkpoint(sid, T0 + 10_000, "Write", [written(TURN_ABS, TURN_TEXT)]);
  sendEvent({ type: "stop", sid, cwd: TURN_ROOT, reply: "ok", at: iso(T0 + 30_000) });
  await processInbox();

  const turn = (await listTurns()).turns.find((t) => t.prompt === "legacy write");
  assert.ok(turn, "the turn is listed");
  const light = await buildTurnDiff(turn.id, { withContent: false });
  const f = light.files.find((x) => x.path.endsWith("/src/legacy-turn.ts"));
  assert.ok(f, "the file is in the light payload");
  assert.equal(f.reviewed, true, "the legacy mark matches the turn's content");
  assert.equal(f.reviewStale, false, "nothing to diff yet");
  assert.equal(readReviewedSnapshot(TURN_ABS), TURN_TEXT, "the reviewed checkpoint text became the baseline");
});

test("working view: a legacy mark without a baseline backfills from the work tree (0.23.4)", async () => {
  await setActiveWorkspace(WORK_ROOT);
  const fileOf = (p) => p.files.find((f) => f.path === WORK_REL);

  let p = await buildDiff();
  assert.ok(fileOf(p), "the file is in the payload");
  assert.equal(fileOf(p).reviewed, true, "the legacy mark matches the work tree");
  assert.equal(readReviewedSnapshot(WORK_ABS), WORK_TEXT, "the reviewed text became the baseline");

  // A real edit: the mark clears and the OLD reviewed text is the delta's
  // baseline — the exact change the panel now shows.
  const edited = "val legacy = 2\n";
  fs.writeFileSync(WORK_ABS, edited);
  p = await buildDiff();
  assert.equal(fileOf(p).reviewed, false, "a changed file renders unchecked");
  assert.equal(fileOf(p).reviewStale, true, "the backfilled baseline makes the change a delta");
  assert.equal(readReviewedSnapshot(WORK_ABS), WORK_TEXT, "the baseline is the text that was reviewed");
});
