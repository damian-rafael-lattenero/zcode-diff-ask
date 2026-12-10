// The OPEN turn keeps its work on screen while a new prompt runs (0.27.1).
//
// The reported bug: writing a new prompt blanked the Turns view — `latest`
// rendered only the NEW prompt's window, so every file the turn had written
// vanished until the prompt landed and folded back. The design (0.25.0) says
// the next prompt CONTINUES the open turn by default and the row asks "same
// turn or a new one?"; the view must obey the same law: `latest` is the CHAIN
// the running prompt belongs to, and only an explicit "new" answer (or the
// fixed button's cut) splits the prompt out into its own view.
//
// Laws (real edges: node:sqlite fake app store + artifacts + the inbox):
//   L1 STAYS   — while the new prompt runs, `latest` shows the open turn's
//                files AND the new prompt's writes, under the turn's opener.
//   L2 ASKS    — the banner names the open turn and the new start, running.
//   L3 NEW     — answering "new" cuts the live prompt into its own view.
//   L4 CUT     — the fixed "New turn" button cuts the same way.
//   L5 SAME    — answering "same" keeps the union and silences the question.
//   L6 FIRST   — a session's first prompt has no chain to continue.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppStore, written } from "./lib/app-store-fixture.mjs";

const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "da-state-live-chain-"));
process.env.ZCODE_DIFF_ASK_STATE = STATE;
process.env.ZCODE_SESSION_ID = "";
process.env.ZCODE_DIFF_ASK_APP_DB = path.join(STATE, "no-app-db.sqlite"); // until a test installs a store
// Default-continuation is ON: the boundary the tests exercise is undecided.
fs.writeFileSync(
  path.join(STATE, "turn-decisions.json"),
  JSON.stringify({ v: 2, joinFromMs: 0, decisions: [], cuts: [] }),
);

const server = await import("../diff-ask/server/server.mjs");
const { processInbox, listTurns, buildTurnDiff, mergeTurns, startNewTurn, turnStatus, clearTurns } = server;

const INBOX = path.join(STATE, "turn-events.jsonl");
const iso = (ms) => new Date(ms).toISOString();
const sendEvent = (ev) => fs.appendFileSync(INBOX, `${JSON.stringify(ev)}\n`);
const base = (p) => path.basename(p);

// The live window closes at Date.now(), so the fixtures live in the PAST:
// the open prompt started a minute ago, the turn before it ten minutes ago.
function scene(title = null) {
  const store = createAppStore(fs.mkdtempSync(path.join(os.tmpdir(), "da-live-chain-store-")));
  Object.assign(process.env, store.env);
  const now = Date.now();
  const T = now - 10 * 60_000; // the open turn's opener
  const T2 = now - 60_000; // the new prompt's start (the live lane)
  const sid = `sess_live_chain_${now.toString(36)}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-live-chain-work-"));
  store.know(sid, dir);
  if (title) store.rename(sid, title);
  return { store, now, T, T2, sid, dir };
}

// Turn A: a real finished turn with one file.
function turnA({ store, T, sid, dir }, turnId = "turn_LCA") {
  const a = store.prompt(sid, T, "done work", { turnId });
  store.checkpoint(sid, T + 1000, "Write", [written(path.join(dir, "a.ts"), "1\n")], { messageId: a, turnId });
  store.answer(sid, T + 2000, a, "A done", { turnId });
  return a;
}

// Turn B: the new prompt, running, with its own write INSIDE the live window.
function liveB({ store, T2, sid, dir }, turnId = "turn_LCB") {
  const b = store.prompt(sid, T2, "new prompt", { turnId });
  store.checkpoint(sid, T2 + 5000, "Write", [written(path.join(dir, "b.ts"), "2\n")], { messageId: b, turnId });
  sendEvent({ type: "prompt", sid, cwd: dir, prompt: "new prompt", at: iso(T2) });
  return b;
}

async function answerAs(sid, turn, same) {
  process.env.ZCODE_SESSION_ID = sid;
  try {
    return await mergeTurns({ turn, same });
  } finally {
    process.env.ZCODE_SESSION_ID = "";
  }
}

test("L1/L2: a new prompt keeps the open turn on screen and asks 'same or new?'", async () => {
  await clearTurns();
  const s = scene("live chain task");
  turnA(s);
  liveB(s);
  await processInbox();

  const d = await buildTurnDiff("latest", { sid: s.sid });
  assert.deepEqual(d.files.map((f) => base(f.path)).sort(), ["a.ts", "b.ts"],
    "the open turn's work stays on screen — the live prompt's write joins it (default: continue)");
  assert.equal(d.turn.isLive, true);
  assert.equal(d.turn.prompt, "done work", "the view keeps the turn's opener, not the newest prompt's text");
  assert.equal(d.turn.at, iso(s.T), "and the turn's own start");
  assert.equal(d.error, undefined);

  const st = await turnStatus({ sid: s.sid });
  assert.equal(st.ask?.turn, "turn_LCA", "the banner asks about the open turn");
  assert.equal(st.ask?.at, iso(s.T2), "it names the new prompt's start");
  assert.equal(st.ask?.running, true, "the new prompt is still running");

  const list = await listTurns({ sid: s.sid });
  assert.equal(list.turns[0].isLive, true);
  const open = list.turns.find((t) => t.id === "turn_LCA");
  assert.ok(open, "the open turn stays listed while the new prompt runs");
  assert.equal(open.fileCount, 1, "the running prompt's write is not folded into the listed record yet");
  assert.equal(open.needsTurnDecision, true);
});

test("L3: answering 'new' cuts the live prompt into its own view", async () => {
  await clearTurns();
  const s = scene("live chain split");
  turnA(s);
  liveB(s);
  await processInbox();

  assert.equal((await answerAs(s.sid, "turn_LCA", false)).ok, true);
  const d = await buildTurnDiff("latest", { sid: s.sid });
  assert.deepEqual(d.files.map((f) => base(f.path)), ["b.ts"], "the new turn starts at the new prompt");
  assert.equal(d.turn.prompt, "new prompt", "its own opener");
  assert.equal(d.turn.at, iso(s.T2));
  const st = await turnStatus({ sid: s.sid });
  assert.equal(st.ask, null, "answered: the question is gone");
});

test("L4: the 'New turn' button cuts the live prompt the same way", async () => {
  await clearTurns();
  const s = scene("live chain cut");
  turnA(s);
  liveB(s);
  await processInbox();

  assert.equal((await startNewTurn({ sid: s.sid, atMs: s.T2 - 500 })).ok, true);
  const d = await buildTurnDiff("latest", { sid: s.sid });
  assert.deepEqual(d.files.map((f) => base(f.path)), ["b.ts"], "the committed cut splits the prompt out");
  const st = await turnStatus({ sid: s.sid });
  assert.equal(st.ask, null, "the cut closes the question before the prompt starts");
});

test("L5: answering 'same' keeps the union and silences the question", async () => {
  await clearTurns();
  const s = scene("live chain same");
  turnA(s);
  liveB(s);
  await processInbox();

  assert.equal((await answerAs(s.sid, "turn_LCA", true)).ok, true);
  const d = await buildTurnDiff("latest", { sid: s.sid });
  assert.deepEqual(d.files.map((f) => base(f.path)).sort(), ["a.ts", "b.ts"], "the union survives the answer");
  const st = await turnStatus({ sid: s.sid });
  assert.equal(st.ask, null, "the answer silences the question");
});

test("L6: a session's first prompt is its own turn", async () => {
  await clearTurns();
  const s = scene("live chain first");
  liveB(s);
  await processInbox();

  const d = await buildTurnDiff("latest", { sid: s.sid });
  assert.deepEqual(d.files.map((f) => base(f.path)), ["b.ts"], "nothing to continue: the prompt's own window");
  assert.equal(d.turn.prompt, "new prompt");
  assert.equal(d.turn.at, iso(s.T2));
  const st = await turnStatus({ sid: s.sid });
  assert.equal(st.ask, null, "no boundary exists yet: nothing to ask");
});
