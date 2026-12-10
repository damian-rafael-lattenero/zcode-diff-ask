// Laws of the Stop question's fold (0.24.0): the owner answers "same turn" and
// the session's NEXT turn becomes part of the answered one. Pure: records and
// decisions in, records out — no fs, no clock.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyStopDecisions } from "../diff-ask/server/turn-continuations.mjs";

const rec = (id, atMin, extra = {}) => ({
  id,
  sid: "s1",
  startedAt: new Date(Date.UTC(2026, 0, 1, 0, atMin)).toISOString(),
  stoppedAt: new Date(Date.UTC(2026, 0, 1, 0, atMin + 1)).toISOString(),
  reply: `${id} answer`,
  cancelled: false,
  ...extra,
});
const A = rec("A", 0);
const B = rec("B", 10, { cancelled: true });
const C = rec("C", 20, { reply: "C answer" });

test("K1 NEXT: a 'same' decision folds the immediately next turn into the base", () => {
  const { records, hidden } = applyStopDecisions([C, A, B], [{ sid: "s1", turnId: "A", same: true, atMs: 1 }]);
  assert.deepEqual(hidden, ["B"]);
  assert.equal(records.length, 2);
  const a = records.find((r) => r.id === "A");
  assert.equal(a.reply, "B answer", "the continuation's answer is the turn's final one");
  assert.equal(a.stoppedAt, B.stoppedAt, "the span grows to the continuation");
  assert.equal(a.cancelled, true, "a stop in the continuation is the turn's last state");
  assert.equal(records.find((r) => r.id === "C").reply, "C answer", "K1: only the NEXT turn folds");
});

test("K2 TRANSITIVE: A←B and B←C keep one record, with C's answer and span", () => {
  const { records, hidden } = applyStopDecisions(
    [A, B, C],
    [
      { sid: "s1", turnId: "A", same: true, atMs: 1 },
      { sid: "s1", turnId: "B", same: true, atMs: 2 },
    ],
  );
  assert.deepEqual(hidden.sort(), ["B", "C"]);
  assert.equal(records.length, 1);
  assert.equal(records[0].id, "A", "the chain stays on its ROOT");
  assert.equal(records[0].reply, "C answer");
  assert.equal(records[0].stoppedAt, C.stoppedAt);
});

test("K3 NEW: a 'new turn' answer hides nothing and changes nothing", () => {
  const { records, hidden } = applyStopDecisions([A, B], [{ sid: "s1", turnId: "A", same: false, atMs: 1 }]);
  assert.deepEqual(hidden, []);
  assert.deepEqual(records.map((r) => r.id).sort(), ["A", "B"]);
  assert.equal(records.find((r) => r.id === "A").stoppedAt, A.stoppedAt);
});

test("K4 IDENTITY: no decision → every record untouched", () => {
  const { records, hidden } = applyStopDecisions([A, B, C], []);
  assert.deepEqual(hidden, []);
  assert.deepEqual(records.map((r) => r.id).sort(), ["A", "B", "C"]);
  assert.deepEqual(records.find((r) => r.id === "B"), B);
});

test("K5 SAFE: a decision for a missing turn, or another session, is ignored", () => {
  const { records, hidden } = applyStopDecisions(
    [A, B],
    [
      { sid: "s1", turnId: "not-a-turn", same: true, atMs: 1 },
      { sid: "other", turnId: "A", same: true, atMs: 2 },
    ],
  );
  assert.deepEqual(hidden, []);
  assert.equal(records.length, 2);
});

test("the pending answer links the turn that appears later", () => {
  const now = applyStopDecisions([A], [{ sid: "s1", turnId: "A", same: true, atMs: 1 }]);
  assert.deepEqual(now.records.map((r) => r.id), ["A"], "no next turn yet: nothing folds");
  const later = applyStopDecisions([A, B], [{ sid: "s1", turnId: "A", same: true, atMs: 1 }]);
  assert.deepEqual(later.records.map((r) => r.id), ["A"], "the same decision folds it when it lands");
  assert.equal(later.records[0].reply, "B answer");
});
