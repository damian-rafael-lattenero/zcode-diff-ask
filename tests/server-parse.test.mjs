import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePorcelainZ, parsePorcelainV2Z, splitPatch } from "../diff-ask/server/server.mjs";

test("parsePorcelainZ: M/A/D/?? and renames with NUL origin", () => {
  const out = [
    " M mod.py",
    "A  added.py",
    "D  gone.py",
    "?? new.py",
    "R  renamed.txt",
    "origin.txt",
  ].join("\0") + "\0";
  const files = parsePorcelainZ(out);
  assert.deepEqual(files.map((f) => f.status), ["M", "A", "D", "?", "R"]);
  assert.equal(files[4].oldPath, "origin.txt");
});

test("splitPatch: splits per file and keys by new path (b/)", () => {
  const patch = [
    "diff --git a/one.py b/one.py",
    "--- a/one.py",
    "+++ b/one.py",
    "@@ -1 +1 @@",
    "-a",
    "+b",
    "diff --git a/two.py b/two.py",
    "--- a/two.py",
    "+++ b/two.py",
    "@@ -1 +1 @@",
    "-c",
    "+d",
  ].join("\n");
  const map = splitPatch(patch);
  assert.deepEqual([...map.keys()], ["one.py", "two.py"]);
  assert.ok(map.get("two.py").startsWith("diff --git a/two.py"));
  assert.ok(!map.get("one.py").includes("two.py"));
});

test("splitPatch: fallback to the 'diff --git' path with no +++ b/", () => {
  const patch = "diff --git a/x b/no_header\n@@ -1 +1 @@\n-a\n+b";
  const map = splitPatch(patch);
  assert.deepEqual([...map.keys()], ["no_header"]);
});

test("parsePorcelainV2Z: branch headers, 1/2/u/? records, rename orig, '.' normalization", () => {
  // Shapes probed live 2026-11-28: NUL-terminated records; `2` renames carry
  // the orig as the NEXT NUL token; '.' means "unchanged" in v2 (v1: ' ').
  const out = [
    "# branch.oid 233b13fe9f10a600d1d4328b6984d6b83bf98abb",
    "# branch.head master",
    "# branch.upstream origin/master",
    "# branch.ab +2 -1",
    "1 A. N... 000000 100644 100644 0000000000000000000000000000000000000000 19d9cc8584ac2c7dcf57d2680375e80f099dcd staged.txt",
    "1 .M N... 100644 100644 100644 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 path with spaces.txt",
    "2 R. N... 100644 100644 100644 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 R100 renamed.txt",
    "a.txt",
    "? untracked.txt",
    "u UU N... 100644 100644 100644 100644 3333333333333333333333333333333333333333 4444444444444444444444444444444444444444 5555555555555555555555555555555555555555 conflicted.txt",
  ].join("\0") + "\0";
  const { files, upstream, ahead, behind } = parsePorcelainV2Z(out);
  assert.equal(upstream, "origin/master");
  assert.equal(ahead, 2);
  assert.equal(behind, 1);
  assert.deepEqual(files.map((f) => f.status), ["A", "M", "R", "?", "U"]);
  assert.deepEqual(files.map((f) => f.path), ["staged.txt", "path with spaces.txt", "renamed.txt", "untracked.txt", "conflicted.txt"]);
  assert.equal(files[2].oldPath, "a.txt");
});

test("parsePorcelainV2Z: staged rename + worktree edit keeps v1 parity (RM → M)", () => {
  const out = [
    "# branch.oid 233b13fe9f10a600d1d4328b6984d6b83bf98abb",
    "# branch.head master",
    "2 RM N... 100644 100644 100644 1111111111111111111111111111111111111111 2222222222222222222222222222222222222222 R100 renamed.txt",
    "a.txt",
  ].join("\0") + "\0";
  const { files } = parsePorcelainV2Z(out);
  assert.deepEqual(files.map((f) => f.status), ["M"]);
  assert.equal(files[0].oldPath, "a.txt");
});

test("parsePorcelainV2Z: detached HEAD — no upstream/ab headers, still parses", () => {
  const out = [
    "# branch.oid 233b13fe9f10a600d1d4328b6984d6b83bf98abb",
    "# branch.head (detached)",
    "1 .M N... 100644 100644 100644 111 222 333 mod.txt",
  ].join("\0") + "\0";
  const { files, upstream, ahead, behind } = parsePorcelainV2Z(out);
  assert.equal(upstream, null);
  assert.equal(ahead, null);
  assert.equal(behind, null);
  assert.deepEqual(files.map((f) => f.status), ["M"]);
});
