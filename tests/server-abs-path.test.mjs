// The copy button's truth (0.18.0): every file entry the panel receives must
// carry its REAL absolute path. Tested where it is computed — a real temp git
// repo, the real buildDiff — plus the pure rule for the entries that know it
// from their source (`_src.abs`: turns, outside-git files, app checkpoints).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { absPathOf, buildDiff } from "../diff-ask/server/server.mjs";

test("absPathOf: the source's own absolute path, else the workspace join", () => {
  // turn files / outside-git / app checkpoints know their abs
  assert.equal(absPathOf({ path: "label/src/a.kt", _src: { abs: "/r/src/a.kt" } }), "/r/src/a.kt");
  // workspace files are relative to the payload's workspace
  assert.equal(absPathOf({ path: "src/a.kt" }, "/w"), path.join("/w", "src/a.kt"));
  // already absolute
  assert.equal(absPathOf({ path: "/abs/a.kt" }), "/abs/a.kt");
  // nothing to join: empty, never a fabricated path
  assert.equal(absPathOf({ path: "src/a.kt" }), "");
  assert.equal(absPathOf({}), "");
});

test("buildDiff: every file on the wire carries absPath = workspace + its path", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "da-abs-"));
  const git = (...args) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", ...args], { cwd: root, stdio: "pipe" });
  git("init", "-q");
  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "tracked.kt"), "val a = 1\n");
  git("add", ".");
  git("commit", "-qm", "init");
  // one modified tracked file + one untracked file
  fs.writeFileSync(path.join(root, "src", "tracked.kt"), "val a = 2\n");
  fs.writeFileSync(path.join(root, "src", "new.kt"), "val b = 1\n");

  const payload = await buildDiff({ workspace: root });
  assert.equal(payload.workspace, root);
  const paths = payload.files.map((f) => f.path).sort();
  assert.deepEqual(paths, ["src/new.kt", "src/tracked.kt"]);
  for (const f of payload.files) {
    assert.equal(f.absPath, path.join(root, f.path), `${f.path} carries its real absolute path`);
    assert.equal(fs.existsSync(f.absPath), true, "and the path exists on disk");
  }
});
