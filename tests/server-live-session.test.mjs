// The ended-conversation fallback (0.27.2): a panel surface can outlive its
// conversation (the host keeps stamping the surface's old session id), and
// the Turns tab then showed only that stopped task's history — the live turn
// of the workspace in front of the user was never in the list. The server now
// follows the workspace's NEWEST live conversation when the caller's own has
// no open turn, and claims it for the server life so every later read and
// tool answers for what is on screen. A host conversation that IS running is
// never moved; a specific turn id stays in its own session.

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STATE = fs.mkdtempSync(path.join(os.tmpdir(), "da-live-session-"));
process.env.ZCODE_DIFF_ASK_STATE = STATE;
process.env.ZCODE_DIFF_ASK_APP_DB = path.join(STATE, "no-app-db.sqlite");
process.env.ZCODE_SESSION_ID = "";

const server = await import("../diff-ask/server/server.mjs");
const {
  setActiveWorkspace, processInbox, whoAmI, listTurns, turnStatus, buildTurnDiff,
  liveTurnFor, liveTurnsFor, noteRequestMeta, resetRequestMetaForTests,
  resetOpenTurnsForTests, resetClaimedSessionForTests,
} = server;

const INBOX = path.join(STATE, "turn-events.jsonl");
const T0 = Date.now() - 10 * 60 * 1000;

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-live-ws-"));
  execFileSync("git", ["-C", dir, "init", "-q", "-b", "main"]);
  return dir;
}
function sendEvent(ev) {
  fs.appendFileSync(INBOX, `${JSON.stringify(ev)}\n`);
}
function prompt(sid, cwd, text, atMs) {
  sendEvent({ type: "prompt", sid, cwd, prompt: text, at: new Date(atMs).toISOString() });
}
function stop(sid, cwd, atMs) {
  sendEvent({ type: "stop", sid, cwd, reply: "done", at: new Date(atMs).toISOString() });
}
function resetAll() {
  resetRequestMetaForTests();
  resetOpenTurnsForTests();
  resetClaimedSessionForTests();
}

// --- the pure law: newest-first, only top-level lanes of THIS workspace -----
test("liveTurnsFor: newest first, this workspace, top-level sessions only", () => {
  const WS = "/tmp/ws-one";
  const lane = (sid, cwd, startMs, promptText = "p") => [sid, { sid, cwd, prompt: promptText, startMs }];
  assert.deepEqual(liveTurnsFor(new Map(), WS), [], "no lanes");
  const lanes = new Map([lane("sA", WS, T0), lane("sB", WS, T0 + 1_000)]);
  assert.deepEqual(
    liveTurnsFor(lanes, WS),
    [
      { sessionId: "sB", prompt: "p", startedAt: new Date(T0 + 1_000).toISOString() },
      { sessionId: "sA", prompt: "p", startedAt: new Date(T0).toISOString() },
    ],
    "newest first",
  );
  assert.equal(liveTurnFor(lanes, WS).sessionId, "sB", "the newest live conversation is the one followed");
  assert.deepEqual(liveTurnsFor(new Map([lane("sA", "/tmp/other", T0)]), WS), [], "another workspace");
  assert.deepEqual(liveTurnsFor(new Map([lane("sess_subagent_x", WS, T0)]), WS), [], "subagents never qualify");
  assert.deepEqual(liveTurnsFor(new Map([lane("sess_workflow_y", WS, T0)]), WS), [], "workflows never qualify");
});

// --- the fallback end to end ------------------------------------------------
test("an ended binding follows the newest live conversation and pins it", async () => {
  resetAll();
  await processInbox(); // cold offset at the empty inbox

  // setActiveWorkspace realpaths its input (macOS /var → /private/var):
  // the lane cwds must speak the same canonical form.
  const WS = fs.realpathSync(makeRepo());
  await setActiveWorkspace(WS);

  // The panel's host stamps a STOPPED conversation (the stale surface).
  noteRequestMeta({ "com.zcode/request-context": { session_id: "sDead" } });

  // Two tasks run in this workspace; the newest prompt is the one in front.
  prompt("sOlder", WS, "an older live task", T0);
  prompt("sLive", WS, "the live work", T0 + 1_000);
  await processInbox();

  const who = whoAmI();
  assert.equal(who.hostSessionId, "sDead", "the host's stamp is reported, not hidden");
  assert.equal(who.sessionId, "sLive", "turn reads follow the newest live conversation");
  assert.equal(who.claimedSessionId, "sLive", "the handshake claims it for the server life");
  assert.equal(who.followedLive, true, "the substitution is visible");
  assert.equal(who.live?.sessionId, "sLive");
  assert.deepEqual(
    (who.liveConversations ?? []).map((c) => c.sessionId),
    ["sLive", "sOlder"],
    "both live conversations are named, newest first",
  );

  const list = await listTurns();
  assert.equal(list.count, 1, "the live turn is present in the Turns tab");
  assert.equal(list.turns[0].isLive, true);
  assert.equal(list.turns[0].prompt, "the live work");
  assert.equal(list.sessionFilter, "sLive");

  // The panel asks with its OWN (dead) sid in the URI: conversation-scoped
  // reads resolve it the same way, so the list/banner/latest are not lost.
  const scopedList = await listTurns({ sid: "sDead" });
  assert.equal(scopedList.count, 1, "an explicit dead sid still follows the claimed conversation");
  const status = await turnStatus({ sid: "sDead" });
  assert.equal(status.sid, "sLive");
  const latest = await buildTurnDiff("latest", { sid: "sDead" });
  assert.equal(latest.turn?.isLive, true, "'latest' is the live turn, not the dead task's last one");
  assert.equal(latest.turn?.prompt, "the live work");

  // A later handshake follows a prompt that started AFTER the claim (the one
  // just typed): reopening the panel lands on the conversation in front.
  prompt("sNewer", WS, "the one just typed", T0 + 2_000);
  await processInbox();
  const moved = whoAmI();
  assert.equal(moved.sessionId, "sNewer", "a newer live prompt moves the claim");
  assert.equal(moved.claimedSessionId, "sNewer");

  // Close every lane: the claim keeps the panel on ITS conversation (history),
  // instead of jumping to whichever task runs next.
  stop("sLive", WS, T0 + 10_000);
  stop("sOlder", WS, T0 + 11_000);
  stop("sNewer", WS, T0 + 12_000);
  await processInbox();
  const after = whoAmI();
  assert.equal(after.sessionId, "sNewer", "the claim pins the conversation after its turn ends");
  assert.equal(after.claimedSessionId, "sNewer");
  assert.equal(after.liveConversations.length, 0);
  const mine = await listTurns();
  assert.equal(mine.count, 1, "the panel shows its own conversation's saved turn");
});

// --- a live host conversation is never moved -------------------------------
test("a host stamp whose conversation IS running is never re-scoped", async () => {
  resetAll();
  await processInbox();
  const WS = fs.realpathSync(makeRepo());
  await setActiveWorkspace(WS);

  noteRequestMeta({ "com.zcode/request-context": { session_id: "sMine" } });
  prompt("sMine", WS, "my running task", T0);
  prompt("sOther", WS, "a newer sibling task", T0 + 1_000);
  await processInbox();

  const who = whoAmI();
  assert.equal(who.sessionId, "sMine", "the running host conversation stays the served one");
  assert.equal(who.claimedSessionId, null, "no claim is recorded when the host is right");
  assert.equal(who.followedLive, false);
  assert.equal(who.live?.sessionId, "sOther", "the newer live sibling is still named for a pick");

  stop("sMine", WS, T0 + 5_000);
  stop("sOther", WS, T0 + 6_000);
  await processInbox();
});

// --- history is never crossed ----------------------------------------------
test("a SPECIFIC turn id keeps its own session (history is not re-scoped)", async () => {
  resetAll();
  await processInbox();
  const WS = fs.realpathSync(makeRepo());
  await setActiveWorkspace(WS);

  // One closed turn of sHist, then a live turn of sLive.
  prompt("sHist", WS, "an old turn", T0);
  await processInbox();
  stop("sHist", WS, T0 + 1_000);
  await processInbox();
  prompt("sLive", WS, "current", T0 + 2_000);
  await processInbox();

  noteRequestMeta({ "com.zcode/request-context": { session_id: "sDead" } });
  // The old record, read from the store: a conversation-scoped LIST for sDead
  // would follow the newest live conversation, so the history row is
  // addressed by its id, the way the panel's turn view does.
  const dir = path.join(STATE, "turns2");
  const hist = fs.readdirSync(dir)
    .filter((n) => n.endsWith(".json"))
    .map((n) => JSON.parse(fs.readFileSync(path.join(dir, n), "utf8")))
    .find((r) => r.sid === "sHist");
  assert.ok(hist, "the old conversation's record is on disk");
  // Reading the OLD turn's diff through sDead must NOT resolve to the live
  // conversation (that would answer unknown_turn or the wrong files).
  const old = await buildTurnDiff(hist.id, { sid: "sDead" });
  assert.equal(old.error, "unknown_turn", "a specific foreign id stays foreign");

  stop("sLive", WS, T0 + 3_000);
  await processInbox();
});
