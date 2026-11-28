// Unit tests for the persistent git cat-file batch manager. Same pattern as
// the rest of the suite: REAL git repos in tmp, no git mocks. These pin the
// four behaviors the panel depends on: hit/miss round-trips (incl. paths with
// spaces and newlines), pipelined order under 250 concurrent requests, oversize
// discard without desyncing the stream, and respawn after the process dies.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { catBatchShow, closeAllGitBatch } from "../diff-ask/server/git-batch.mjs";

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-batch-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "T");
  return dir;
}

function write(cwd, rel, content) {
  fs.writeFileSync(path.join(cwd, rel), content);
}

function commit(cwd, msg) {
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", msg);
}

after(() => closeAllGitBatch());

test("catBatchShow: hit, missing, spaces and newline in path, multibyte", () => {
  const dir = makeRepo();
  write(dir, "plain.txt", "hello\n");
  write(dir, "we ird.txt", "spaced\n");
  write(dir, "nl\nx.txt", "newline path\n");
  write(dir, "café.txt", "café ☕\n");
  commit(dir, "one");

  return (async () => {
    assert.equal(await catBatchShow("HEAD", "plain.txt", dir), "hello\n");
    assert.equal(await catBatchShow("HEAD", "we ird.txt", dir), "spaced\n");
    assert.equal(await catBatchShow("HEAD", "nl\nx.txt", dir), "newline path\n");
    assert.equal(await catBatchShow("HEAD", "café.txt", dir), "café ☕\n");
    assert.equal(await catBatchShow("HEAD", "nope.txt", dir), null);
  })();
});

test("catBatchShow: 250 pipelined requests keep their mapping", async () => {
  const dir = makeRepo();
  const N = 250;
  const contents = Array.from({ length: N }, (_, i) => `content ${i}\n`);
  for (let i = 0; i < N; i++) write(dir, `f${String(i).padStart(3, "0")}.txt`, contents[i]);
  commit(dir, "many");

  const reads = contents.map((_, i) =>
    catBatchShow("HEAD", `f${String(i).padStart(3, "0")}.txt`, dir),
  );
  const got = await Promise.all(reads);
  assert.deepEqual(got, contents);
});

test("catBatchShow: oversize blob is discarded without desyncing the stream", async () => {
  const dir = makeRepo();
  const big = "x".repeat(5_000_000) + "\n";
  write(dir, "big.bin", big);
  write(dir, "small.txt", "after big\n");
  commit(dir, "sizes");

  assert.equal(await catBatchShow("HEAD", "big.bin", dir), null);
  // The 5 MB body was consumed (not buffered): the NEXT reply must still be
  // the small file's content, not a fragment of the discarded blob.
  assert.equal(await catBatchShow("HEAD", "small.txt", dir), "after big\n");
});

test("catBatchShow: killed process fails pending reads, respawn works", async () => {
  const dir = makeRepo();
  write(dir, "a.txt", "one\n");
  write(dir, "b.txt", "two\n");
  commit(dir, "two");

  const p1 = catBatchShow("HEAD", "a.txt", dir);
  const p2 = catBatchShow("HEAD", "b.txt", dir);
  closeAllGitBatch(); // kill every live proc — both reads must fail honestly
  assert.equal(await p1, null);
  assert.equal(await p2, null);
  // The registry is empty now: the next request spawns a fresh process.
  assert.equal(await catBatchShow("HEAD", "a.txt", dir), "one\n");
});

test("catBatchShow: 10 repos beyond the LRU cap — no cross-talk, no hang", async () => {
  const dirs = Array.from({ length: 10 }, () => {
    const dir = makeRepo();
    write(dir, "only.txt", `repo ${dir.slice(-6)}\n`);
    commit(dir, "one");
    return dir;
  });
  const reads = dirs.map((dir) => catBatchShow("HEAD", "only.txt", dir));
  const got = await Promise.all(reads);
  for (let i = 0; i < dirs.length; i++) {
    assert.equal(got[i], `repo ${dirs[i].slice(-6)}\n`);
  }
});
