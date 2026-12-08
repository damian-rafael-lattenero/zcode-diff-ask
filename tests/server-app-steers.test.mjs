// A mid-turn steer is a turn (0.23.2). ZCode keeps the SAME turn running when
// the user steers — soft ("⏳ Soft steer") or hard ("⚡ Cut and continue") —
// and no UserPromptSubmit hook fires, so the tap alone never sees the boundary.
// The app's store does: every real user message carries the turnId its
// checkpoints share, with the instant it entered the turn's history. These
// tests run the REAL edges (node:sqlite + artifacts + the tap) against a fake
// of the app's store.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppStore, written } from "./lib/app-store-fixture.mjs";

const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "da-state-steers-"));
process.env.ZCODE_DIFF_ASK_STATE = STATE;
process.env.ZCODE_SESSION_ID = "";
process.env.ZCODE_DIFF_ASK_APP_DB = path.join(STATE, "no-app-db.sqlite"); // until a test installs a store

const server = await import("../diff-ask/server/server.mjs");
const { processInbox, listTurns, buildTurnDiff, deleteTurn, clearTurns } = server;
const { appTurnRecords } = await import("../diff-ask/server/app-store.mjs");

const INBOX = path.join(STATE, "turn-events.jsonl");
const iso = (ms) => new Date(ms).toISOString();
const sendEvent = (ev) => fs.appendFileSync(INBOX, `${JSON.stringify(ev)}\n`);
const base = (p) => path.basename(p);

let clock = Date.now() - 60 * 60_000;
function scene() {
  const store = createAppStore(fs.mkdtempSync(path.join(os.tmpdir(), "da-steers-store-")));
  Object.assign(process.env, store.env);
  const T = (clock += 300_000);
  const sid = `sess_steers_${T.toString(36)}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-steers-work-"));
  store.know(sid, dir);
  return { store, T, sid, dir };
}

test("appTurnRecords: a soft steer cuts the turn into two records with their own prompt and reply", async () => {
  const { store, T, sid, dir } = scene();
  const p = store.prompt(sid, T, "first prompt", { turnId: "turn_A" });
  store.answer(sid, T + 1500, p, "answer before steer");
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: p, turnId: "turn_A" });
  store.checkpoint(sid, T + 2000, "Edit", [written(path.join(dir, "b.ts"), "2\n")], { messageId: p, turnId: "turn_A" });
  const s = store.steer(sid, T + 10_000, "steer it", { turnId: "turn_A" });
  store.answer(sid, T + 12_000, s, "answer after steer");
  store.checkpoint(sid, T + 11_000, "Write", [written(path.join(dir, "c.ts"), "3\n")], { messageId: p, turnId: "turn_A" });
  store.close();

  const recs = await appTurnRecords({ sid });
  assert.equal(recs.length, 2, "the prompt and the steer are two turns");
  const [after, before] = recs; // newest first
  assert.equal(before.id, "turn_A", "the opener keeps the turn's own id");
  assert.equal(before.prompt, "first prompt");
  assert.equal(before.reply, "answer before steer");
  assert.equal(before.startedAt, iso(T + 1000));
  assert.equal(before.stoppedAt, iso(T + 2000), "its window stops at the steer");
  assert.equal(after.id, `turn_A~${s}`, "the steer has its own id");
  assert.equal(after.prompt, "steer it");
  assert.equal(after.reply, "answer after steer");
  assert.equal(after.startedAt, iso(T + 11_000));
  assert.equal(after.stoppedAt, iso(T + 11_000));
  assert.equal(after.segIndex, 1);
  assert.equal(after.boundaryAt, iso(T + 10_000));
});

test("appTurnRecords: a HARD steer (cut and continue) splits exactly like a soft one", async () => {
  const { store, T, sid, dir } = scene();
  const p = store.prompt(sid, T, "go", { turnId: "turn_H" });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: p, turnId: "turn_H" });
  store.steer(sid, T + 5000, "cut and redo", { turnId: "turn_H", requested: "interrupt" });
  store.checkpoint(sid, T + 6000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: p, turnId: "turn_H" });
  store.close();

  const recs = await appTurnRecords({ sid });
  assert.deepEqual(recs.map((r) => r.prompt), ["cut and redo", "go"]);
});

test("appTurnRecords: a QUEUED message is not a boundary — it runs as its own later turn", async () => {
  const { store, T, sid, dir } = scene();
  const p = store.prompt(sid, T, "run", { turnId: "turn_Q" });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: p, turnId: "turn_Q" });
  store.prompt(sid, T + 5000, "queued behind", { turnId: "turn_Q", delivery: "queue" });
  store.checkpoint(sid, T + 6000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: p, turnId: "turn_Q" });
  store.close();

  const recs = await appTurnRecords({ sid });
  assert.equal(recs.length, 1, "a queued message does not cut the running turn");
  assert.deepEqual(recs[0].startedAt, iso(T + 1000));
  assert.deepEqual(recs[0].stoppedAt, iso(T + 6000));
});

test("appTurnRecords: a steer that wrote nothing is STILL a turn (zero-width, no files)", async () => {
  const { store, T, sid, dir } = scene();
  const p = store.prompt(sid, T, "start", { turnId: "turn_Z" });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: p, turnId: "turn_Z" });
  store.steer(sid, T + 5000, "only words", { turnId: "turn_Z" });
  store.close();

  const recs = await appTurnRecords({ sid });
  assert.equal(recs.length, 2);
  assert.equal(recs[0].prompt, "only words");
  assert.equal(recs[0].startedAt, iso(T + 5000));
  assert.equal(recs[0].stoppedAt, iso(T + 5000));
});

test("listTurns: the tap turn is trimmed at the steer and the steer stands alone", async () => {
  await clearTurns();
  const { store, T, sid, dir } = scene();
  const p = store.prompt(sid, T, "typed turn", { turnId: "turn_T" });
  store.answer(sid, T + 4500, p, "before the steer");
  sendEvent({ type: "prompt", sid, cwd: dir, prompt: "typed turn", at: iso(T) });
  await processInbox();
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: p, turnId: "turn_T" });
  const s = store.steer(sid, T + 5000, "mid steer", { turnId: "turn_T" });
  store.answer(sid, T + 8000, s, "after the steer");
  store.checkpoint(sid, T + 6000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: p, turnId: "turn_T" });
  sendEvent({ type: "stop", sid, cwd: dir, reply: "the whole turn's final answer", at: iso(T + 10_000) });
  await processInbox();
  store.close();

  const list = await listTurns({ sid });
  const opener = list.turns.find((t) => t.prompt === "typed turn");
  const steered = list.turns.find((t) => t.prompt === "mid steer");
  assert.ok(opener, `the prompt stays listed (${list.turns.map((t) => t.prompt).join(" | ")})`);
  assert.ok(steered, "the steer is its own turn");
  assert.equal(opener.id === steered.id, false);
  assert.notEqual(opener.id, "turn_T", "the tap record keeps its own id");
  assert.equal(opener.reply, "before the steer", "the trimmed turn answers up to the steer");
  assert.equal(opener.fileCount, 1);
  assert.equal(steered.fileCount, 1);
  assert.equal(list.turns.filter((t) => t.id === "latest").length, 0, "the turn is closed");

  const before = await buildTurnDiff(opener.id, { sid });
  const after = await buildTurnDiff(steered.id, { sid });
  assert.deepEqual(before.files.map((f) => base(f.path)), ["a.ts"]);
  assert.deepEqual(after.files.map((f) => base(f.path)), ["b.ts"]);
});

test("the LIVE turn re-opens at the steer: row prompt and diff follow the last thing the user said", async () => {
  await clearTurns();
  const { store, T, sid, dir } = scene();
  const p = store.prompt(sid, T, "live turn", { turnId: "turn_L" });
  sendEvent({ type: "prompt", sid, cwd: dir, prompt: "live turn", at: iso(T) });
  await processInbox();
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: p, turnId: "turn_L" });
  store.steer(sid, T + 5000, "go left", { turnId: "turn_L" });
  store.checkpoint(sid, T + 6000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: p, turnId: "turn_L" });
  store.close();

  const list = await listTurns({ sid });
  const live = list.turns[0];
  assert.equal(live.isLive, true);
  assert.equal(live.prompt, "go left", "the live row is the steer, not the original prompt");
  const opener = list.turns.find((t) => t.id === "turn_L");
  assert.ok(opener, "the pre-steer work stays as its own segment");
  assert.equal(opener.fileCount, 1);

  const d = await buildTurnDiff("latest", { sid });
  assert.deepEqual(d.files.map((f) => base(f.path)), ["b.ts"], "the live diff starts at the steer");
});

test("deleteTurn: deleting the steer does not hide the turn that preceded it", async () => {
  await clearTurns();
  const { store, T, sid, dir } = scene();
  const p = store.prompt(sid, T, "to keep", { turnId: "turn_D" });
  sendEvent({ type: "prompt", sid, cwd: dir, prompt: "to keep", at: iso(T) });
  await processInbox();
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: p, turnId: "turn_D" });
  store.steer(sid, T + 5000, "to delete", { turnId: "turn_D" });
  store.checkpoint(sid, T + 6000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: p, turnId: "turn_D" });
  sendEvent({ type: "stop", sid, cwd: dir, reply: "done", at: iso(T + 10_000) });
  await processInbox();
  store.close();

  const list = await listTurns({ sid });
  const steered = list.turns.find((t) => t.prompt === "to delete");
  assert.ok(steered);
  process.env.ZCODE_SESSION_ID = sid;
  const del = await deleteTurn(steered.id, {});
  process.env.ZCODE_SESSION_ID = "";
  assert.equal(del.ok, true);
  const after = await listTurns({ sid });
  assert.equal(after.turns.some((t) => t.prompt === "to delete"), false, "the steer is gone");
  assert.ok(after.turns.some((t) => t.prompt === "to keep"), "its predecessor is not");
});
