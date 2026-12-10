// A mid-turn steer is NOT a turn (0.24.0, reverting 0.23.2). ZCode keeps the
// SAME turn running when the user steers — soft ("⏳ Soft steer") or hard
// ("⚡ Cut and continue") — and every checkpoint it produces still carries the
// opening message's turnId. These tests run the REAL edges (node:sqlite +
// artifacts + the tap) against a fake of the app's store.
//
// Laws:
//   T1 ONE UNIT   — a steer adds files and the final answer to the SAME record.
//   T2 OPENER     — the prompt stays the message that opened the turn.
//   T3 FINAL      — the reply is the last assistant answer (under the steer).
//   T4 LIVE       — the open row and `latest` keep the opener and every file.
//   T5 STOPPED    — a turn whose last assistant message was cancelled says so.
//   T6 AGENTS     — an agent spawned before the parent's first write belongs
//                   to the turn; a delegation-only turn is listed by its
//                   agent's files.
//   T7 ALL TASKS  — the list spans sessions, each row labeled with its task.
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
const { processInbox, listTurns, buildTurnDiff, deleteTurn, clearTurns, mergeTurns } = server;
const { appTurnRecords } = await import("../diff-ask/server/app-store.mjs");

const INBOX = path.join(STATE, "turn-events.jsonl");
const iso = (ms) => new Date(ms).toISOString();
const sendEvent = (ev) => fs.appendFileSync(INBOX, `${JSON.stringify(ev)}\n`);
const base = (p) => path.basename(p);

let clock = Date.now() - 60 * 60_000;
function scene(title = null) {
  const store = createAppStore(fs.mkdtempSync(path.join(os.tmpdir(), "da-steers-store-")));
  Object.assign(process.env, store.env);
  const T = (clock += 300_000);
  const sid = `sess_steers_${T.toString(36)}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-steers-work-"));
  store.know(sid, dir);
  if (title) store.rename(sid, title);
  return { store, T, sid, dir };
}

test("a soft steer stays in the SAME turn: one record, both files, the final answer", async () => {
  const { store, T, sid, dir } = scene();
  const p = store.prompt(sid, T, "first prompt", { turnId: "turn_A" });
  store.answer(sid, T + 1500, p, "answer before steer", { turnId: "turn_A" });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: p, turnId: "turn_A" });
  store.checkpoint(sid, T + 2000, "Edit", [written(path.join(dir, "b.ts"), "2\n")], { messageId: p, turnId: "turn_A" });
  const s = store.steer(sid, T + 10_000, "steer it", { turnId: "turn_A" });
  store.answer(sid, T + 12_000, s, "final answer after steer", { turnId: "turn_A" });
  store.checkpoint(sid, T + 11_000, "Write", [written(path.join(dir, "c.ts"), "3\n")], { messageId: p, turnId: "turn_A" });
  store.close();

  const recs = await appTurnRecords({ sid });
  assert.equal(recs.length, 1, "the prompt and the steer are ONE turn");
  const t = recs[0];
  assert.equal(t.id, "turn_A");
  assert.equal(t.prompt, "first prompt", "T2: the opener stays the prompt");
  assert.equal(t.reply, "final answer after steer", "T3: the steer's answer is the turn's final one");
  assert.equal(t.startedAt, iso(T), "T2: the span opens at the prompt, not the first write");
  assert.equal(t.stoppedAt, iso(T + 12_000), "and closes at the final answer");

  const files = await buildTurnDiff("turn_A", { sid });
  assert.deepEqual(files.files.map((f) => base(f.path)).sort(), ["a.ts", "b.ts", "c.ts"], "T1: no file is lost");
});

test("a HARD steer (cut and continue) is the same turn too", async () => {
  const { store, T, sid, dir } = scene();
  const p = store.prompt(sid, T, "go", { turnId: "turn_H" });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: p, turnId: "turn_H" });
  store.steer(sid, T + 5000, "cut and redo", { turnId: "turn_H", requested: "interrupt" });
  store.checkpoint(sid, T + 6000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: p, turnId: "turn_H" });
  store.close();

  const recs = await appTurnRecords({ sid });
  assert.deepEqual(recs.map((r) => r.prompt), ["go"], "one row, the opener");
  const d = await buildTurnDiff("turn_H", { sid });
  assert.deepEqual(d.files.map((f) => base(f.path)).sort(), ["a.ts", "b.ts"]);
});

test("a QUEUED message does not join the running turn — it runs as its own later turn", async () => {
  const { store, T, sid, dir } = scene();
  const p = store.prompt(sid, T, "run", { turnId: "turn_Q" });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: p, turnId: "turn_Q" });
  const q = store.prompt(sid, T + 5000, "queued behind", { turnId: "turn_Q", delivery: "queue" });
  store.checkpoint(sid, T + 6000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: q, turnId: "turn_Q" });
  store.close();

  const recs = await appTurnRecords({ sid });
  assert.equal(recs.length, 1, "the queued row has the same turnId here; it is not a second turn");
  assert.equal(recs[0].prompt, "run", "T2: a queued input never becomes the prompt of the running turn");
});

test("the LIVE turn keeps the opener and every file (the reported disappearance)", async () => {
  await clearTurns();
  const { store, T, sid, dir } = scene();
  const p = store.prompt(sid, T + 500, "live turn", { turnId: "turn_L" });
  sendEvent({ type: "prompt", sid, cwd: dir, prompt: "live turn", at: iso(T) });
  await processInbox();
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: p, turnId: "turn_L" });
  store.steer(sid, T + 5000, "go left", { turnId: "turn_L" });
  store.checkpoint(sid, T + 6000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: p, turnId: "turn_L" });
  store.close();

  const list = await listTurns({ sid });
  const live = list.turns[0];
  assert.equal(live.isLive, true);
  assert.equal(live.prompt, "live turn", "T4: a steer does not re-open the live row");
  const d = await buildTurnDiff("latest", { sid });
  assert.deepEqual(d.files.map((f) => base(f.path)).sort(), ["a.ts", "b.ts"], "T4: pre-steer work stays visible");

  // the derived record of the running turn is not a second row
  assert.equal(list.turns.filter((t) => !t.isLive && String(t.prompt).includes("live turn")).length, 0);
});

test("a STOPPED turn carries the cancelled marker (the 'same turn or new?' signal)", async () => {
  const { store, T, sid, dir } = scene();
  const p = store.prompt(sid, T, "long job", { turnId: "turn_S" });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: p, turnId: "turn_S" });
  store.cancelled(sid, T + 3000, p, { turnId: "turn_S" });
  store.close();

  const recs = await appTurnRecords({ sid });
  assert.equal(recs.length, 1);
  assert.equal(recs[0].cancelled, true, "T5: the last assistant message says turnResult cancelled");
  const list = await listTurns({ sid });
  assert.equal(list.turns[0].cancelled, true, "the list row carries it for the panel's question");
});

test("an agent spawned BEFORE the parent's first write belongs to the turn (T6)", async () => {
  const { store, T, sid, dir } = scene();
  const p = store.prompt(sid, T, "delegate first", { turnId: "turn_G" });
  const child = `sess_subagent_agent_early_${T.toString(36)}`;
  store.spawn(sid, child, T + 500, dir); // spawned 500 ms after the prompt
  store.checkpoint(sid, T + 2000, "Write", [written(path.join(dir, "mine.ts"), "m\n")], { messageId: p, turnId: "turn_G" });
  store.checkpoint(child, T + 1500, "Write", [written(path.join(dir, "agent.ts"), "a\n")]); // before the parent's first write
  store.answer(sid, T + 4000, p, "done", { turnId: "turn_G" });
  store.close();

  const recs = await appTurnRecords({ sid });
  assert.equal(recs.length, 1);
  const files = await buildTurnDiff("turn_G", { sid });
  assert.deepEqual(files.files.map((f) => base(f.path)).sort(), ["agent.ts", "mine.ts"]);
});

test("a delegation-only turn (no own checkpoint) is listed by its agent's files (T6)", async () => {
  const { store, T, sid, dir } = scene("the delegating task");
  const p = store.prompt(sid, T, "delegate it", { turnId: "turn_D" });
  const child = `sess_subagent_agent_late_${T.toString(36)}`;
  store.spawn(sid, child, T + 1000, dir);
  store.checkpoint(child, T + 2000, "Write", [written(path.join(dir, "agent.ts"), "a\n")]);
  store.answer(sid, T + 3000, p, "delegated", { turnId: "turn_D" });
  store.close();

  const recs = await appTurnRecords({ sid });
  assert.deepEqual(recs.map((r) => r.id), ["turn_D"], "the turn has no checkpoint of its own and is still derived");
  const list = await listTurns({ sid });
  const row = list.turns.find((t) => t.id === "turn_D");
  assert.ok(row, "the row is listed");
  assert.equal(row.fileCount, 1, "with the agent's file");
});

test("the list spans tasks and labels each row (T7)", async () => {
  await clearTurns();
  const store = createAppStore(fs.mkdtempSync(path.join(os.tmpdir(), "da-steers-store-")));
  Object.assign(process.env, store.env);
  const T = (clock += 300_000);
  const sidA = `sess_steers_a_${T.toString(36)}`;
  const sidB = `sess_steers_b_${T.toString(36)}`;
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "da-steers-work-a-"));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "da-steers-work-b-"));
  store.know(sidA, dirA);
  store.rename(sidA, "task A");
  store.know(sidB, dirB);
  store.rename(sidB, "bot mirror kotlin");
  const pa = store.prompt(sidA, T, "work in A", { turnId: "turn_TA" });
  store.checkpoint(sidA, T + 1000, "Write", [written(path.join(dirA, "a.ts"), "1\n")], { messageId: pa, turnId: "turn_TA" });
  store.answer(sidA, T + 2000, pa, "A done", { turnId: "turn_TA" });
  const pb = store.prompt(sidB, T + 5000, "work in B", { turnId: "turn_TB" });
  store.checkpoint(sidB, T + 6000, "Write", [written(path.join(dirB, "b.ts"), "1\n")], { messageId: pb, turnId: "turn_TB" });
  store.answer(sidB, T + 7000, pb, "B done", { turnId: "turn_TB" });
  store.close();

  const list = await listTurns({ sid: sidA });
  const ids = list.turns.map((t) => t.id);
  assert.ok(ids.includes("turn_TB"), `the other task's turn is listed (${ids.join(", ")})`);
  const rowB = list.turns.find((t) => t.id === "turn_TB");
  assert.equal(rowB.task, "bot mirror kotlin", "the row names its task");
  assert.equal(rowB.fileCount, 1);
  assert.equal(list.turns.find((t) => t.id === "turn_TA").task, "task A");
});

test("deleteTurn removes the whole steered turn, not a segment", async () => {
  await clearTurns();
  const { store, T, sid, dir } = scene();
  const p = store.prompt(sid, T, "to keep", { turnId: "turn_DL" });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: p, turnId: "turn_DL" });
  sendEvent({ type: "prompt", sid, cwd: dir, prompt: "to keep", at: iso(T) });
  await processInbox();
  store.steer(sid, T + 5000, "more", { turnId: "turn_DL" });
  store.checkpoint(sid, T + 6000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: p, turnId: "turn_DL" });
  sendEvent({ type: "stop", sid, cwd: dir, reply: "done", at: iso(T + 10_000) });
  await processInbox();
  store.close();

  const list = await listTurns({ sid });
  const row = list.turns.find((t) => String(t.prompt).includes("to keep"));
  assert.ok(row);
  process.env.ZCODE_SESSION_ID = sid;
  const del = await deleteTurn(row.id, {});
  process.env.ZCODE_SESSION_ID = "";
  assert.equal(del.ok, true);
  const after = await listTurns({ sid });
  assert.equal(after.turns.some((t) => String(t.prompt).includes("to keep")), false, "the whole turn is gone");
});

test("the Stop answer 'same' folds the NEXT turn's work into the stopped one", async () => {
  await clearTurns();
  const { store, T, sid, dir } = scene("stop task");
  const a = store.prompt(sid, T, "long job", { turnId: "turn_SA" });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: a, turnId: "turn_SA" });
  store.cancelled(sid, T + 2000, a, { turnId: "turn_SA" });
  const b = store.prompt(sid, T + 10_000, "continue", { turnId: "turn_SB" });
  store.checkpoint(sid, T + 11_000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: b, turnId: "turn_SB" });
  store.answer(sid, T + 12_000, b, "all done", { turnId: "turn_SB" });
  store.close();

  const list = await listTurns({ sid });
  const stopped = list.turns.find((t) => t.id === "turn_SA");
  assert.equal(stopped.needsStopDecision, true, "the panel asks on the stopped row");
  assert.equal(stopped.reply, "", "a cancelled turn has no final answer of its own");
  const res = await mergeTurns({ turn: "turn_SA", same: true });
  assert.equal(res.ok, true);
  const after = await listTurns({ sid });
  assert.equal(after.turns.some((t) => t.id === "turn_SB"), false, "the continuation is not a row of its own");
  const merged = after.turns.find((t) => t.id === "turn_SA");
  assert.equal(merged.reply, "all done");
  assert.equal(merged.fileCount, 2, "both files belong to the merged turn");
  assert.equal(merged.needsStopDecision, false, "answered: no more question");
  const d = await buildTurnDiff("turn_SA", { sid });
  assert.deepEqual(d.files.map((f) => base(f.path)).sort(), ["a.ts", "b.ts"]);
});
