// tests/hl-patch.test.mjs — the PURE half of patch-only coloring (0.23.0).
//
// The law under test: rows of one hunk tokenize per side in document order
// (context belongs to both), a gap in pierre's unified index starts a new
// tokenization run, and a tokenizer that cannot answer (grammar/theme not
// ready) leaves the rows unpainted instead of memoizing a failure.

import test from "node:test";
import assert from "node:assert/strict";
import { hunkGroups, patchTokenRows } from "../diff-ask/ui/src/hl-patch.js";

const row = (type, index, text) => ({ type, index, text });
/** A tokenizer that echoes each line as its own token, tagging the call. */
const echo = () => {
  const calls = [];
  const tokenize = (lines) => {
    calls.push(lines);
    return lines.map((l) => [{ content: l }]);
  };
  return { calls, tokenize };
};

test("hunkGroups: consecutive indexes stay together, a gap splits", () => {
  const rows = [row("context", 0, "a"), row("change-addition", 1, "b"), row("context", 9, "c")];
  assert.deepEqual(hunkGroups(rows), [[0, 1], [2]]);
});

test("hunkGroups: a missing index is not a boundary (no evidence)", () => {
  const rows = [row("context", NaN, "a"), row("context", NaN, "b")];
  assert.deepEqual(hunkGroups(rows), [[0, 1]]);
});

test("patchTokenRows: each side tokenizes its own lines, context belongs to both", () => {
  const rows = [
    row("context", 0, "keep"),
    row("change-deletion", 1, "old"),
    row("change-addition", 2, "new"),
  ];
  const { calls, tokenize } = echo();
  const toks = patchTokenRows(rows, tokenize);
  assert.deepEqual(calls, [["keep", "old"], ["keep", "new"]], "before, then after");
  assert.equal(toks.get(0)[0].content, "keep");
  assert.equal(toks.get(1)[0].content, "old");
  assert.equal(toks.get(2)[0].content, "new");
});

test("patchTokenRows: a new hunk is a new tokenization run", () => {
  const rows = [
    row("context", 0, "a"),
    row("change-addition", 1, "b"),
    row("context", 20, "c"), // gap: collapsed lines are unknown
  ];
  const { calls, tokenize } = echo();
  const toks = patchTokenRows(rows, tokenize);
  // The lone context row of the second hunk belongs to both sides, so it is
  // tokenized twice — the after pass is the one that paints it.
  assert.deepEqual(calls, [["a"], ["a", "b"], ["c"], ["c"]]);
  assert.equal(toks.get(1)[0].content, "b");
  assert.equal(toks.get(2)[0].content, "c");
});

test("patchTokenRows: a pure addition owns no before side", () => {
  const rows = [row("change-addition", 0, "one"), row("change-addition", 1, "two")];
  const { calls, tokenize } = echo();
  const toks = patchTokenRows(rows, tokenize);
  assert.deepEqual(calls, [["one", "two"]], "one run, the after side only");
  assert.deepEqual([...toks.keys()], [0, 1]);
});

test("patchTokenRows: a tokenizer with no answer leaves rows unpainted", () => {
  const rows = [row("context", 0, "a"), row("change-addition", 1, "b")];
  const toks = patchTokenRows(rows, () => null);
  assert.equal(toks.size, 0, "nothing remembered → the next pass retries");
});

test("patchTokenRows: a short answer paints only the rows it covers", () => {
  const rows = [row("context", 0, "a"), row("context", 1, "b")];
  const toks = patchTokenRows(rows, (lines) => [[{ content: lines[0] }]]);
  assert.equal(toks.get(0)[0].content, "a");
  assert.equal(toks.has(1), false);
});
