// Unit laws of the turn split (0.23.2) — tests/turn-split.test.mjs.
// The core is pure: marks and inputs are values, the clock never enters.
// One law per test, named after the law it pins (see turn-split.mjs's header).
import { test } from "node:test";
import assert from "node:assert/strict";
import { splitTurnAtInputs } from "../diff-ask/server/turn-split.mjs";

const T0 = Date.parse("2026-12-08T20:20:00.000Z");
const mark = (offset) => ({ ms: T0 + offset });
const input = (n, offset, turnId = "turn_A") => ({
  messageId: `msg_${n}`,
  turnId,
  atMs: T0 + offset,
});

test("S1 partition: every checkpoint lands in exactly one segment", () => {
  const marks = [mark(1000), mark(5000), mark(9000), mark(20_000)];
  const segs = splitTurnAtInputs(marks, [input(1, 0), input(2, 10_000), input(3, 30_000)]);
  assert.equal(
    segs.reduce((n, s) => n + s.count, 0),
    marks.length,
    "no mark is lost or duplicated",
  );
  assert.deepEqual(segs.map((s) => s.count), [3, 1, 0]);
});

test("S2 order: segments ascend and never overlap (half-open windows)", () => {
  const segs = splitTurnAtInputs(
    [mark(1000), mark(7000), mark(12_000)],
    [input(1, 0), input(2, 6000), input(3, 9000)],
  );
  for (let i = 1; i < segs.length; i++) {
    assert.ok(segs[i].fromMs >= segs[i - 1].fromMs, `segment ${i} starts after the previous`);
    assert.ok(segs[i].fromMs >= segs[i - 1].toMs, `segment ${i} does not overlap the previous`);
  }
});

test("S3 owner: segment 0 is the opener and takes marks older than it", () => {
  // A checkpoint stamped before the opener's message row still belongs to the
  // prompt that caused it, never to the first steer.
  const segs = splitTurnAtInputs([mark(-2000), mark(3000), mark(11_000)], [input(1, 0), input(2, 10_000)]);
  assert.equal(segs[0].input.messageId, "msg_1");
  assert.equal(segs[0].fromMs, T0 - 2000);
  assert.equal(segs[0].toMs, T0 + 3000);
  assert.equal(segs[0].count, 2);
});

test("S4 edge: a checkpoint stamped exactly at a boundary is the NEW input's work", () => {
  const segs = splitTurnAtInputs([mark(10_000)], [input(1, 0), input(2, 10_000)]);
  assert.equal(segs[0].count, 0, "the pre-steer segment wrote nothing");
  assert.equal(segs[1].count, 1, "the mark at the boundary belongs to the steer");
  assert.equal(segs[1].fromMs, T0 + 10_000);
});

test("S5 total: no input → one segment; no checkpoint → one zero-width segment per input", () => {
  assert.deepEqual(splitTurnAtInputs([mark(1000), mark(2000)], []), [
    { index: 0, input: null, fromMs: T0 + 1000, toMs: T0 + 2000, count: 2 },
  ]);
  const empty = splitTurnAtInputs([], [input(1, 0), input(2, 4000)]);
  assert.deepEqual(
    empty.map((s) => [s.index, s.fromMs, s.toMs, s.count]),
    [
      [0, T0, T0, 0],
      [1, T0 + 4000, T0 + 4000, 0],
    ],
  );
});

test("S6 idempotent: re-splitting a segment with its own input returns it", () => {
  const first = splitTurnAtInputs([mark(1000), mark(7000), mark(12_000)], [input(1, 0), input(2, 6000)]);
  for (const seg of first) {
    const again = splitTurnAtInputs([{ ms: seg.fromMs }, { ms: seg.toMs }], [seg.input]);
    assert.equal(again.length, 1);
    assert.equal(again[0].index, 0);
    assert.equal(again[0].input, seg.input);
    assert.equal(again[0].fromMs, seg.fromMs);
    assert.equal(again[0].toMs, seg.toMs);
  }
});

test("inputs arrive in any order and are sorted by time (deterministically)", () => {
  const a = input(2, 6000);
  const b = input(1, 0);
  const c = input(3, 9000);
  const segs = splitTurnAtInputs([mark(1000), mark(7000), mark(12_000)], [a, c, b]);
  assert.deepEqual(segs.map((s) => s.input.messageId), ["msg_1", "msg_2", "msg_3"]);
});
