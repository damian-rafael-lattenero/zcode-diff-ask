// The turn list joins the app's own store (0.19.0). The tap only records turns
// that fired the prompt hook; the fork skips it for background-task
// notifications, subagent responses and other model-only inputs, so those
// turns were invisible (report 04/12: the qwen_index task's last turn was
// missing). These tests prove the derivation: a turn with checkpoints but NO
// tap event appears, with its prompt and its files, and can be deleted.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppStore, written } from "./lib/app-store-fixture.mjs";

const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "da-state-appturns-"));
process.env.ZCODE_DIFF_ASK_STATE = STATE;
process.env.ZCODE_SESSION_ID = "";
process.env.ZCODE_DIFF_ASK_APP_DB = path.join(STATE, "no-app-db.sqlite"); // until a test installs a store

const server = await import("../diff-ask/server/server.mjs");
const { processInbox, listTurns, buildTurnDiff, deleteTurn } = server;
const { appTurnRecords } = await import("../diff-ask/server/app-store.mjs");

const INBOX = path.join(STATE, "turn-events.jsonl");
const iso = (ms) => new Date(ms).toISOString();
const sendEvent = (ev) => fs.appendFileSync(INBOX, `${JSON.stringify(ev)}\n`);

let clock = Date.now() - 60 * 60_000;
function scene() {
  const store = createAppStore(fs.mkdtempSync(path.join(os.tmpdir(), "da-appturns-store-")));
  Object.assign(process.env, store.env);
  const T = (clock += 300_000);
  const sid = `sess_appturns_${T.toString(36)}`;
  store.know(sid, "/tmp/proj");
  return { store, T, sid };
}

test("appTurnRecords: turns come from the checkpoints, prompt from the message store", async () => {
  const { store, T, sid } = scene();
  const msg = store.prompt(sid, T, "Expose /rag/answer as a rag_answer tool");
  store.answer(sid, T + 1000, msg, "Done: the tool is exposed.");
  store.checkpoint(sid, T + 2000, "Write", [written("src/a.kt", "val a = 1\n")], { messageId: msg, turnId: "turn_A" });
  store.checkpoint(sid, T + 3000, "Edit", [written("src/b.kt", "val b = 2\n")], { messageId: msg, turnId: "turn_A" });
  store.close();

  const recs = await appTurnRecords({ sid });
  assert.equal(recs.length, 1);
  const t = recs[0];
  assert.equal(t.id, "turn_A");
  assert.equal(t.sid, sid);
  assert.equal(t.workspace, "/tmp/proj");
  assert.equal(t.prompt, "Expose /rag/answer as a rag_answer tool");
  assert.equal(t.reply, "Done: the tool is exposed.");
  assert.equal(t.startedAt, iso(T), "the window starts at the PROMPT (an agent spawned before the first write counts)");
  assert.equal(t.stoppedAt, iso(T + 3000), "and ends at the turn's last message/checkpoint");
  assert.equal(t.source, "app");
});

test("appTurnRecords: an unknown session or one with no checkpoints answers null", async () => {
  const { store, sid } = scene();
  store.close();
  assert.equal(await appTurnRecords({ sid: "sess_ghost" }), null, "the app does not know it");
  const { store: empty, sid: sid2 } = scene();
  empty.close();
  assert.equal(await appTurnRecords({ sid: sid2 }), null, "no checkpoints, no derivation");
});

test("listTurns: a turn with NO tap event appears (the reported bug)", async () => {
  const { store, T, sid } = scene();
  // Turn 1 was typed: prompt + stop land in the tap.
  sendEvent({ type: "prompt", sid, cwd: "/tmp/proj", prompt: "typed turn", at: iso(T) });
  await processInbox();
  store.checkpoint(sid, T + 1000, "Write", [written("a.kt", "1\n")], { turnId: "turn_typed" });
  sendEvent({ type: "stop", sid, cwd: "/tmp/proj", reply: "ok", at: iso(T + 2000) });
  await processInbox();
  // Turn 2 was driven by a model-only input: checkpoints, NO tap events.
  const msg = store.prompt(sid, T + 10_000, "The user hasn't heard from you in a while");
  store.checkpoint(sid, T + 11_000, "Write", [written("b.kt", "2\n")], { messageId: msg, turnId: "turn_silent" });
  store.close();

  const list = await listTurns({ sid });
  const ids = list.turns.map((t) => t.id);
  assert.ok(ids.includes("turn_silent"), `the silent turn is listed (${ids.join(", ")})`);
  const silent = list.turns.find((t) => t.id === "turn_silent");
  assert.equal(silent.prompt, "The user hasn't heard from you in a while");
  assert.equal(silent.fileCount, 1, "with the files its checkpoints carry");
  // The typed turn keeps its TAP identity (id + prompt), not a derived duplicate.
  assert.equal(list.turns.filter((t) => String(t.prompt).includes("typed turn")).length, 1);
  assert.equal(ids.filter((id) => id === "turn_silent").length, 1, "no duplicate rows");
});

test("buildTurnDiff: the derived turn opens with its files", async () => {
  const { store, T, sid } = scene();
  const msg = store.prompt(sid, T, "silent work");
  store.checkpoint(sid, T + 1000, "Write", [written("src/x.kt", "val x = 1\n")], { messageId: msg, turnId: "turn_silent" });
  store.close();
  const payload = await buildTurnDiff("turn_silent", { sid });
  assert.equal(payload.error, undefined, payload.message ?? "");
  assert.equal(payload.mode, "turn");
  assert.ok(payload.files.length >= 1, `files: ${JSON.stringify(payload.files.map((f) => f.path))}`);
});

test("deleteTurn: a derived turn is tombstoned and does not come back", async () => {
  const { store, T, sid } = scene();
  const msg = store.prompt(sid, T, "to delete");
  store.checkpoint(sid, T + 1000, "Write", [written("gone.kt", "1\n")], { messageId: msg, turnId: "turn_gone" });
  store.close();
  assert.ok((await listTurns({ sid })).turns.some((t) => t.id === "turn_gone"));
  // delete_turn carries no sid: the server resolves the task from the session
  // env, exactly as the app's request context does.
  process.env.ZCODE_SESSION_ID = sid;
  const del = await deleteTurn("turn_gone", {});
  process.env.ZCODE_SESSION_ID = "";
  assert.equal(del.ok, true);
  const after = await listTurns({ sid });
  assert.ok(!after.turns.some((t) => t.id === "turn_gone"), "the tombstone holds on re-read");
});
