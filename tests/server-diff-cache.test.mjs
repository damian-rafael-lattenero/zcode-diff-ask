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

function untilPayload(pred, label, deadlineMs = 6000) {
  // Event-bound wait (the e2e's waitDisk pattern): poll the payload until the
  // pred holds — the fs event → dirty flag → rebuild chain completes at its
  // own pace; the deadline is a hard stop so a broken chain fails loudly.
  const started = Date.now();
  return new Promise((resolve) => {
    const tick = async () => {
      let v = null;
      try {
        v = await cachedWorkspaceDiff();
      } catch {}
      if (v && pred(v)) return resolve(true);
      if (Date.now() - started > deadlineMs) return resolve(false);
      setTimeout(tick, 100);
    };
    tick();
  });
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
  // The write's raw fs event invalidates the cache — wait for the REBUILD to
  // reflect it (the event lands in a later tick; never assume it already did).
  const rebuilt = await untilPayload((p) => p.files.some((f) => f.path === "b.py"), "write reflected");
  assert.equal(rebuilt, true);
});

test("cachedWorkspaceDiff: a CONTENT-ONLY edit (same status, same numstat) rebuilds", async () => {
  // The receipt of the e2e bug: the git signature (status + numstat) is blind
  // to a surgical edit that preserves line counts — a sig-keyed cache served
  // the pre-edit payload, the panel's revert base went stale, every next
  // revert conflicted. The EVENT-driven dirty flag must not share that blind
  // spot: the raw fs event invalidates, so the re-read serves fresh content.
  const dir = makeRepo();
  commitFile(dir, "a.py", "alpha beta gamma line\n", "base");
  fs.writeFileSync(path.join(dir, "a.py"), "alpha DELTA gamma line\n"); // still 1 line, still M
  await setActiveWorkspace(dir);

  const before = await cachedWorkspaceDiff();
  assert.equal(before.files[0].after, "alpha DELTA gamma line\n");

  fs.writeFileSync(path.join(dir, "a.py"), "alpha BETA gamma line\n"); // same length, same counts
  const after = await untilPayload((p) => p.files[0].after === "alpha BETA gamma line\n", "content edit reflected");
  assert.equal(after, true);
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
