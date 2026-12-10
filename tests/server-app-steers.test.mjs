// A mid-turn steer is NOT a turn (0.24.0). ZCode keeps the SAME turn running
// when the user steers — soft ("⏳ Soft steer") or hard ("⚡ Cut and continue")
// — and every checkpoint it produces still carries the opening message's
// turnId. These tests run the REAL edges (node:sqlite + artifacts + the tap)
// against a fake of the app's store.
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
//   T8 CONTINUE   — an undecided boundary continues: a new prompt's files and
//                   answer join the open turn, and its row asks "same or new?".
//   T9 CUT        — a "new" answer, or the fixed button, cuts the new start out.
//   T10 RUNNING   — the running turn is the live row, never a folded member:
//                   the previous turn stays listed while the new prompt runs.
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
// Default-continuation is ON for every fake turn (the epoch predates them);
// the pure laws own the legacy pre-epoch path.
fs.writeFileSync(
  path.join(STATE, "turn-decisions.json"),
  JSON.stringify({ v: 2, joinFromMs: 0, decisions: [], cuts: [] }),
);

const server = await import("../diff-ask/server/server.mjs");
const { processInbox, listTurns, buildTurnDiff, deleteTurn, clearTurns, mergeTurns, startNewTurn, turnStatus } = server;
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

test("each conversation lists ONLY its own turns (T7, 0.27.0)", async () => {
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

  const listA = await listTurns({ sid: sidA });
  const idsA = listA.turns.map((t) => t.id);
  assert.deepEqual(idsA, ["turn_TA"], `only A's turn is A's list (${idsA.join(", ")})`);
  assert.equal(listA.turns[0].task, "task A", "the row names its task");
  assert.equal(listA.turns[0].fileCount, 1);

  const listB = await listTurns({ sid: sidB });
  const idsB = listB.turns.map((t) => t.id);
  assert.deepEqual(idsB, ["turn_TB"], `only B's turn is B's list (${idsB.join(", ")})`);
  assert.equal(listB.turns[0].task, "bot mirror kotlin", "the row names its task");
  assert.equal(listB.turns[0].fileCount, 1);

  // Another conversation's turn is not readable, deletable or mergeable from here.
  assert.equal((await buildTurnDiff("turn_TB", { sid: sidA })).error, "unknown_turn",
    "A cannot open B's turn");
  process.env.ZCODE_SESSION_ID = sidA;
  try {
    assert.equal((await deleteTurn("turn_TB", {})).error, "unknown_turn", "A cannot delete B's turn");
    assert.equal((await mergeTurns({ turn: "turn_TB", same: true })).error, "unknown_turn",
      "A cannot answer B's turn question");
  } finally {
    process.env.ZCODE_SESSION_ID = "";
  }
  assert.equal((await listTurns({ sid: sidB })).turns.length, 1, "B's turn survived A's attempts");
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

// The panel's answers carry the task's session in the real app; direct calls
// in tests need the same sticky sid for the live-turn exclusion to match.
async function answerAs(sid, turn, same) {
  process.env.ZCODE_SESSION_ID = sid;
  try {
    return await mergeTurns({ turn, same });
  } finally {
    process.env.ZCODE_SESSION_ID = "";
  }
}

test("a new prompt continues the open turn by default; 'same' silences, the next start asks again", async () => {
  await clearTurns();
  const { store, T, sid, dir } = scene("continue task");
  const a = store.prompt(sid, T, "first", { turnId: "turn_CA" });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: a, turnId: "turn_CA" });
  store.answer(sid, T + 2000, a, "A done", { turnId: "turn_CA" });
  const b = store.prompt(sid, T + 10_000, "continue", { turnId: "turn_CB" });
  store.checkpoint(sid, T + 11_000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: b, turnId: "turn_CB" });
  store.answer(sid, T + 12_000, b, "B done", { turnId: "turn_CB" });

  const list = await listTurns({ sid });
  assert.equal(list.turns.length, 1, "the two prompts are one turn");
  const open = list.turns[0];
  assert.equal(open.id, "turn_CA", "the row keeps the first prompt");
  assert.equal(open.reply, "B done", "the continuation's answer is the turn's final one");
  assert.equal(open.fileCount, 2, "both prompts' files belong to the turn");
  assert.equal(open.needsTurnDecision, true, "the new start asks 'same or new?'");
  const st = await turnStatus({ sid });
  assert.equal(st.ask?.turn, "turn_CA", "the banner asks about the open turn");
  assert.equal(st.ask?.at, new Date(T + 10_000).toISOString(), "it names the newest start");
  assert.equal(st.ask?.running, false);
  assert.equal(st.newTurnAt, null, "no cut is waiting");
  const d = await buildTurnDiff("turn_CA", { sid });
  assert.deepEqual(d.files.map((f) => base(f.path)).sort(), ["a.ts", "b.ts"]);
  const viaMember = await buildTurnDiff("turn_CB", { sid });
  assert.equal(viaMember.turn.id, "turn_CA", "a folded member's turnId resolves to its chain");

  assert.equal((await answerAs(sid, "turn_CA", true)).ok, true);
  const answered = await listTurns({ sid });
  assert.equal(answered.turns.length, 1);
  assert.equal(answered.turns[0].needsTurnDecision, false, "answered: no more question");
  const settled = await turnStatus({ sid });
  assert.equal(settled.ask, null, "answered: the banner is clear");

  const c = store.prompt(sid, T + 20_000, "third", { turnId: "turn_CC" });
  store.checkpoint(sid, T + 21_000, "Write", [written(path.join(dir, "c.ts"), "3\n")], { messageId: c, turnId: "turn_CC" });
  store.answer(sid, T + 22_000, c, "C done", { turnId: "turn_CC" });
  store.close();

  const again = await listTurns({ sid });
  assert.equal(again.turns.length, 1, "the chain keeps growing");
  assert.equal(again.turns[0].fileCount, 3);
  assert.equal(again.turns[0].needsTurnDecision, true, "the next new prompt asks again");
  const askedAgain = await turnStatus({ sid });
  assert.equal(askedAgain.ask?.turn, "turn_CA");
  assert.equal(askedAgain.ask?.at, new Date(T + 20_000).toISOString());
});

test("a 'new' answer cuts the newest new start out of the open turn", async () => {
  await clearTurns();
  const { store, T, sid, dir } = scene("split task");
  const a = store.prompt(sid, T, "A", { turnId: "turn_NA" });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: a, turnId: "turn_NA" });
  store.answer(sid, T + 2000, a, "A done", { turnId: "turn_NA" });
  const b = store.prompt(sid, T + 10_000, "B", { turnId: "turn_NB" });
  store.checkpoint(sid, T + 11_000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: b, turnId: "turn_NB" });
  store.answer(sid, T + 12_000, b, "B done", { turnId: "turn_NB" });
  const c = store.prompt(sid, T + 20_000, "C", { turnId: "turn_NC" });
  store.checkpoint(sid, T + 21_000, "Write", [written(path.join(dir, "c.ts"), "3\n")], { messageId: c, turnId: "turn_NC" });
  store.answer(sid, T + 22_000, c, "C done", { turnId: "turn_NC" });
  store.close();

  const list = await listTurns({ sid });
  assert.equal(list.turns.length, 1);
  assert.equal(list.turns[0].fileCount, 3);

  const res = await answerAs(sid, "turn_NA", false);
  assert.equal(res.ok, true);
  assert.equal(res.boundary, "turn_NB", "the question is about the newest boundary B|C");

  const after = await listTurns({ sid });
  assert.equal(after.turns.length, 2, "C is cut out");
  const ab = after.turns.find((t) => t.id === "turn_NA");
  const cRow = after.turns.find((t) => t.id === "turn_NC");
  assert.equal(ab.fileCount, 2, "A and B stay one turn");
  assert.equal(ab.reply, "B done");
  assert.equal(cRow.fileCount, 1, "C's work stands alone");
  assert.equal(cRow.reply, "C done");
  assert.equal(cRow.needsTurnDecision, false, "C has no new start yet");
});

test("the fixed 'New turn' button cuts at the press instant", async () => {
  await clearTurns();
  const { store, T, sid, dir } = scene("button task");
  const a = store.prompt(sid, T, "before", { turnId: "turn_BA" });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: a, turnId: "turn_BA" });
  store.answer(sid, T + 2000, a, "A done", { turnId: "turn_BA" });
  const b = store.prompt(sid, T + 10_000, "after", { turnId: "turn_BB" });
  store.checkpoint(sid, T + 11_000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: b, turnId: "turn_BB" });
  store.answer(sid, T + 12_000, b, "B done", { turnId: "turn_BB" });
  store.close();

  const res = await startNewTurn({ sid, atMs: T + 5_000 }); // between A and B
  assert.equal(res.ok, true);
  const list = await listTurns({ sid });
  assert.deepEqual(list.turns.map((t) => t.id), ["turn_BB", "turn_BA"]);
  assert.equal(list.turns.find((t) => t.id === "turn_BA").fileCount, 1);
  assert.equal(list.turns.find((t) => t.id === "turn_BB").fileCount, 1);
  assert.equal(list.turns.some((t) => t.needsTurnDecision), false, "the cut closes the question");
  const st = await turnStatus({ sid });
  assert.equal(st.ask, null, "the cut closes the question");
  assert.equal(st.newTurnAt, null, "the cut already has its new turn (B started after it)");

  const d = await buildTurnDiff("turn_BA", { sid });
  assert.deepEqual(d.files.map((f) => base(f.path)), ["a.ts"], "the previous turn keeps only its own work");
});

test("a cut after every start waits visibly for the next prompt, then clears", async () => {
  await clearTurns();
  const { store, T, sid, dir } = scene("marker task");
  const a = store.prompt(sid, T, "before", { turnId: "turn_MA" });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: a, turnId: "turn_MA" });
  store.answer(sid, T + 2000, a, "A done", { turnId: "turn_MA" });

  const res = await startNewTurn({ sid, atMs: T + 3_000 }); // after A's start
  assert.equal(res.ok, true);
  const waiting = await turnStatus({ sid });
  assert.equal(waiting.ask, null, "the cut closes the question");
  assert.equal(waiting.newTurnAt, iso(T + 3_000), "the banner says a new turn started");
  assert.equal((await listTurns({ sid })).turns.length, 1, "no new row exists until its first prompt");

  const b = store.prompt(sid, T + 10_000, "after", { turnId: "turn_MB" });
  store.checkpoint(sid, T + 11_000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: b, turnId: "turn_MB" });
  store.answer(sid, T + 12_000, b, "B done", { turnId: "turn_MB" });
  store.close();

  const started = await turnStatus({ sid });
  assert.equal(started.newTurnAt, null, "the new turn started: the marker clears");
  assert.equal(started.ask, null, "B is the new turn's first prompt: nothing to ask");
  const rows = await listTurns({ sid });
  assert.deepEqual(rows.turns.map((t) => t.id), ["turn_MB", "turn_MA"], "B is its own turn after the cut");
});

test("the running turn is the live row; the open turn under it stays listed and asks", async () => {
  await clearTurns();
  const { store, T, sid, dir } = scene("live boundary");
  const a = store.prompt(sid, T, "done work", { turnId: "turn_LA" });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: a, turnId: "turn_LA" });
  store.answer(sid, T + 2000, a, "A done", { turnId: "turn_LA" });
  const b = store.prompt(sid, T + 10_000, "new prompt", { turnId: "turn_LB" });
  store.checkpoint(sid, T + 15_000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: b, turnId: "turn_LB" });
  sendEvent({ type: "prompt", sid, cwd: dir, prompt: "new prompt", at: iso(T + 10_000) });
  await processInbox();

  const list = await listTurns({ sid });
  assert.equal(list.turns[0].isLive, true, "the running prompt is the live row");
  const open = list.turns.find((t) => t.id === "turn_LA");
  assert.ok(open, "the previous turn stays listed while the new prompt runs");
  assert.equal(open.fileCount, 1, "the running turn's file is not folded into it");
  assert.equal(open.needsTurnDecision, true, "the live prompt asks 'same or new?'");
  const liveStatus = await turnStatus({ sid });
  assert.equal(liveStatus.ask?.turn, "turn_LA", "the banner names the open turn");
  assert.equal(liveStatus.ask?.running, true, "the question is about the running prompt");
  assert.equal(liveStatus.ask?.at, iso(T + 10_000), "it names the live start");

  // Finish the live turn: it joins the open turn by default.
  store.answer(sid, T + 20_000, b, "B done", { turnId: "turn_LB" });
  sendEvent({ type: "stop", sid, cwd: dir, reply: "B done", at: iso(T + 20_000) });
  await processInbox();
  store.close();

  const joined = await listTurns({ sid });
  assert.equal(joined.turns.length, 1, "one open turn after the prompt lands");
  assert.equal(joined.turns[0].id, "turn_LA");
  assert.equal(joined.turns[0].fileCount, 2, "the new prompt's file joins the turn");
  assert.equal(joined.turns[0].reply, "B done");
  assert.equal(joined.turns[0].needsTurnDecision, true, "the boundary still waits for the answer");
  const joinedStatus = await turnStatus({ sid });
  assert.equal(joinedStatus.ask?.turn, "turn_LA");
  assert.equal(joinedStatus.ask?.running, false, "the prompt landed: the boundary is internal now");

  assert.equal((await answerAs(sid, "turn_LA", true)).ok, true);
  const answered = await listTurns({ sid });
  assert.equal(answered.turns[0].needsTurnDecision, false);
  const clearStatus = await turnStatus({ sid });
  assert.equal(clearStatus.ask, null);
});
