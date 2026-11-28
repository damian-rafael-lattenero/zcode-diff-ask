// Unit tests for the workspace-diff payload cache. The seam is the panel's
// diff://workspace read: an unchanged tree must serve the SAME payload object
// (no re-run of the enrich pipeline), a change must rebuild, and errors must
// never be cached. Real tmp repos, no git mocks — same pattern as the suite.

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  cachedWorkspaceDiff,
  setActiveWorkspace,
  buildDiff,
} from "../diff-ask/server/server.mjs";
import { closeAllGitBatch } from "../diff-ask/server/git-batch.mjs";

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" });
}

function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "da-cache-"));
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "T");
  return dir;
}

function commitFile(cwd, rel, content, msg) {
  fs.writeFileSync(path.join(cwd, rel), content);
  git(cwd, "add", rel);
  git(cwd, "commit", "-qm", msg);
}

after(async () => {
  await setActiveWorkspace(os.tmpdir());
  closeAllGitBatch();
});

test("cachedWorkspaceDiff: unchanged tree → same payload object; a write rebuilds", async () => {
  const dir = makeRepo();
  commitFile(dir, "a.py", "v1\n", "base");
  await setActiveWorkspace(dir);

  const first = await cachedWorkspaceDiff();
  const second = await cachedWorkspaceDiff();
  assert.equal(second, first); // identity: served from the cache, not rebuilt

  fs.writeFileSync(path.join(dir, "b.py"), "untracked\n");
  const third = await cachedWorkspaceDiff();
  assert.notEqual(third, first); // signature changed → rebuilt
  assert.ok(third.files.some((f) => f.path === "b.py"));
  assert.equal(third.dirty, true);
});

test("cachedWorkspaceDiff: the cache keys by workspace — switching rebuilds", async () => {
  const dirA = makeRepo();
  commitFile(dirA, "a.py", "A\n", "base");
  const dirB = makeRepo();
  commitFile(dirB, "base.py", "B\n", "base");
  fs.writeFileSync(path.join(dirB, "b.py"), "uncommitted\n"); // dirty: shows in the diff

  await setActiveWorkspace(dirA);
  const a1 = await cachedWorkspaceDiff();
  assert.equal(a1.workspace, fs.realpathSync(dirA)); // the server realpaths the workspace

  await setActiveWorkspace(dirB);
  const b1 = await cachedWorkspaceDiff();
  assert.equal(b1.workspace, fs.realpathSync(dirB));
  assert.notEqual(b1, a1); // a different workspace is a different payload
  assert.ok(b1.files.some((f) => f.path === "b.py"));
});

test("cachedWorkspaceDiff: a not-a-repo error is never cached", async () => {
  // setActiveWorkspace refuses non-repos, so the error path here is a valid
  // workspace that STOPS being one (the resilience suite's pattern).
  const dir = makeRepo();
  await setActiveWorkspace(dir);
  fs.rmSync(path.join(dir, ".git"), { recursive: true });
  const e1 = await cachedWorkspaceDiff();
  assert.equal(e1.error, "not_a_repo");
  // A second read rebuilds (retries git) instead of serving the cached error.
  const e2 = await cachedWorkspaceDiff();
  assert.equal(e2.error, "not_a_repo");
  assert.notEqual(e1, e2);
});
