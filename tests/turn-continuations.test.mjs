// Laws of the owner's turn boundaries (0.25.0): atomic app turns chain into
// ONE turn until the owner cuts them apart — an answer to the panel's
// question, or a manual "New turn" press (a cut time). Pure: records,
// decisions, cuts and the epoch in; records out — no fs, no clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyTurnDecisions } from "../diff-ask/server/turn-continuations.mjs";

const MIN = 60_000;
const T0 = Date.UTC(2026, 0, 1, 0, 0);
const rec = (id, atMin, extra = {}) => ({
  id,
  sid: "s1",
  startedAt: new Date(T0 + atMin * MIN).toISOString(),
  stoppedAt: new Date(T0 + (atMin + 1) * MIN).toISOString(),
  reply: `${id} answer`,
  cancelled: false,
  ...extra,
});
const A = rec("A", 0);
const B = rec("B", 10, { cancelled: true });
const C = rec("C", 20, { reply: "C answer" });
const decision = (turnId, same, atMs = 1) => ({ sid: "s1", turnId, same, atMs });
const cut = (atMin, sid = "s1") => ({ sid, atMs: T0 + atMin * MIN });

test("K1 CONTINUE: from the epoch on, undecided turns chain into one turn", () => {
  const { records, hidden } = applyTurnDecisions([C, A, B], { joinFromMs: 0 });
  assert.deepEqual(hidden.sort(), ["B", "C"]);
  assert.equal(records.length, 1);
  const a = records[0];
  assert.equal(a.id, "A", "the chain stays on its root");
  assert.equal(a.startedAt, A.startedAt, "the chain opens at the first prompt");
  assert.equal(a.reply, "C answer", "the chain's final answer is the last member's");
  assert.equal(a.stoppedAt, C.stoppedAt, "the span grows to the last member");
  assert.equal(a.cancelled, false, "the last member's cancelled marker wins");
  assert.deepEqual(a.memberKeys, ["A", "B", "C"]);
  assert.equal(a.lastStartedAt, C.startedAt, "the pending boundary is after the LAST member");
});

test("K2 NEW: a split decision cuts exactly the next turn; later boundaries continue", () => {
  const { records, hidden } = applyTurnDecisions([A, B, C], {
    joinFromMs: 0,
    decisions: [decision("A", false)],
  });
  assert.deepEqual(hidden, ["C"]);
  assert.deepEqual(records.map((r) => r.id), ["A", "B"]);
  assert.equal(records[0].stoppedAt, A.stoppedAt, "A keeps its own span");
  assert.equal(records[1].reply, "C answer", "B←C still continues by default");
  assert.deepEqual(records[1].memberKeys, ["B", "C"]);
});

test("K3 SAME: an explicit 'same' joins and silences, even before the epoch", () => {
  const { records, hidden } = applyTurnDecisions([A, B, C], {
    joinFromMs: Infinity,
    decisions: [decision("A", true)],
  });
  assert.deepEqual(hidden, ["B"]);
  assert.deepEqual(records.map((r) => r.id), ["A", "C"]);
  assert.equal(records[0].reply, "B answer");
  assert.deepEqual(records[0].memberKeys, ["A", "B"]);
});

test("K4 CUT: a press between two starts splits that boundary, like 'new'", () => {
  const between = applyTurnDecisions([A, B, C], { joinFromMs: 0, cuts: [cut(15)] });
  assert.deepEqual(between.hidden, ["B"]);
  assert.deepEqual(between.records.map((r) => r.id), ["A", "C"]);
  assert.equal(between.records[0].reply, "B answer", "everything before the cut stays together");
  assert.equal(between.records[1].reply, "C answer", "the cut opens a new turn at C");

  const afterAll = applyTurnDecisions([A, B, C], { joinFromMs: 0, cuts: [cut(25)] });
  assert.deepEqual(afterAll.hidden.sort(), ["B", "C"]);
  assert.equal(afterAll.records.length, 1, "a cut after every start closes the turn, it does not split history");

  const midRun = applyTurnDecisions([A, B, C], { joinFromMs: 0, cuts: [cut(10.5)] });
  assert.deepEqual(midRun.hidden, ["B"]);
  assert.deepEqual(midRun.records.map((r) => r.id), ["A", "C"], "a press during B keeps B whole in the previous turn");
});

test("K5 LATEST: the later of a decision and a cut wins the boundary", () => {
  const cutAt = T0 + 5 * MIN; // between A (0) and B (10)
  const laterSame = applyTurnDecisions([A, B], {
    joinFromMs: 0,
    cuts: [{ sid: "s1", atMs: cutAt }],
    decisions: [{ ...decision("A", true, cutAt + 1000) }],
  });
  assert.deepEqual(laterSame.records.map((r) => r.id), ["A"], "same recorded after the cut joins");

  const laterCut = applyTurnDecisions([A, B], {
    joinFromMs: 0,
    cuts: [{ sid: "s1", atMs: cutAt }],
    decisions: [{ ...decision("A", true, cutAt - 1000) }],
  });
  assert.deepEqual(laterCut.records.map((r) => r.id), ["A", "B"], "same before the cut is overruled");
});

test("K6 LEGACY: no epoch → no default join; a pending 'same' links when it lands", () => {
  const { records, hidden } = applyTurnDecisions([A, B, C], { joinFromMs: Infinity });
  assert.deepEqual(hidden, []);
  assert.deepEqual(records.map((r) => r.id).sort(), ["A", "B", "C"]);
  assert.equal(records.find((r) => r.id === "A").stoppedAt, A.stoppedAt);
  assert.deepEqual(records.find((r) => r.id === "B").memberKeys, ["B"]);

  const now = applyTurnDecisions([A], { joinFromMs: Infinity, decisions: [decision("A", true)] });
  assert.deepEqual(now.records.map((r) => r.id), ["A"], "no next turn yet: nothing folds");
  const later = applyTurnDecisions([A, B], { joinFromMs: Infinity, decisions: [decision("A", true)] });
  assert.deepEqual(later.records.map((r) => r.id), ["A"], "the same answer folds it when it lands");
  assert.equal(later.records[0].reply, "B answer");
});

test("K7 SAFE: other sessions and unknown turns are ignored; chains never cross sessions", () => {
  const D = { ...rec("D", 10, { reply: "D answer" }), sid: "s2" };
  const { records } = applyTurnDecisions([A, B, D], {
    joinFromMs: 0,
    decisions: [decision("missing", true), { ...decision("A", false), sid: "other" }],
    cuts: [cut(5, "other")],
  });
  assert.deepEqual(records.map((r) => `${r.sid}:${r.id}`).sort(), ["s1:A", "s2:D"]);
  assert.deepEqual(records.find((r) => r.id === "A").memberKeys, ["A", "B"]);
  assert.deepEqual(records.find((r) => r.id === "D").memberKeys, ["D"]);
});
