#!/usr/bin/env node
// diff-ask MCP server — stdio, Node stdlib only.
//
// Serves:
//   ui://diff-ask/panel.html        → the Diff Ask panel (built by ui/build.mjs)
//   diff://workspace                → live JSON diff of the session workspace
//                                     (git diff HEAD + untracked; the payload
//                                     also carries upstream/ahead/behind for
//                                     the panel's header chips)
//   turn://list                     → recorded turns (each prompt = one
//                                     snapshot of the workspace; persistent index)
//   diff://turn/<id|latest>         → diff of the turn (snapshot N vs snapshot N+1;
//                                     the last one, against the LIVE working tree)
//   diff://commit/<hash>            → diff of that commit vs its first parent
//   log://commits?skip=&q=          → commit list (paginated) / search
//
// Reactive updates: on resources/subscribe we fs.watch the worktree (plus .git)
// and, when the git signature actually changes (status + numstat + HEAD +
// upstream), push notifications/resources/updated. No polling anywhere.

import { spawn } from "node:child_process";
import net from "node:net";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";
import zlib from "node:zlib";
import { foldTurnEvent, reopenWindows, sliceByWindow, TURN_OPEN_MAX_MS, PROMPT_MAX, REPLY_MAX, TURN_LANES_CAP } from "./turn-fold.mjs";
import { appTurnFiles, appTurnRecords, appTurnRecordsAll, artifactsRoot } from "./app-store.mjs";
import { applyTurnDecisions } from "./turn-continuations.mjs";
import { catBatchShow } from "./git-batch.mjs";
import { createReviewStore, reviewSigOf, statSig } from "./review-store.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.join(HERE, "..");
const PANEL_URI = "ui://diff-ask/panel.html";
const DIFF_URI = "diff://workspace";
const WORKSPACE = process.env.ZCODE_WORKSPACE_ROOT || process.cwd();
// ACTIVE workspace: starts at the session's, but the panel can change it
// (set_workspace) to diff another folder on disk. The whole server reads from
// here — builders, reactive signature and watchers included.
let activeWorkspace = WORKSPACE;
const MAX_PATCH_BYTES = 1_500_000;
// Files with before+after <= this travel with FULL content in the JSON
// (the panel diffs locally and expands context without the network); bigger → -U10 patch.
const CONTENT_LIMIT = 300_000;
// Mega commits (upstream-sync merges with thousands of files): with no caps,
// enriching before/after cost 2 git-shows PER file SERIALLY — a 5103-file
// merge meant ~10k spawns and a panel hung for minutes. With these: content
// only for the first N files (bounded pool), the rest rides the patch map
// (ONE capped-output git diff), and the file list is pruned in the payload.
const MAX_CONTENT_FILES = 250;
const MAX_LIST_FILES = 600;
const ENRICH_CONCURRENCY = 12;
// Cap on captured git stdout (a mega-merge `git diff` can dump tens of MB —
// buffering it all is pointless: the patch budget prunes it anyway).
const GIT_OUT_CAP = 4_000_000;
// Every git read is bounded (audit wave 5): an index lock or a filesystem
// stall must fail the read, never hang the MCP tool call.
const GIT_TIMEOUT_MS = 30_000;
// The turn-path git reads share a bounded pool (audit wave 5): serial issue
// made an N-commit turn cost N× the latency.
const TURN_GIT_POOL = 4;
// Exported for the unit tests (tests/server-mega-commit.test.mjs).
export {
  MAX_CONTENT_FILES, MAX_LIST_FILES, ENRICH_CONCURRENCY, GIT_OUT_CAP,
};
// Canonical git empty tree — the "parent" of a root commit, so that
// `git diff <empty> <root>` lists the whole commit with no special case.
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
// Log format: full hash, short hash, subject, author, relative date.
const LOG_FMT = "%H%x1f%h%x1f%s%x1f%an%x1f%ar";

let serverInfo = { name: "diff-ask", version: "0.1.0" };
try {
  const manifest = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_ROOT, ".zcode-plugin", "plugin.json"), "utf8"),
  );
  serverInfo = { name: manifest.name, version: manifest.version };
} catch {
  /* fall back to the constants above */
}

// Non-blocking stderr logging (see the WriteStreams above): a client that
// stops draining stderr must never freeze the server either.
const log = (...a) => writeStderr(`[diff-ask] ${a.join(" ")}\n`);

// ---------------------------------------------------------------- git

export function runGit(args, { cwd = activeWorkspace, expectDiffExit = false, maxOut = Infinity, timeoutMs = GIT_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    // --no-optional-locks on EVERY call (all call sites are reads): the
    // default `git status`/`git diff` refreshes the index and takes
    // .git/index.lock — mid-turn that fights the agent's own git for the
    // lock and stalls the panel (the "gets slower the busier the turn" feel).
    const p = spawn("git", ["-C", cwd, "--no-optional-locks", ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    let capped = false;
    let timedOut = false;
    // Bounded (audit wave 5): a git stuck on an index lock or a filesystem
    // stall used to hang the whole MCP tool call — the timeout kills it and
    // the caller sees an honest failure instead of a dead panel.
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          p.kill("SIGKILL");
        }, timeoutMs)
      : null;
    timer?.unref?.();
    p.stdout.on("data", (d) => {
      if (capped) return; // already killed: don't keep buffering past the cap
      out += d;
      if (out.length > maxOut) {
        capped = true;
        p.kill();
      }
    });
    p.stderr.on("data", (d) => (err += d));
    p.on("error", () => {
      if (timer) clearTimeout(timer);
      resolve({ ok: false, out: "", err: "git binary not found" });
    });
    p.on("close", (code) => {
      if (timer) clearTimeout(timer);
      // capped: we killed it on purpose — the captured output is still valid.
      const ok = !timedOut && (capped || code === 0 || (expectDiffExit && code === 1));
      const reason = timedOut ? `${err} (timeout ${timeoutMs} ms)`.trim() : err;
      resolve({ ok, out, err: reason, capped, timedOut });
    });
  });
}

// Bounded-concurrency map over a list: at most `limit` fn() calls in flight
// (worker pool, not chunked batches — a slow item doesn't stall its chunk
// neighbours). The shared `next` cursor is safe: check+increment has no await
// between them, so it's atomic in the event loop.
export async function mapPool(items, limit, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, () =>
    (async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i], i);
      }
    })(),
  );
  await Promise.all(workers);
}

export function parsePorcelainZ(out) {
  // `git status --porcelain=v1 -z`: NUL-separated records; rename/copy
  // records are followed by an extra NUL-separated origin path.
  const toks = out.split("\0").filter((t) => t !== "");
  const files = [];
  for (let i = 0; i < toks.length; i++) {
    const rec = toks[i];
    const xy = rec.slice(0, 2);
    const p = rec.slice(3);
    // XY: staged+worktree codes. Untracked is '??'; otherwise prefer the
    // worktree letter. Kept single-letter so the panel can chip it.
    const status = xy === "??" ? "?" : xy[1] !== " " ? xy[1] : xy[0];
    // -z rename/copy records are `XY NEW\0ORIG` — new path comes first.
    const entry = { status, path: p };
    if (xy[0] === "R" || xy[0] === "C") {
      entry.oldPath = toks[++i] ?? p;
    }
    files.push(entry);
  }
  return files;
}

// `git status --porcelain=v2 --branch -z` (probed live 2026-11-28): every
// record is NUL-terminated, including the `# branch.*` headers. Record types:
// `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`, `2 ... <X><score> <path>` +
// NUL + `<orig>` (the orig is the NEXT NUL token, no tab), `u ... <path>`,
// `? <path>` (untracked). v2 uses '.' for "unchanged" where v1 uses ' ' —
// the status letter prefers the worktree letter, skipping '.' records.
export function parsePorcelainV2Z(out) {
  const toks = out.split("\0");
  if (toks.length && toks[toks.length - 1] === "") toks.pop(); // trailing NUL
  const files = [];
  let upstream = null;
  let ahead = null;
  let behind = null;
  for (let i = 0; i < toks.length; i++) {
    const rec = toks[i];
    if (rec.startsWith("# branch.upstream ")) upstream = rec.slice(18);
    else if (rec.startsWith("# branch.ab ")) {
      const m = rec.match(/^# branch\.ab \+(\d+) -(\d+)$/);
      if (m) {
        ahead = Number(m[1]);
        behind = Number(m[2]);
      }
    } else if (rec.startsWith("? ")) {
      files.push({ status: "?", path: rec.slice(2) });
    } else if (rec.startsWith("1 ") || rec.startsWith("2 ") || rec.startsWith("u ")) {
      const fixed = rec[0] === "1" ? 8 : rec[0] === "2" ? 9 : 10; // fields before the path
      const t = rec.split(" ");
      if (t.length < fixed + 1) continue; // malformed record — skip, never guess
      const xy = t[1];
      const status = xy[1] !== "." ? xy[1] : xy[0];
      if (status === ".") continue; // '..' reports nothing — shouldn't exist
      const entry = { status, path: t.slice(fixed).join(" ") };
      if (rec[0] === "2") entry.oldPath = toks[++i] ?? entry.path; // v1 parity: orig is the next NUL token
      files.push(entry);
    }
  }
  return { files, upstream, ahead, behind };
}

export function parseNameStatusZ(out) {
  // `git diff --name-status -z -M`: `STATUS\0PATH\0` records; renames/copies
  // add `\0ORIGIN` (new path first, same as porcelain). STATUS may
  // carry a score (R100/C75) — normalized to one letter for the panel chip.
  const toks = out.split("\0").filter((t) => t !== "");
  const files = [];
  for (let i = 0; i < toks.length; i++) {
    const status = toks[i].replace(/\d+$/, "");
    const p = toks[++i];
    if (!p) continue;
    const entry = { status, path: p };
    if (status === "R" || status === "C") entry.oldPath = toks[++i] ?? p;
    files.push(entry);
  }
  return files;
}

export function splitPatch(patchText) {
  // Split a multi-file unified diff into per-file chunks keyed by new path.
  if (!patchText) return new Map();
  const chunks = patchText.split(/^(?=diff --git )/m).filter((c) => c.startsWith("diff --git"));
  const map = new Map();
  for (const chunk of chunks) {
    let key = null;
    for (const line of chunk.split("\n")) {
      if (line.startsWith("+++ b/")) {
        key = line.slice(6);
        break;
      }
    }
    if (key === null) {
      const m = chunk.match(/^diff --git a\/(.*) b\/(.*)$/m);
      key = m ? m[2] : null;
    }
    if (key !== null) map.set(key, chunk);
  }
  return map;
}

export function parseLogLine(line) {
  // One line of `--format=$LOG_FMT` (fields separated by 0x1f).
  const [hash, short, subject, author, date] = line.split("\x1f");
  return hash ? { hash, short, subject: subject ?? "", author: author ?? "", date: date ?? "" } : null;
}

// numstat → Map keyed by new path (a rename may carry `new\told` — the first
// one wins, same criterion as the original working mode).
function numstatMapOf(out) {
  const m = new Map();
  for (const line of out.split("\n")) {
    const mt = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (mt) m.set(mt[3].replace(/(.*)\t.*$/, "$1"), { added: mt[1], deleted: mt[2] });
  }
  return m;
}

// Content of `ref:path` (or null if missing / too big / unreadable binary).
// Rides the persistent cat-file batch manager: one process answers every read
// of a repo (measured 250 blobs: 377 ms of spawns → 7 ms pipelined), instead
// of one `git show` spawn per call.
async function gitShow(ref, p, cwd) {
  const out = await catBatchShow(ref, p, cwd);
  if (out === null || out.length > CONTENT_LIMIT) return null;
  return out;
}

// utf8 content of a file (or null if missing / binary / too big).
// NUL check: Buffer first, so a binary file never rides the JSON payload as
// mojibake (tracked binaries get flagged by numstat later; files outside git
// only have this guard).
function readAbsFile(abs) {
  try {
    const buf = fs.readFileSync(abs);
    if (buf.length > CONTENT_LIMIT || buf.includes(0)) return null;
    return buf.toString("utf8");
  } catch {
    return null;
  }
}

// Current content of the working file (or null if missing / too big).
function readWorkFile(p, cwd) {
  return readAbsFile(path.join(cwd, p));
}

// The heart shared by every "vs a base" mode: file list in (name-status +
// untracked), out each one with before/after (if it fits the budget) or a
// fallback -U10 patch, plus added/deleted/binary.
/**
 * Absolute path of a file entry, as the panel's header copy button needs it
 * (0.18.0). One answer computed where the truth is, instead of the panel
 * rebuilding it from repo labels and `~` conventions:
 *   · a source-backed entry knows its own absolute path (`_src.abs`: turn
 *     files, "outside git" files, app checkpoints);
 *   · otherwise the path is relative to the workspace of that payload.
 * "" when neither holds — the panel then hides the button instead of copying a
 * path that does not exist.
 * @param {{path?: string, _src?: {abs?: string}}} f
 * @param {string} ws
 * @returns {string}
 */
export function absPathOf(f, ws = "") {
  if (f?._src?.abs) return f._src.abs;
  const rel = String(f?.path ?? "");
  if (!rel) return "";
  if (path.isAbsolute(rel)) return rel;
  return ws ? path.join(ws, rel) : "";
}

// ---- reviewed marks (0.20.0) ---------------------------------------------
// A file is reviewed when the content its view shows matches one of the
// signatures stored for its ABSOLUTE path (review-store.mjs). The annotation
// happens at payload build, so a content change clears the box by itself — the
// panel never owns the decision. A path with no mark skips the comparison
// entirely (no hashing, no content read).
//
// `currentText` (0.22.1) is the view's own reader for the delta's current
// side. The payload budget can omit `after` from a file that IS readable (the
// first MAX_CONTENT_FILES / MAX_PATCH_BYTES cap); without this, the server
// knew the file was stale and the panel had no text to diff, so the chip and
// the mini-diff silently vanished. Only stale paths pay the read.
function annotateReviewedFiles(files, { currentText } = {}) {
  // `reviewAfter` rides the SAME budget as the payload's own content: a mass
  // review of many big files must never turn one read into megabytes. Files
  // past it keep their mark; their delta waits for the next read.
  let reviewBudget = MAX_PATCH_BYTES;
  for (const f of files) {
    const abs = f.absPath || "";
    if (!abs || !reviewStore.hasAny(abs)) {
      f.reviewed = false;
      f.reviewStale = false;
      continue;
    }
    const sig = reviewSigOf({ after: f.after, status: f.status, gone: f.gone, abs });
    f.reviewed = reviewStore.has(abs, sig);
    // Marks made before the baseline existed (a v1 store, or a review whose
    // text was unavailable at click time) name THIS exact content: store it as
    // the baseline once, so the NEXT change has a delta instead of silently
    // none. One write per path — the snapshot guard skips it afterwards.
    if (f.reviewed && reviewStore.snapshot(abs) === null && reviewBudget > 0) {
      const text = typeof f.after === "string" ? f.after : currentText?.(f, abs);
      if (reviewStore.canSnapshot(text)) {
        reviewStore.mark(abs, sig, text);
        reviewBudget -= text.length;
      }
    }
    // Stale (0.22.0): reviewed before, the CURRENT content is not one of the
    // reviewed ones, and a baseline text survived → the panel shows the delta.
    f.reviewStale = !f.reviewed && reviewStore.snapshot(abs) !== null;
    if (f.reviewStale && typeof f.after !== "string" && currentText && reviewBudget > 0) {
      const text = currentText(f, abs);
      if (typeof text === "string") {
        f.reviewAfter = text;
        reviewBudget -= text.length;
      }
    }
  }
  return files;
}

export async function enrichFiles({ entries, numstat, getBefore, getAfter, buildPatches, cwd, withContent = true }) {
  let truncated = false;
  let budget = MAX_PATCH_BYTES;
  // First, full content (before/after) for the first MAX_CONTENT_FILES
  // non-binary files, with a bounded pool: the panel diffs locally with 10
  // context lines and expandable separators. Patch is the fallback. The cap
  // keeps a mega commit from costing one spawn pair per file.
  // withContent:false (0.11.0, the panel's light turn payload): headers only —
  // the content is fetched per file when the user reaches it, so a turn switch
  // never pays for files nobody looks at.
  const targets = withContent ? entries.filter((f) => !f.binary).slice(0, MAX_CONTENT_FILES) : [];
  await mapPool(targets, ENRICH_CONCURRENCY, async (f) => {
    const before = f.status === "A" || f.status === "?" ? null : await getBefore(f);
    const after = f.status === "D" ? null : await getAfter(f);
    if (before !== null || after !== null) {
      const cost = (before?.length ?? 0) + (after?.length ?? 0);
      if (cost <= budget) {
        f.before = before ?? "";
        f.after = after ?? "";
        budget -= cost;
      } else {
        truncated = true;
      }
    }
  });
  const needPatch = withContent && entries.some((f) => f.before === undefined && !f.binary && f.status !== "R");
  let patchMap = new Map();
  if (needPatch && buildPatches) patchMap = await buildPatches();
  for (const f of entries) {
    if (f.before !== undefined) continue; // ya viaja con contenido completo
    const chunk = patchMap.get(f.path);
    if (!chunk) continue;
    if (chunk.length <= budget) {
      f.patch = chunk;
      budget -= chunk.length;
    } else {
      truncated = true;
    }
  }
  for (const f of entries) {
    const n = numstat.get(f.path);
    if (n) {
      f.added = n.added;
      f.deleted = n.deleted;
      if (n.added === "-") f.binary = true;
    } else if (!f.binary) {
      // numstat does not cover untracked: count from the content (or the
      // --no-index patch) so the panel summary is real.
      if (f.status === "?" && typeof f.after === "string" && f.after.length) {
        f.added = String(f.after.split("\n").length - (f.after.endsWith("\n") ? 1 : 0));
        f.deleted = "0";
      } else if (f.patch) {
        let a = 0;
        let d = 0;
        for (const l of f.patch.split("\n")) {
          if (l.startsWith("+") && !l.startsWith("+++")) a++;
          else if (l.startsWith("-") && !l.startsWith("---")) d++;
        }
        f.added = String(a);
        f.deleted = String(d);
      }
    }
    if (f.patch && /^Binary files /m.test(f.patch)) f.binary = true;
  }
  return { files: entries, truncated };
}

// Bound the payload AND the panel render: beyond MAX_LIST_FILES the entries
// themselves are pruned (the totals still live in fileCount). Marks truncated
// so the panel shows its "diff too big" banner.
function pruneList(files, truncated) {
  if (files.length <= MAX_LIST_FILES) return { files, truncated };
  return { files: files.slice(0, MAX_LIST_FILES), truncated: true };
}

async function repoMeta(cwd) {
  const [inside, branchR, headR] = await Promise.all([
    runGit(["rev-parse", "--is-inside-work-tree"], { cwd }),
    runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd }),
    runGit(["rev-parse", "--short", "HEAD"], { cwd }),
  ]);
  return {
    inside: inside.ok,
    branch: branchR.out.trim(),
    head: headR.out.trim(),
  };
}

// Changes the ACTIVE workspace (the panel's 📁 chip): validates that it exists
// and is a git repo, re-arms the watchers and resets the signature so the next
// event notifies and the panel refreshes on its own.
export async function setActiveWorkspace(input) {
  const raw = String(input ?? "").trim();
  if (!raw) return { error: "invalid_path", message: "Give me the path of a folder." };
  const p = path.resolve(raw.replace(/^~(?=\/|$)/, os.homedir()));
  let stats;
  try {
    stats = fs.statSync(p);
  } catch {
    return { error: "invalid_path", message: `Does not exist: ${p}` };
  }
  if (!stats.isDirectory()) return { error: "invalid_path", message: `Not a folder: ${p}` };
  // REALPATH (audit wave 5): the panel keys its watchers, URIs and diff roots
  // off ONE canonical path — a symlinked workspace used to make the watchers
  // and the git CWD disagree about which tree is being diffed.
  let real;
  try {
    real = fs.realpathSync(p);
  } catch {
    return { error: "invalid_path", message: `Does not exist: ${p}` };
  }
  const inside = await runGit(["rev-parse", "--is-inside-work-tree"], { cwd: real });
  if (!inside.ok)
    return { error: "not_a_repo", message: `${real} is not a git repository. Diff Ask needs git.` };
  activeWorkspace = real;
  lastSig = null; // the next signature computation differs → notify and refresh
  worktreeWatcher?.close();
  gitWatcher?.close();
  worktreeWatcher = null;
  gitWatcher = null;
  if (subs.size) ensureWatchers();
  ensureInboxWatcher();
  log(`workspace activo → ${real}`);
  return { ok: true, workspace: real };
}

// Lists the LOCAL git repos under a folder (the panel's 📁 chip — spec
// Damian 28/10: "a small tree that can go up and filter only the folders
// that have .git" [translated]). Recursive with a depth cap and
// SKIP of heavy ones (node_modules, Library, hidden dirs — except .worktrees):
// standing in ~/Projects
// you see ALL your repos at once. A repo can hold sub-repos: the walk keeps
// going down. Result cap so the UI never hangs on odd trees.
const GIT_WALK_SKIP = new Set([
  "node_modules", "Library", "Caches", ".Trash", "Application Support",
  "vendor", "target", "build", "dist", "out", "venv", ".venv", "__pycache__",
  "Coverage", "DerivedData",
]);
// Hidden dirs are skipped EXCEPT these worktree containers: ZCode's agent
// convention is <parent>/.worktrees/<repo>-<slug> and a worktree's .git is a
// FILE (handled below), so without this exception the picker never shows them
// (Damian 13/11: "the ones in hidden folders do not show up" [translated]).
const GIT_WALK_HIDDEN_OK = new Set([".worktrees"]);
export function listGitProjects(input, maxDepth = 4, maxResults = 400) {
  const under = path.resolve(String(input ?? "").trim().replace(/^~(?=\/|$)/, os.homedir()));
  let stats;
  try {
    stats = fs.statSync(under);
  } catch {
    return { error: "invalid_path", message: `Does not exist: ${under}`, repos: [] };
  }
  if (!stats.isDirectory()) return { error: "invalid_path", message: `Not a folder: ${under}`, repos: [] };
  const repos = [];
  const walk = (dir, depth) => {
    if (repos.length >= maxResults) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return; // no permission / unmounted: silence
    }
    for (const ent of entries) {
      if (repos.length >= maxResults) return;
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith(".") && !GIT_WALK_HIDDEN_OK.has(ent.name)) continue;
      const p = path.join(dir, ent.name);
      try {
        // .git can be a dir (normal repo) or a file (worktree/submodule)
        if (fs.statSync(path.join(p, ".git")).isFile() || fs.statSync(path.join(p, ".git")).isDirectory()) {
          // repos living inside a hidden worktree container (the agent
          // .worktrees) get flagged with the CONTAINER NAME so the panel can
          // surface them FIRST with a tag, whatever folder the picker is
          // rooted at (Damian 14/11: they were there but nobody could spot
          // them). Absolute-path check: the flag does not depend on `under`.
          const wtSeg = p.split(path.sep).find((seg) => seg.startsWith(".") && GIT_WALK_HIDDEN_OK.has(seg));
          const repo = { path: p, name: ent.name, depth };
          if (wtSeg) repo.worktree = wtSeg;
          repos.push(repo);
        }
      } catch { /* sin .git */ }
      if (depth + 1 < maxDepth && !GIT_WALK_SKIP.has(ent.name)) walk(p, depth + 1);
    }
  };
  walk(under, 0);
  repos.sort((a, b) => a.depth - b.depth || a.name.localeCompare(b.name));
  return { ok: true, under, repos };
}

// ------------------------------------------------- write_file (editor)
// Autosave of the panel editor (IntelliJ style: always saves). Conflict
// policy AGENT WINS: if the file changed on disk since the content the panel
// had as its base (expect_base = sha1), it is NOT overwritten — the panel's
// version goes to a shelve (full content + .patch with the difference)
// under ~/.zcode/diff-ask/shelved/<ws>/ and the panel closes the edit.
export async function writeFileGuarded({ path: rel, content, base, expect_base: expect, on_conflict: onConflict = "shelve", workspace = activeWorkspace } = {}) {
  const ws = workspace;
  const abs = path.resolve(ws, String(rel ?? ""));
  if (abs !== ws && !abs.startsWith(ws + path.sep))
    return { error: "invalid_path", message: `The path "${rel}" escapes the workspace.` };
  if (typeof content !== "string")
    return { error: "invalid_content", message: "Missing content to save." };
  const hash = (buf) => createHash("sha1").update(buf).digest("hex");
  let cur;
  try {
    cur = fs.readFileSync(abs);
  } catch {
    return {
      conflict: true,
      onConflict: "drop",
      message: `The file no longer exists on disk (was it deleted while you were editing?). Your version was not saved.`,
    };
  }
  const curHash = hash(cur);
  // The base check happens ALWAYS here (server-side): the panel sends the
  // base CONTENT and this side hashes it with the SAME function as the disk.
  // The panel-side hash (crypto.subtle in the sandbox) proved unreliable —
  // shelvings with an EMPTY patch: identical bytes, different hashes.
  const baseOk =
    typeof base === "string"
      ? hash(Buffer.from(base, "utf8")) === curHash
      : String(expect ?? "") === curHash;
  if (!baseOk) {
    if (onConflict === "drop")
      return { conflict: true, dropped: true, current_hash: curHash, message: "The file changed on disk while you were editing (the agent wins); your edits were not saved." };
    // shelve: full content + patch with the difference (disk vs mine)
    const stamp = new Date(); // readable local time in the name
    const p2 = (n) => String(n).padStart(2, "0");
    const ts = `${p2(stamp.getHours())}${p2(stamp.getMinutes())}${p2(stamp.getSeconds())}`;
    const base = path.basename(String(rel));
    const dir = path.join(DA_STATE_DIR, "shelved", wsKey(ws), path.dirname(String(rel)) === "." ? "" : path.dirname(String(rel)));
    fs.mkdirSync(dir, { recursive: true });
    const minePath = path.join(dir, `${base}.${ts}.mine`);
    fs.writeFileSync(minePath, content);
    const patchPath = `${minePath}.patch`;
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "da-shelve-"));
    try {
      fs.writeFileSync(path.join(tmp, "disk"), cur);
      fs.writeFileSync(path.join(tmp, "mine"), content);
      const r = await runGit(["diff", "--no-index", "--no-color", "--", "disk", "mine"], { cwd: tmp, expectDiffExit: true });
      fs.writeFileSync(patchPath, r.out.replace(/^--- a\/disk/m, `--- a/${rel}`).replace(/^\+\+\+ b\/mine/m, `+++ b/${rel}`));
    } catch {
      /* no patch: the .mine is enough */
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    return {
      conflict: true,
      shelved: [minePath, patchPath],
      current_hash: curHash,
      message: `The file changed on disk while you were editing (the agent wins). Your version was shelved at ${minePath} (+ .patch with the difference).`,
    };
  }
  fs.writeFileSync(abs, content);
  return { ok: true, hash: hash(Buffer.from(content, "utf8")) };
}

// ------------------------------------------------------- diff vs a base
// Working tree vs HEAD (the "unpushed" mode was removed in 0.10.0 — the
// unpushed VIEW too; what survives is the upstream/ahead/behind info riding
// every payload so the panel's working header can show its ↑/↓ chips).
// Tracked files come from `git diff --name-status -M HEAD` (renames included)
// plus untracked from porcelain.
export async function buildDiff({ includePatches = true, workspace = activeWorkspace } = {}) {
  const ws = workspace;
  const meta = await repoMeta(ws);
  if (!meta.inside)
    return {
      error: "not_a_repo",
      message: `The workspace is not a git repository (${ws}). Diff Ask needs git.`,
      workspace: ws,
    };

  const base = "HEAD";
  const baseLabel = "HEAD";
  // ONE porcelain=v2 --branch call carries status, untracked, upstream and
  // ahead/behind — the resolveUpstream + rev-list pair it replaced cost two
  // more spawns and a serial round trip per read.
  const [nsR, v2R, numR] = await Promise.all([
    runGit(["diff", "--name-status", "-z", "-M", base], { cwd: ws }),
    runGit(["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"], { cwd: ws }),
    runGit(["diff", "--numstat", "-M", base], { cwd: ws }),
  ]);
  const v2 = parsePorcelainV2Z(v2R.out);
  const upstream = v2.upstream;
  // Old payload contract: no upstream → ahead/behind keys stay ABSENT
  // (undefined), they don't ride as nulls.
  let ahead;
  let behind;
  if (upstream) {
    ahead = v2.ahead;
    behind = v2.behind;
  }
  const entries = parseNameStatusZ(nsR.out);
  const untracked = v2.files.filter((f) => f.status === "?");
  const paths = new Set(entries.map((f) => f.path));
  for (const f of untracked) if (!paths.has(f.path)) entries.push({ ...f, patch: undefined });

  const { files, truncated } = await enrichFiles({
    entries,
    numstat: numstatMapOf(numR.out),
    getBefore: (f) => gitShow(base, f.oldPath ?? f.path, ws),
    getAfter: (f) => Promise.resolve(readWorkFile(f.path, ws)),
    buildPatches: includePatches
      ? async () => {
          const map = splitPatch((await runGit(["diff", base, "--no-color", "-U10"], { cwd: ws, maxOut: GIT_OUT_CAP })).out);
          // Untracked files need a per-file --no-index diff: pool them too (a
          // sea of untracked files was the same serial-spawn trap).
          await mapPool(untracked, ENRICH_CONCURRENCY, async (f) => {
            const r = await runGit(
              ["diff", "--no-index", "--no-color", "-U10", "--", "/dev/null", f.path],
              { cwd: ws, expectDiffExit: true },
            );
            for (const [k, v] of splitPatch(r.out)) map.set(k, v);
          });
          return map;
        }
      : null,
    cwd: ws,
  });

  const pruned = pruneList(files, truncated);
  const wireFiles = annotateReviewedFiles(
    pruned.files.map((f) => ({ ...f, absPath: absPathOf(f, ws) })),
    // The live work tree is this view's text: a reviewed file the payload
    // budget left without `after` still gets its delta (0.22.1).
    { currentText: (f) => readWorkFile(f.path, ws) },
  );
  return {
    workspace: ws,
    branch: meta.branch,
    head: meta.head,
    mode: "working",
    baseLabel,
    upstream,
    ahead,
    behind,
    dirty: files.length > 0,
    truncated: pruned.truncated,
    fileCount: files.length,
    files: wireFiles,
    generatedAt: new Date().toISOString(),
  };
}

// Workspace-diff payload cache: an unchanged tree serves the built payload
// instead of re-running the whole pipeline (name-status + numstat + enrichment
// + patches). The key is the TREE'S OWN SIGNATURE (status + numstat +
// mtime:size of the changed files), not an event-driven dirty flag: macOS
// fs.watch loses events, and a cache keyed on "did the watcher speak?" served
// the pre-edit payload — checkbox still checked, since-review delta gone, even
// a forced ⟳ reading the lie — until some unrelated event moved. The
// signature is two git spawns (~90 ms on a 19.5k-file repo); the full build it
// replaces is many more, and the signature still saves the bulk. Taken BEFORE
// the build: a write landing during the build makes the next read rebuild,
// never re-labels a stale payload. A transient git error = no verdict, build
// fresh and cache nothing.
let diffCache = { key: null, sig: null, payload: null };
// Exported for the unit tests (the panel-facing seam; buildDiff feeds it).
export async function cachedWorkspaceDiff() {
  ensureWatchers();
  let sig = null;
  try {
    sig = await signature();
  } catch {
    sig = null;
  }
  if (sig !== null && diffCache.key === activeWorkspace && sig === diffCache.sig) return diffCache.payload;
  const payload = await buildDiff();
  if (!payload.error && sig !== null) diffCache = { key: activeWorkspace, sig, payload };
  return payload;
}

// --------------------------------------------------------------- turns (v2)
// A TURN = one prompt→stop window of a ZCode session. The app's hook system
// taps both boundaries into turn-events.jsonl (UserPromptSubmit writes
// {"type":"prompt",...}, Stop writes {"type":"stop","reply":...}; both carry
// sid + cwd). While a turn is open this server accumulates every path touched
// on the machine (recursive FSEvents over $HOME — measured ~17 ev/s with
// negligible CPU) and at Stop groups them by enclosing git repo: the commits
// made DURING the window (agents commit per unit — often in .worktrees of
// other repos) plus whatever stayed dirty at the end. One JSON per turn in
// <state>/turns2/, global across sessions; the panel lists turns newest-first
// with the prompt + the agent's reply summary.
// Overridable (tests point at a tmp): ZCODE_DIFF_ASK_STATE=/tmp/x
const DA_STATE_DIR = process.env.ZCODE_DIFF_ASK_STATE || path.join(os.homedir(), ".zcode", "diff-ask");
// Reviewed marks (0.20.0): content-addressed per absolute path, persisted next
// to the turns so a checklist survives panel reloads and ZCode restarts.
const reviewStore = createReviewStore(path.join(DA_STATE_DIR, "reviewed.json"));
const TURN_INBOX = path.join(DA_STATE_DIR, "turn-events.jsonl");
const TURNS2_DIR = path.join(DA_STATE_DIR, "turns2");
const TURN_GUARD_MS = 2000; // guard band around a turn's prompt→stop window
const MAX_TURN_COMMITS = 40;
const MAX_TURN_OUTSIDE = 300;
const MAX_TURN_DIRTY = 300; // per repo, after the noise filter
// Repo label (and panel group header) for files touched OUTSIDE any git repo.
// The panel renders this group as "Outside git" — keep both sides in sync.
const OUTSIDE_LABEL = "~";

function wsKey(ws) {
  return createHash("sha1").update(ws).digest("hex").slice(0, 16);
}

// ---- event parsing (pure; exported for tests) -------------------------
// One inbox line → a tagged event. New shape: {type:"prompt"|"stop", sid,
// cwd, prompt|reply, at}. Legacy lines ({workspace, prompt, at, source},
// written by the Telegram bot) parse as a prompt so that path keeps working.
export function parseTurnEvent(line) {
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    return null;
  }
  if (!e || typeof e !== "object") return null;
  const atMs = Date.parse(String(e.at ?? "").trim());
  if (!Number.isFinite(atMs)) return null;
  const sid = String(e.sid ?? e.session_id ?? "").trim();
  const cwd = String(e.cwd ?? e.workspace ?? "").trim();
  if (e.type === "stop")
    return { type: "stop", sid, cwd, reply: String(e.reply ?? e.last_assistant_message ?? ""), atMs };
  const prompt = String(e.prompt ?? "");
  if (!prompt) return null;
  return { type: "prompt", sid, cwd, prompt, atMs };
}

// ---- touched-path noise filter (pure; exported) -----------------------
// Paths are relative to $HOME. Build dirs, caches, dependency trees and the
// server's own state/logs would drown the turn; .git internals are handled
// separately (they mark the repo as "commits to scan").
// One stored outside path (("~/rel") or absolute) → its $HOME-relative form,
// or null when it is not under $HOME (absolute foreign paths have no noise
// rules). Shared by the tap and the read-time drops so both speak the same
// language about a path.
export function homeRelOutside(raw) {
  const p = String(raw ?? "");
  if (p.startsWith("~/")) return p.slice(2);
  const home = os.homedir();
  if (p.startsWith(home + "/")) return p.slice(home.length + 1);
  return null;
}

export function isTapNoise(rel) {
  const p = String(rel ?? "").replaceAll("\\", "/");
  return (
    /(^|\/)(Library|\.Trash|Caches|\.cache|node_modules|\.venv|venv|__pycache__|\.next|DerivedData|\.gradle|\.m2|target\/debug|target\/release)(\/|$)/.test(p) ||
    /\.(log|lock|tmp|swp|swo|sqlite-wal|sqlite-shm)$/.test(p) ||
    // ~/.zcode is session TERRITORY only where the session actually speaks:
    // its plans and its memories (0.10.9). Everything else under .zcode is
    // machine plumbing with no owning session — bot daemons' heartbeats and
    // state locks, the recorder, runtime/provider locks, memory diagnostics,
    // tool-call artifacts of OTHER sessions — and it used to land in
    // whatever turn happened to be open (measured 23/11: a bot-kotlin turn
    // carried 300 capped outside entries, all noise). One rule, no
    // enumeration of daemons: allow-list the two speaking subtrees.
    (p.startsWith(".zcode/") &&
      !p.startsWith(".zcode/plans/") &&
      !p.startsWith(".zcode/cli/memories/"))
  );
}

// ---- live turn collector ------------------------------------------------
// While a turn is open every FSEvent under $HOME lands here (filtered); at
// Stop the set is grouped by enclosing git repo. Repo roots are cached per
// directory to keep the walk cheap.
const repoRootCache = new Map();

export function repoRootOf(absPath) {
  let dir = String(absPath ?? "");
  const seen = [];
  while (dir && dir !== path.dirname(dir)) {
    if (repoRootCache.has(dir)) {
      const root = repoRootCache.get(dir);
      for (const d of seen) repoRootCache.set(d, root);
      return root;
    }
    seen.push(dir);
    try {
      if (fs.existsSync(path.join(dir, ".git"))) {
        for (const d of seen) repoRootCache.set(d, dir);
        return dir;
      }
    } catch { /* unreadable dir: keep walking up */ }
    dir = path.dirname(dir);
  }
  for (const d of seen) repoRootCache.set(d, null);
  return null;
}

let tapWatcher = null;
const tapTouched = new Map(); // ABSOLUTE path -> last touch ms (attribution of the "~" group)
const tapGitRoots = new Map(); // repo root -> last .git touch ms (commits happen here)
// One open window PER SESSION — the inbox fold's lane map (0.10.8). The
// old single openTurn was gated by the LAST caller's sid: with several
// tasks open in the app (one server, sticky request-context sid) every
// other session's prompt/stop was dropped as "foreign" and NOTHING was
// recorded for hours (both panel tabs empty, 22/11). Recording is now
// session-agnostic — the fold routes each event to its own lane, and the
// caller's sid only scopes READS (listTurns / buildTurnDiff / suggest).
const openTurns = new Map(); // sid -> { sid, cwd, prompt, startMs, reply?, stopMs? }

// The live lane a READ should serve: THIS session's open window when the
// reader is known; in global mode (CLI/tests/rig, no sid) the newest open
// lane — the last-processed window, preserving the single-slot semantics.
function liveLane(sid) {
  if (!openTurns.size) return null;
  if (sid) return openTurns.get(sid) ?? null;
  let best = null;
  for (const t of openTurns.values()) if (!best || t.startMs > best.startMs) best = t;
  return best;
}

// The live turn is the lane the prompt opened (0.24.0): a mid-turn steer keeps
// the app's turnId and adds its work to the SAME turn, so the row's prompt and
// window never move (0.23.2 re-opened them at the steer and the pre-steer files
// vanished from the live view).
async function liveTurn(sid) {
  return liveLane(sid);
}

// The union TERRITORY of every open lane (0.10.6: "only the
// session/task" [translated]): each lane's workspace tree, the agent-worktree
// containers, and ~/.zcode (session state — plans, memories). Writes
// anywhere else on the machine belong to other tasks or daemons and are
// NEVER captured, so they cannot leak into another task's turn. Which
// lane a captured write belongs to is decided later, by each lane's
// window slice plus the cross-session attribution rules.
function inTerritory(abs) {
  for (const t of openTurns.values()) {
    if (t.cwd) {
      const root = repoRootOf(t.cwd) ?? t.cwd;
      if (abs === root || abs.startsWith(root + path.sep)) return true;
    }
  }
  if (abs.startsWith(os.homedir() + path.sep + ".zcode" + path.sep)) return true;
  if (abs.includes(`${path.sep}.worktrees${path.sep}`)) return true;
  return false;
}

// Accepts an absolute path or one relative to $HOME (the watcher's form).
// Exported so tests can inject paths without a real FSEvents stream.
export function noteTapPath(raw) {
  if (!openTurns.size || !raw) return;
  const p = String(raw);
  const abs = path.isAbsolute(p) ? p : path.join(os.homedir(), p);
  const home = os.homedir();
  const gitAt = abs.indexOf(`${path.sep}.git${path.sep}`);
  if (gitAt >= 0 || abs.endsWith(`${path.sep}.git`)) {
    const root = gitAt >= 0 ? abs.slice(0, gitAt) : abs.slice(0, -5);
    // A commit marker counts only inside our territory (a foreign repo's
    // .git is another task's business).
    if (root && inTerritory(root)) tapGitRoots.set(root, Date.now());
    return;
  }
  const noiseTarget = abs.startsWith(home + path.sep) ? path.relative(home, abs) : abs;
  if (isTapNoise(noiseTarget)) return;
  if (!inTerritory(abs)) return;
  if (tapTouched.size < 5000) tapTouched.set(abs, Date.now());
}

function ensureTapWatcher() {
  if (tapWatcher) return;
  try {
    tapWatcher = fs.watch(os.homedir(), { recursive: true }, (_evt, file) => noteTapPath(String(file ?? "")));
    tapWatcher.on("error", () => { tapWatcher?.close(); tapWatcher = null; });
    tapWatcher.unref?.();
  } catch {
    /* no FSEvents: the turn still records its cwd repo commits/dirty */
  }
}

// Current touched set, exported for tests and for the live diff.
export function tapSnapshot() {
  return { touched: [...tapTouched.entries()], gitRoots: [...tapGitRoots.keys()] };
}

// Read-only diagnostics of the tap (paths + roots, never content). The e2e
// uses it to WAIT for the tap to see a write before closing a turn window —
// a deterministic alternative to "sleep and hope the FSEvents landed".
export function tapState() {
  return { ok: true, touched: tapTouched.size, gitRoots: [...tapGitRoots.keys()], openTurns: openTurns.size };
}

// ----------------------------------------------------------- turn inbox
let inboxOffset = 0;
let inboxInit = false;

// On startup: the offset starts at the current EOF — events older than
// this server life cannot be snapshotted (the state already changed); their
// history, if it exists, is already in the indexes written by previous servers.
function initInboxOffset() {
  if (inboxInit) return;
  inboxInit = true;
  try {
    inboxOffset = fs.statSync(TURN_INBOX).size;
  } catch {
    inboxOffset = 0;
  }
}

// Structured-concurrency lane for the inbox (0.10.8): every drain — watcher,
// tool dispatch, tests — runs ONE AT A TIME through this queue. The old
// fire-and-forget watcher drain could still be inside finalizeWindow (its
// git scans await) while a clear_turns wiped the store: the late write
// resurrected deleted records. clear/delete join the queue before wiping,
// so no finalize can land after them.
let inboxLane = Promise.resolve();
export function processInbox() {
  const run = inboxLane.then(() => drainInbox());
  inboxLane = run.catch(() => {});
  return run;
}

async function drainInbox() {
  // Every drain also guarantees the watcher and (once per life) the boot
  // heal — reads that reach here from any dispatch must not depend on which
  // code path happened to ensure the watcher first.
  ensureInboxWatcher();
  initInboxOffset();
  // Byte-exact offsets (0.10.8): the offset rides statSync BYTES, so the
  // chunk must be measured in bytes too. Reading utf8 made data.length a
  // UTF-16 count — with accented prompts (every real one) it ran BELOW the
  // byte offset, tripped the rotation guard and re-drained the WHOLE inbox
  // on every server life, re-finalizing every window (the October chains).
  let buf;
  try {
    buf = fs.readFileSync(TURN_INBOX);
  } catch {
    return;
  }
  if (buf.length < inboxOffset) inboxOffset = 0; // the file was rotated/replaced
  if (buf.length <= inboxOffset) return;
  const chunk = buf.subarray(inboxOffset).toString("utf8");
  inboxOffset = buf.length;
  let openedAny = false;
  for (const line of chunk.split("\n")) {
    if (!line.trim()) continue;
    const ev = parseTurnEvent(line);
    if (!ev) continue;
    // The PURE fold routes the event to its own lane — no caller-identity
    // gate, ever (that gate is what starved the store on 22/11). The
    // computed effects (supersede/finalize) run here, at the edge.
    const { states, superseded, finalized } = foldTurnEvent(openTurns, ev, {
      promptMax: PROMPT_MAX,
      replyMax: REPLY_MAX,
      lanesCap: TURN_LANES_CAP,
    });
    openTurns.clear();
    for (const [k, v] of states) openTurns.set(k, v);
    if (ev.type === "prompt") openedAny = true;
    // A superseded lane ends WHEN THE NEW PROMPT ARRIVED (the event's stamp),
    // not when a busy server drained it: the turn list compares that stop with
    // the live prompt to tell the two records apart.
    if (superseded)
      await finalizeWindow({ ...superseded, stopMs: superseded.stopMs ?? ev.atMs }, { interrupted: true });
    if (finalized) await finalizeWindow(finalized, { interrupted: false });
  }
  if (openedAny && openTurns.size) ensureTapWatcher();
  // A new prompt changes what the panel must show — the open turn's chain
  // (the prompt continues it by default) and the "same or new?" question.
  // Waiting for the first checkpoint would leave both invisible until the
  // model happens to write (0.27.1).
  if (openedAny) for (const uri of subs) sendNotification("notifications/resources/updated", { uri });
}

// Restart-race heal (0.10.8): windows still open at EOF re-open as lanes.
// Every deploy restarts the app mid-turn; the old life dropped the in
// flight window (its stop later found "no prompt in this server life" and
// the turn was lost). The log still carries prompt/cwd/startMs — only the
// pre-boot loose-write tap is unrecoverable, and the git scans at finalize
// recover commits and dirty state anyway.
let bootHealed = false;
function reopenLiveLanes() {
  if (bootHealed || openTurns.size) return;
  bootHealed = true; // once per server life — the full-inbox scan must not ride every drain
  try {
    const lanes = reopenWindows(fs.readFileSync(TURN_INBOX, "utf8").split("\n"), {
      promptMax: PROMPT_MAX,
      lanesCap: TURN_LANES_CAP,
    });
    for (const [k, v] of lanes) openTurns.set(k, v);
    if (openTurns.size) {
      log(`boot: ${openTurns.size} window(s) reopened from the inbox`);
      ensureTapWatcher();
    }
  } catch {
    /* no inbox: nothing to reopen */
  }
}

// ---- session timeline (whose cwd was active when) ------------------------
// The $HOME-wide tap is machine-global: with several tasks open at once,
// EVERY server's open turn used to claim every write — another task's
// Turns tab showed diff-ask files that a DIFFERENT session was editing
// (Damian 22/11: "pull in only the changes of the session/task" [translated]).
// Attribution rule: a repo that is the CWD of a DIFFERENT top-level session
// whose turn was OPEN during this window is THAT session's work — excluded
// here. Child sessions (sess_subagent_*, sess_workflow_*) never claim:
// their worktrees belong to the parent task's story. The timeline parses
// the global inbox ONCE per change (size+mtime cached).
let inboxTimelineCache = null; // { key, intervals }

function inboxTimeline() {
  let key = "missing";
  try {
    const st = fs.statSync(TURN_INBOX);
    key = `${st.mtimeMs}:${st.size}`;
  } catch {
    return [];
  }
  if (inboxTimelineCache?.key === key) return inboxTimelineCache.intervals;
  const openBySid = new Map(); // sid -> {sid, cwd, startMs}
  const intervals = [];
  let data = "";
  try {
    data = fs.readFileSync(TURN_INBOX, "utf8");
  } catch { /* sin inbox */ }
  for (const line of data.split("\n")) {
    if (!line.trim()) continue;
    const ev = parseTurnEvent(line);
    if (!ev || !ev.sid) continue;
    if (ev.type === "prompt") {
      const prev = openBySid.get(ev.sid);
      if (prev) intervals.push({ ...prev, endMs: ev.atMs - 1 });
      openBySid.set(ev.sid, { sid: ev.sid, cwd: ev.cwd, startMs: ev.atMs });
    } else {
      const prev = openBySid.get(ev.sid);
      if (prev) {
        openBySid.delete(ev.sid);
        intervals.push({ ...prev, endMs: ev.atMs });
      }
    }
  }
  for (const open of openBySid.values()) intervals.push({ ...open, endMs: null }); // still open
  inboxTimelineCache = { key, intervals };
  return intervals;
}

const CHILD_SESSION_PREFIXES = ["sess_subagent_", "sess_workflow_"];

// Timeline staleness cap: TURN_OPEN_MAX_MS lives in turn-fold.mjs now (a
// prompt without a stop older than the cap is a ZOMBIE window — a server
// that died mid-turn; October windows were still "open" today, polluting
// every overlap computation). After the cap the interval no longer
// overlaps anything.

// CWDs of OTHER top-level sessions whose turn overlapped [startMs, stopMs].
function foreignCwds(sid, startMs, stopMs) {
  const out = new Set();
  for (const iv of inboxTimeline()) {
    if (!iv.cwd || iv.sid === sid) continue;
    if (CHILD_SESSION_PREFIXES.some((p) => iv.sid.startsWith(p))) continue;
    const end = Math.min(iv.endMs ?? Number.MAX_SAFE_INTEGER, iv.startMs + TURN_OPEN_MAX_MS);
    if (iv.startMs <= stopMs && end >= startMs) out.add(iv.cwd);
  }
  return out;
}

// Was ANOTHER top-level session's turn open at instant `ms`? (Attribution of
// the outside-git group: a loose file touched inside someone else's open
// window is their write.)
function foreignActiveAt(mySid, ms) {
  for (const iv of inboxTimeline()) {
    if (!iv.cwd || iv.sid === mySid) continue;
    if (CHILD_SESSION_PREFIXES.some((p) => iv.sid.startsWith(p))) continue;
    const end = Math.min(iv.endMs ?? Number.MAX_SAFE_INTEGER, iv.startMs + TURN_OPEN_MAX_MS);
    if (iv.startMs <= ms && ms <= end) return true;
  }
  return false;
}

// Reads everything a turn touched: per repo, the commits made in the window
// and the dirty state left at the end. Shared by finalize and the live view.
async function collectTurnChanges({ sid = "", cwd, startMs, stopMs, touched, gitRoots }) {
  // Cross-session attribution: another task's live repo is theirs, not ours
  // — EXCEPT our own workspace repo (two tasks on the same project are both
  // legitimate; the session cwd is ALWAYS ours, like the default git).
  const foreignRoots = new Set(
    [...foreignCwds(sid, startMs - 2000, stopMs + 2000)]
      .map((c) => repoRootOf(c))
      .filter(Boolean)
      .filter((root) => root !== (cwd ? repoRootOf(cwd) : null)),
  );
  const home = os.homedir();
  const repos = new Map(); // root -> Set(rel)
  const outside = [];
  for (const [abs, ts] of touched) {
    const root = repoRootOf(abs);
    if (!root) {
      // "~" group attribution (0.10.6): a loose file whose LAST touch fell
      // inside ANOTHER top-level session's open interval is that session's
      // write — not ours.
      if (foreignActiveAt(sid, ts)) continue;
      outside.push(abs.startsWith(home + path.sep) ? path.relative(home, abs) : abs);
      continue;
    }
    if (foreignRoots.has(root)) continue; // territory rule missed it; timeline owns it
    if (!repos.has(root)) repos.set(root, new Set());
    repos.get(root).add(path.relative(root, abs));
  }
  for (const root of gitRoots) {
    if (!repos.has(root) && fs.existsSync(root)) repos.set(root, new Set());
  }
  const cwdRoot = cwd ? repoRootOf(cwd) : null;
  if (cwdRoot && !repos.has(cwdRoot)) repos.set(cwdRoot, new Set());
  // ...unless another task OWNS that repo (its cwd, its turn open): drop it.
  for (const root of [...repos.keys()]) if (foreignRoots.has(root)) repos.delete(root);

  const sinceIso = new Date(startMs - 2000).toISOString();
  const untilIso = new Date(stopMs + 2000).toISOString();
  const out = [];
  for (const [root, relSet] of repos) {
    const commitsR = await runGit(
      ["log", "--all", `--since=${sinceIso}`, `--until=${untilIso}`, "-n", String(MAX_TURN_COMMITS), `--format=${LOG_FMT}`],
      { cwd: root },
    );
    const commits = (commitsR.ok && commitsR.out.trim() ? commitsR.out.trim().split("\n") : [])
      .map(parseLogLine)
      .filter(Boolean);
    const stR = await runGit(["status", "--porcelain=v1", "-z", "--untracked-files=all"], { cwd: root });
    // Repos can hold THOUSANDS of untracked junk files (node_modules without a
    // .gitignore — Damian's 2052-file turn). The same noise rules as the tap
    // apply to the dirty list, and a hard cap keeps any repo bounded; the
    // hidden count travels so nothing is silently lost.
    const allDirty = parsePorcelainZ(stR.out).map((f) => ({
      path: f.path,
      status: f.status,
      ...(f.oldPath ? { oldPath: f.oldPath } : {}),
    }));
    const dirty = allDirty.filter((f) => !isTapNoise(f.path)).slice(0, MAX_TURN_DIRTY);
    const dirtyHidden = allDirty.length - dirty.length;
    if (!commits.length && !dirty.length && !relSet.size) continue;
    out.push({
      path: root,
      label: path.basename(root),
      commits,
      dirty,
      ...(dirtyHidden > 0 ? { dirtyHidden } : {}),
    });
  }
  return { repos: out, outside: outside.slice(0, MAX_TURN_OUTSIDE) };
}

// Panel key of a file outside any git repo: home-relative "~/x" when it
// lives under $HOME, its absolute path otherwise.
const outsideKey = (abs, home) => (abs.startsWith(home + path.sep) ? `~/${path.relative(home, abs)}` : abs);

// One touched path OUTSIDE any git repo → its turn-diff entry. The tap's
// recorded paths are untrusted boundary data: they parse ONCE here (fp-kb
// parse-don't-validate) into a shape the rest of the pipeline never re-checks.
// Live files ride ALL-GREEN (status "?" — the pre-turn content is unknowable
// without git), vanished ones ride a content-less note. `home` is injectable
// for tests. Returns null only for empty paths.
export function outsideEntry(raw, home = os.homedir()) {
  const p = String(raw ?? "");
  if (!p) return null;
  // "~/x" is the STORED form (home-relative key): resolve to the real abs —
  // joining home + "~/x" produced home/"~"/x (nonexistent), marking LIVE
  // home files as gone and breaking focus resolution.
  const abs = path.isAbsolute(p)
    ? p
    : p.startsWith("~/")
      ? path.join(home, p.slice(2))
      : path.join(home, p);
  const key = outsideKey(abs, home);
  let gone = true;
  try {
    gone = !fs.statSync(abs).isFile();
  } catch { /* gone: created+deleted inside the window, or never a file */ }
  return {
    status: gone ? "D" : "?",
    path: key,
    repoLabel: OUTSIDE_LABEL,
    repo: home,
    note: gone ? "deleted in the turn (outside git)" : "fuera de git",
    ...(gone ? { gone: true } : {}),
    // Outside files are read live: the disk identity is their content
    // revision for the panel's per-file cache (0.22.1).
    contentRev: statSig(abs),
    _src: { outside: true, abs },
  };
}

// The app's file changes of one turn window, or null when the app has no
// truth for that session (0.10.10). The window is the prompt→stop bracket:
// open at the prompt itself (measured 23/11 on 18 real turns: the first
// checkpoint lands ≥17 s after it, and a band there would let a turn claim
// the previous turn's last writes), closed 2 s past the stop (a row the app
// flushes late still belongs to the turn; the next one writes ≥17 s later).
async function turnItems({ sid, startedAt, stoppedAt, exactStop = false }) {
  const fromMs = Date.parse(startedAt ?? "");
  const toMs = Date.parse(stoppedAt ?? "");
  if (!sid || !Number.isFinite(fromMs) || !Number.isFinite(toMs)) return null;
  // A Stop hook fires before the app flushes its last checkpoint, so tap
  // windows carry a 2 s band past the stop. A window that ends at a steer
  // boundary (or at a checkpoint) must be EXACT: the next segment starts
  // there, and the band would pull its first writes backwards.
  return appTurnFiles({ sid, fromMs, toMs: toMs + (exactStop ? 0 : TURN_GUARD_MS) });
}

async function finalizeWindow(t, { interrupted }) {
  if (!t) return null;
  const stopMs = t.stopMs ?? Date.now();
  // THE TURN'S FILES (0.10.10): when the app knows the session, its own
  // checkpoints ARE the turn's file list — the one its end-of-turn summary
  // shows — read again at every view, so nothing is captured or stored. The
  // tap + git capture stays for sessions the app does not know (bot lines,
  // the rig).
  const appBacked =
    (await turnItems({ sid: t.sid, startedAt: new Date(t.startMs).toISOString(), stoppedAt: new Date(stopMs).toISOString() })) !== null;
  let repos = [];
  let outside = [];
  if (!appBacked) {
    // WINDOW SLICE (L5): with several lanes open the tap sets are shared —
    // each lane finalizes with only the writes inside ITS window (startMs
    // minus the same 2s guard band the git scans use). The shared sets die
    // only when the LAST lane closes, so concurrent windows never starve
    // each other's tap.
    const touched = sliceByWindow(tapTouched.entries(), t.startMs - TURN_GUARD_MS);
    const gitRoots = sliceByWindow(tapGitRoots.entries(), t.startMs - TURN_GUARD_MS).map(([root]) => root);
    ({ repos, outside } = await collectTurnChanges({
      sid: t.sid,
      cwd: t.cwd,
      startMs: t.startMs,
      stopMs,
      touched,
      gitRoots,
    }));
  }
  if (openTurns.size === 0) {
    tapTouched.clear();
    tapGitRoots.clear();
  }
  const rec = {
    // Deterministic per prompt window (0.10.2): keyed by startMs — a window
    // re-finalized by a restart race OVERWRITES the same file instead of
    // piling duplicate records (legacy stopMs-keyed ids never collided).
    id: `${t.startMs.toString(36)}-${(t.sid || "x").slice(0, 8)}`,
    sid: t.sid,
    workspace: t.cwd,
    prompt: t.prompt,
    reply: t.reply ?? "",
    startedAt: new Date(t.startMs).toISOString(),
    stoppedAt: new Date(stopMs).toISOString(),
    ...(interrupted ? { interrupted: true } : {}),
    ...(appBacked ? { source: "app" } : {}),
    repos,
    outside,
  };
  try {
    fs.mkdirSync(TURNS2_DIR, { recursive: true });
    // A zombie's interrupted supersede must never regress a COMPLETED turn
    // (the real stop may have landed first on another process).
    const existing = readTurnFiles().find((r) => r.id === rec.id);
    if (existing && !existing.interrupted && interrupted) {
      log(`turn ${rec.id}: interrupted finalize ignored (already completed)`);
      return existing;
    }
    fs.writeFileSync(path.join(TURNS2_DIR, `${rec.id}.json`), JSON.stringify(rec));
    turnStoreCache = null; // our own write invalidates the cache
  } catch {
    return null;
  }
  log(
    appBacked
      ? `turn ${rec.id}: files according to the app's checkpoints`
      : `turn ${rec.id}: ${repos.length} repo(s), ${repos.reduce((n, r) => n + r.commits.length, 0)} commit(s), ${outside.length} outside git`,
  );
  for (const uri of subs) sendNotification("notifications/resources/updated", { uri });
  return rec;
}

// App checkpoints are the LIVE TURN's content source: every tool write lands
// one artifact under the app's artifacts root (every session, subagents
// included). Watching that root is what makes the turn view reactive by
// itself — notably the "Δ since review" chip, which is a comparison against a
// checkpoint: the workspace watcher never sees a checkpoint of a file outside
// the workspace, and when a write is inside it the checkpoint can land AFTER
// the fs event, so the first refresh would read the old turn. Debounced (one
// tool call can write more than one artifact): ONE re-read per burst.
let appWatcher = null;
let appNotifyTimer = null;
function ensureAppWatcher() {
  if (appWatcher) return;
  const root = artifactsRoot();
  if (!fs.existsSync(root)) return; // fresh install: retried on the next read
  try {
    appWatcher = fs.watch(root, { recursive: true }, (_evt, file) => {
      if (!file || !String(file).endsWith(".json")) return; // WAL/temp noise
      clearTimeout(appNotifyTimer);
      appNotifyTimer = setTimeout(() => {
        appNotifyTimer = null;
        for (const uri of subs) sendNotification("notifications/resources/updated", { uri });
      }, 250);
      appNotifyTimer.unref?.();
    });
    appWatcher.on("error", () => { appWatcher?.close(); appWatcher = null; });
    appWatcher.unref?.();
  } catch {
    /* no artifacts dir / unsupported recursive watch: reads still refresh on events */
  }
}

let inboxWatcher = null;
function ensureInboxWatcher() {
  ensureAppWatcher(); // the dir may appear after boot (first turn of a session)
  if (inboxWatcher) return;
  try {
    fs.mkdirSync(DA_STATE_DIR, { recursive: true });
    initInboxOffset();
    reopenLiveLanes(); // boot heal (once per life): open windows survive the restart
    inboxWatcher = fs.watch(DA_STATE_DIR, (_evt, file) => {
      if (file !== path.basename(TURN_INBOX)) return;
      processInbox().catch(() => {});
    });
    inboxWatcher.on("error", () => {});
    inboxWatcher.unref?.();
  } catch {
    /* no watcher: turn mode still works by reading the index on refresh */
  }
}

// ---- turn store (one JSON per turn, global across sessions) --------------
// The store grows unbounded (4951 files / 73 MB measured 22/11): parsing it
// on EVERY read (~1.1 s synchronous) wedged the single-threaded server —
// tool calls queued behind each other and the panel's buttons froze. Cache
// the parsed records; re-parse only when the directory actually changes
// (mtime + file count + last name — cheap to check, correct for appends,
// deletes and the atomic rm of clearTurns).
let turnStoreCache = null; // { key, recs }
// PER-FILE parse cache (0.11.0): the store holds thousands of records, and a
// new turn changes the directory key — re-parsing ALL of them cost ~2 s on
// the live store, on every turn written. Re-read only the files whose
// mtime/size changed; everything else is reused as the same parsed object.
let turnFileCache = new Map(); // name -> { mtimeMs, size, rec|null }

function turnStoreKey() {
  let st;
  try {
    st = fs.statSync(TURNS2_DIR);
  } catch {
    return "missing";
  }
  let names = [];
  try {
    names = fs.readdirSync(TURNS2_DIR).filter((n) => n.endsWith(".json"));
  } catch {
    return `broken:${st.mtimeMs}`;
  }
  return `${st.mtimeMs}:${names.length}:${names.length ? names[names.length - 1] : ""}`;
}

function readTurnFiles() {
  const key = turnStoreKey();
  if (turnStoreCache?.key === key) return turnStoreCache.recs;
  let names = [];
  try {
    names = fs.readdirSync(TURNS2_DIR).filter((n) => n.endsWith(".json"));
  } catch {
    names = [];
  }
  const alive = new Set(names);
  for (const n of turnFileCache.keys()) if (!alive.has(n)) turnFileCache.delete(n);
  const out = [];
  for (const n of names) {
    const abs = path.join(TURNS2_DIR, n);
    let st;
    try {
      st = fs.statSync(abs);
    } catch {
      turnFileCache.delete(n);
      continue;
    }
    const hit = turnFileCache.get(n);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      if (hit.rec) out.push(hit.rec);
      continue;
    }
    let rec = null;
    try {
      const parsed = JSON.parse(fs.readFileSync(abs, "utf8"));
      if (parsed && parsed.id) rec = parsed;
    } catch { /* corrupt turn: ignored */ }
    turnFileCache.set(n, { mtimeMs: st.mtimeMs, size: st.size, rec });
    if (rec) out.push(rec);
  }
  // Dedupe by (sid, startedAt) (0.10.2): restart/deploy races finalized the
  // SAME prompt window more than once and legacy ids (stopMs-keyed) never
  // collided — the panel showed "Es asi:" three times [translated], most copies
  // stamped interrupted with empty replies. Prefer the completed record; ties → the
  // latest stoppedAt.
  const byKey = new Map();
  for (const rec of out) {
    const k = `${String(rec.sid ?? "")}|${String(rec.startedAt ?? "")}`;
    const prev = byKey.get(k);
    if (!prev) {
      byKey.set(k, rec);
      continue;
    }
    const better =
      (!rec.interrupted && prev.interrupted) ||
      (Boolean(rec.interrupted) === Boolean(prev.interrupted) &&
        Date.parse(rec.stoppedAt ?? "") > Date.parse(prev.stoppedAt ?? ""));
    if (better) byKey.set(k, rec);
  }
  out.length = 0;
  out.push(...byKey.values());
  out.sort((a, b) => Date.parse(b.stoppedAt ?? "") - Date.parse(a.stoppedAt ?? ""));
  turnStoreCache = { key, recs: out };
  return out;
}

// Turns of the session this server serves (0.10.1): the session id arrives
// in _meta["com.zcode/request-context"].session_id on every tools/call
// (panel AND model calls — cached by noteRequestMeta), or via the
// ZCODE_SESSION_ID env (belt-and-braces for a future host stamp). Empty →
// global across sessions (CLI, tests, the e2e rig: unchanged behavior).
let metaSid = "";

export function noteRequestMeta(meta) {
  const sid = String(meta?.["com.zcode/request-context"]?.session_id ?? "").trim();
  if (sid) metaSid = sid;
}

// Tests only: the sticky sid is deliberately never forgotten by product
// code (a request without a sid keeps the last known task); tests that
// simulate several callers need to unwind it between scenarios.
export function resetRequestMetaForTests() {
  metaSid = "";
}

/** The host's stamp for this server: the env stamp, else the last request context. */
export function hostSid() {
  return String(process.env.ZCODE_SESSION_ID ?? "").trim() || metaSid;
}

// The panel's CLAIMED conversation (0.27.2): a panel surface can outlive its
// conversation, so the host keeps stamping the surface's old session on every
// call. When the handshake follows the workspace's live turn it claims that
// session here — a binding stronger than the host stamp, so later tools and
// reads answer for what is on screen.
let claimedSid = "";

/** The conversation this server serves: the panel's claim, else the host's. */
export function boundSid() {
  return claimedSid || hostSid();
}

/** Tests only: drop every open lane (the boot heal must not resurrect them). */
export function resetOpenTurnsForTests() {
  openTurns.clear();
  bootHealed = true;
}

/** Tests only: forget the panel's claim. */
export function resetClaimedSessionForTests() {
  claimedSid = "";
}

// The session a CONVERSATION-scoped read serves (0.27.2): a claimed panel
// conversation wins outright; otherwise the explicit task when it is running,
// else the workspace's NEWEST live conversation, else the explicit task. A
// specific turn id never goes through this: that record belongs to its own
// session, and resolving it elsewhere would lose history.
function servedSid(scopeSid) {
  if (claimedSid) return claimedSid;
  const sid = scopeSid || hostSid();
  if (!sid) return "";
  if (liveLane(sid)) return sid;
  const live = liveTurnFor(openTurns, activeWorkspace);
  return live ? live.sessionId : sid;
}

export function currentSid() {
  if (claimedSid) return claimedSid; // the panel's own conversation wins outright
  return servedSid(hostSid());
}

function sidTurns(scopeSid) {
  const sid = scopeSid || currentSid();
  if (!sid) return readTurnFiles();
  return readTurnFiles().filter((t) => String(t.sid ?? "") === sid);
}

// ---- the app's own turn list joins the tap's (0.19.0) ---------------------
// The tap only records turns that FIRED the prompt hook; the fork skips it for
// background-task notifications, subagent responses and other model-only
// inputs, so those turns were invisible. appTurnRecords derives them from the
// app's own checkpoints (every turn, however it started). Tap turns KEEP their
// ids and prompts (stable, and the reply text lives there); a derived turn is
// added only when its checkpoint window overlaps NO tap turn.
//
// Deleting works on both: a derived turn has no tap file, so the deletion is a
// WINDOW tombstone — any record (tap or derived) whose window overlaps it is
// hidden, which is what keeps the two representations of one turn from
// resurrecting each other.
const DELETED_TURNS = path.join(DA_STATE_DIR, "deleted-turns.json");
let deletedCache = null; // { mtimeMs, rows }

function deletedTurnRows() {
  try {
    const st = fs.statSync(DELETED_TURNS);
    if (deletedCache?.mtimeMs === st.mtimeMs) return deletedCache.rows;
    const rows = JSON.parse(fs.readFileSync(DELETED_TURNS, "utf8"));
    deletedCache = { mtimeMs: st.mtimeMs, rows: Array.isArray(rows) ? rows : [] };
    return deletedCache.rows;
  } catch {
    return [];
  }
}

// Turn windows are HALF-OPEN [start, stop): a steer segment begins exactly
// where its predecessor ended (same instant), and those are different turns.
// A zero-width window has no span of its own — it only matches by id, or when
// a deletion's span strictly contains its instant.
function windowsOverlap(s, e, a, b) {
  if (s === e) return a < s && s < b;
  if (a === b) return s < a && a < e;
  return s < b && a < e;
}

function isDeletedTurn(rec) {
  const s = Date.parse(rec.startedAt ?? "") || 0;
  const e = Date.parse(rec.stoppedAt ?? "") || s;
  return deletedTurnRows().some((t) => {
    if (t.id === rec.id) return true;
    // A deletion belongs to ONE task: another session's turn in the same
    // window is not hidden by it.
    if (t.sid && rec.sid && t.sid !== rec.sid) return false;
    const a = Date.parse(t.startedAt ?? "") || 0;
    const b = Date.parse(t.stoppedAt ?? "") || a;
    return windowsOverlap(s, e, a, b);
  });
}

function tombstoneTurn(rec) {
  const rows = [
    ...deletedTurnRows(),
    { id: rec.id, sid: rec.sid ?? "", startedAt: rec.startedAt, stoppedAt: rec.stoppedAt },
  ];
  fs.mkdirSync(DA_STATE_DIR, { recursive: true });
  fs.writeFileSync(DELETED_TURNS, JSON.stringify(rows));
  deletedCache = null;
}

// ---- turn boundaries (0.25.0) ---------------------------------------------
// A Diff Ask turn is a CHAIN of atomic app turns (one ZCode turnId each), not
// one turnId. The owner owns the end: an answer to the panel's question, or
// the fixed "New turn" button, which records a CUT at the press instant. From
// `joinFromMs` (the first run of this version) on, an undecided boundary
// CONTINUES, so a unit of work stays one turn until the owner says so; older
// boundaries stay split, so the upgrade never rewrites history. State v2:
// { v:2, joinFromMs, decisions:[{sid,turnId,same,atMs}], cuts:[{sid,atMs}] }.
// v1 files (0.24.0, decisions only) migrate in place.
const TURN_STATE_FILE = path.join(DA_STATE_DIR, "turn-decisions.json");
let turnStateCache = null; // { key, state }

function readTurnState() {
  let key = "missing";
  let state = { v: 2, joinFromMs: null, decisions: [], cuts: [] };
  try {
    const st = fs.statSync(TURN_STATE_FILE);
    key = `${st.mtimeMs}:${st.size}`;
    if (turnStateCache?.key === key) return turnStateCache.state;
    const raw = JSON.parse(fs.readFileSync(TURN_STATE_FILE, "utf8"));
    state = {
      v: 2,
      joinFromMs: Number.isFinite(Number(raw?.joinFromMs)) ? Number(raw.joinFromMs) : null,
      decisions: Array.isArray(raw?.decisions) ? raw.decisions : Array.isArray(raw) ? raw : [],
      cuts: Array.isArray(raw?.cuts) ? raw.cuts : [],
    };
  } catch {
    /* missing or unreadable: the empty state; the epoch is set below */
  }
  turnStateCache = { key, state };
  return state;
}

function writeTurnState(state) {
  fs.mkdirSync(DA_STATE_DIR, { recursive: true });
  fs.writeFileSync(TURN_STATE_FILE, JSON.stringify({ v: 2, ...state }));
  turnStateCache = null;
}

// The epoch exists once per install: the first read after this version writes
// it. If the state dir cannot be written, default-continuation stays OFF —
// silently merging history is worse than asking.
function turnState() {
  const state = readTurnState();
  if (Number.isFinite(state.joinFromMs)) return state;
  const next = { ...state, v: 2, joinFromMs: Date.now() };
  try {
    writeTurnState(next);
    return next;
  } catch {
    return { ...next, joinFromMs: Infinity };
  }
}

function recordTurnDecision({ sid, turnId, same }) {
  const state = turnState();
  const decisions = [
    ...state.decisions.filter((d) => !(String(d.sid ?? "") === sid && String(d.turnId ?? "") === turnId)),
    { sid, turnId, same: Boolean(same), atMs: Date.now() },
  ];
  writeTurnState({ ...state, decisions });
}

function recordTurnCut({ sid, atMs = Date.now() }) {
  const state = turnState();
  writeTurnState({ ...state, cuts: [...state.cuts, { sid, atMs }] });
}

function foldTurnDecisions(records) {
  return applyTurnDecisions(records, turnState()).records;
}

// The boundary the panel asks about: after the chain's LAST member while its
// new prompt is running (the live row), or the newest boundary INSIDE the
// chain once the successor landed. A cut after the last member's start closes
// the chain — the owner already said "new turn" — so nothing is pending.
function pendingBoundary(rec, live, state) {
  const keys = Array.isArray(rec.memberKeys) ? rec.memberKeys : [];
  if (!keys.length) return null;
  const sid = String(rec.sid ?? "");
  const lastStart = Date.parse(rec.lastStartedAt ?? rec.startedAt ?? "") || 0;
  if ((state.cuts ?? []).some((c) => String(c.sid ?? "") === sid && Number(c.atMs) > lastStart)) return null;
  const running = live && String(live.sid ?? "") === sid && live.startMs > lastStart;
  const key = running ? keys.at(-1) : keys.length >= 2 ? keys.at(-2) : null;
  if (!key) return null;
  const decided = (state.decisions ?? []).some(
    (d) => String(d.sid ?? "") === sid && String(d.turnId ?? "") === key,
  );
  return { key, decided, running: Boolean(running) };
}

// The tap's record and the app's record of the same turn are two witnesses of
// ONE unit: the tap brings the stable id, the prompt and the hook's reply; the
// app brings the exact cancelled marker (the Stop question), the task title
// (the turn's task label) and an exact stop. A tap record is enriched by the app
// record of the SAME session whose window overlaps it; an app record no tap
// covers stands on its own (background-task turns never fire the prompt hook).
function mergeTurnSources(tap, app) {
  const appBySid = new Map();
  const appWindows = new Map(); // sid → [start, stop]
  for (const r of app ?? []) {
    const list = appBySid.get(r.sid) ?? [];
    list.push(r);
    appBySid.set(r.sid, list);
    const windows = appWindows.get(r.sid) ?? [];
    windows.push([Date.parse(r.startedAt) || 0, Date.parse(r.stoppedAt) || 0]);
    appWindows.set(r.sid, windows);
  }
  const tapWindows = []; // [sid, start, stop, hit]
  const enriched = tap.map((rec) => {
    const start = Date.parse(rec.startedAt ?? "") || 0;
    const stop = Date.parse(rec.stoppedAt ?? "") || start;
    const hit = (appBySid.get(rec.sid) ?? []).find((r) => {
      const s = Date.parse(r.startedAt) || 0;
      const e = Date.parse(r.stoppedAt) || s;
      return windowsOverlap(s, e, start, stop);
    });
    tapWindows.push([rec.sid, start, stop]);
    return hit
      ? { ...rec, cancelled: hit.cancelled, taskTitle: hit.taskTitle, appTurnId: hit.id }
      : rec;
  });
  const extra = (app ?? []).filter((r) => {
    const s = Date.parse(r.startedAt) || 0;
    const e = Date.parse(r.stoppedAt) || s;
    return !tapWindows.some(
      ([sid, a, b]) => sid === r.sid && windowsOverlap(s, e, a, b),
    );
  });
  return [...enriched, ...extra.map((r) => ({ ...r, appTurnId: r.id }))];
}

async function sidTurnsAsync(scopeSid) {
  const sid = scopeSid || currentSid();
  const tap = sidTurns(scopeSid);
  if (!sid) return tap.filter((t) => !isDeletedTurn(t));
  const app = (await appTurnRecords({ sid })) ?? [];
  return foldTurnDecisions(mergeTurnSources(tap, app))
    .filter((t) => !isDeletedTurn(t))
    .sort((a, b) => Date.parse(b.stoppedAt) - Date.parse(a.stoppedAt));
}

// A running turn of the panel's own session is the LIVE row, never a chain
// member. Excluding it BEFORE the fold is what keeps the previous work on the
// list while the new prompt runs: folding it first made the post-fold filter
// drop the whole chain (the running member spoiled the chain's stop).
// A record that STARTS with the live prompt is the same turn's own app row
// (the opener message, persisted around the hook's instant): it belongs to
// the live lane too, or a prompt that wrote nothing yet would be BOTH the live
// row and a zero-width member of the chain it is still asking about — and the
// banner would report a finished boundary instead of a running one.
function isRunningRecord(rec, live) {
  if (!live || String(rec.sid ?? "") !== String(live.sid ?? "")) return false;
  const start = Date.parse(rec.startedAt ?? "") || 0;
  if (start >= live.startMs - 1000) return true;
  return (Date.parse(rec.stoppedAt ?? "") || 0) > live.startMs + 2000;
}

// The identity-less read (CLI, tests, the e2e rig): every task's turns. The
// app panel always knows its sid, so it never takes this path.
async function allTurnsAsync({ liveSid = "" } = {}) {
  const tap = readTurnFiles();
  const app = (await appTurnRecordsAll()) ?? [];
  const live = liveSid ? liveLane(liveSid) : null;
  const raw = mergeTurnSources(tap, app);
  return foldTurnDecisions(live ? raw.filter((r) => !isRunningRecord(r, live)) : raw)
    .filter((t) => !isDeletedTurn(t))
    .sort((a, b) => Date.parse(b.stoppedAt) - Date.parse(a.stoppedAt));
}

// The Turns tab is the CALLING conversation's history (0.27.0): every row is
// this session's own turn — the tap's and the app's — and another task's turn
// is not this conversation's, so it is never listed, opened or deleted from
// here. The running turn is the live row: excluded before the fold, exactly
// as the panel renders it. No sid = no conversation to scope, so the global
// read above keeps the CLI/tests behavior.
async function sessionTurnsAsync(scopeSid) {
  const sid = scopeSid || currentSid();
  if (!sid) return allTurnsAsync({ liveSid: liveLane("")?.sid ?? "" });
  const live = liveLane(sid);
  const raw = mergeTurnSources(sidTurns(sid), (await appTurnRecords({ sid })) ?? []);
  const ended = live ? raw.filter((r) => !isRunningRecord(r, live)) : raw;
  return foldTurnDecisions(ended)
    .filter((t) => !isDeletedTurn(t))
    .sort((a, b) => Date.parse(b.stoppedAt) - Date.parse(a.stoppedAt));
}

// The CHAIN of the OPEN turn (0.27.1). Denotation: `latest` is the open turn,
// and the open turn is the running prompt PLUS every ended record the boundary
// laws join it to — one chain, by the same K1–K7 laws the saved list obeys.
// The pure fold runs here with the live prompt as its newest, zero-width
// record, so the default (continue) keeps the work already on screen when the
// owner writes the next prompt, and only a cut or an explicit "new" answer
// starts the view at the new prompt. Without this, the live view was the
// newest prompt's WINDOW alone: every file vanished until the prompt landed.
async function liveChain(lane) {
  const startedAt = new Date(lane.startMs).toISOString();
  const stub = { id: "latest", sid: lane.sid, prompt: lane.prompt, startedAt, stoppedAt: startedAt };
  if (!lane.sid) return stub;
  const raw = mergeTurnSources(sidTurns(lane.sid), (await appTurnRecords({ sid: lane.sid })) ?? []);
  const ended = raw.filter((r) => !isRunningRecord(r, lane)).filter((r) => !isDeletedTurn(r));
  const chains = applyTurnDecisions([...ended, stub], turnState()).records;
  return chains.find((c) => (c.memberIds ?? [c.id]).includes("latest")) ?? stub;
}

function turnFileCount(rec) {
  // The outside count rides the same read-time noise drop as buildTurnDiff
  // (0.10.9): old records stored daemon plumbing — the list row must not
  // advertise 300 files the view will never show.
  let n = 0;
  for (const o of rec.outside ?? []) {
    const rel = homeRelOutside(o?.path ?? o);
    if (rel === null || !isTapNoise(rel)) n++;
  }
  for (const r of rec.repos ?? []) n += (r.commits?.length ?? 0) + (r.dirty?.length ?? 0);
  return n;
}

// Builds the panel entries for a turn: every commit hunk and every dirty file
// of every repo touched in the window, namespaced as "<repo label>/<path>"
// (the panel keys sections by path, and two repos can hold the same rel path),
// then the files touched OUTSIDE any git repo (all-green group). Content rides
// the shared bounded pool (mapPool + budget via enrichFiles).
// Per-file content readers of the CAPTURE model (sessions the app does not
// know): before/after from git or the work tree. Shared by the full build
// (enrichFiles) and the on-demand single-file read (buildTurnFile), so the
// two can never disagree about one file's content.
function turnReaders() {
  return {
    getBefore: (f) =>
      f._src.outside
        ? Promise.resolve(null)
        : f._src.dirty
          ? f.status === "A" || f.status === "?"
            ? Promise.resolve(null)
            : gitShow("HEAD", f._src.oldRel ?? f._src.rel, f.repo)
          : gitShow(`${f._src.commit}^`, f._src.oldRel ?? f._src.rel, f.repo).then((c) => c ?? ""),
    getAfter: (f) =>
      f._src.outside
        ? f.gone
          ? Promise.resolve(null)
          : Promise.resolve(readAbsFile(f._src.abs))
        : f._src.dirty
          ? f.status === "D"
            ? Promise.resolve(null)
            : Promise.resolve(readWorkFile(f._src.rel, f.repo))
          : gitShow(f._src.commit, f._src.rel, f.repo).then((c) => c ?? ""),
  };
}

async function turnEntries(repos, outside = [], { withContent = true } = {}) {
  const entries = [];
  const numstat = new Map();
  const seen = new Set();
  // The per-commit git reads run in the shared bounded pool (audit wave 5):
  // serial issue made an N-commit turn cost N× the latency. Fetch in
  // parallel, assemble in ORDER — the dedupe (first repo wins) and the
  // panel's section order stay byte-identical.
  const commitsOf = [];
  for (const r of repos) for (const c of r.commits ?? []) commitsOf.push({ r, c });
  const fetched = new Map();
  await mapPool(commitsOf, TURN_GIT_POOL, async ({ r, c }) => {
    // -z: parseNameStatusZ speaks NUL-separated records
    let nsR = await runGit(["diff", "--name-status", "-z", "-M", `${c.hash}^`, c.hash], { cwd: r.path });
    if (!nsR.ok) {
      nsR = await runGit(["diff", "--name-status", "-z", "-M", EMPTY_TREE, c.hash], { cwd: r.path });
    }
    const numR = await runGit(["diff", "--numstat", "-M", `${c.hash}^`, c.hash], { cwd: r.path });
    fetched.set(`${r.path}\0${c.hash}`, { nsR, nums: numstatMapOf(numR.ok ? numR.out : "") });
  });
  for (const r of repos) {
    const label = r.label ?? path.basename(r.path);
    const root = r.path;
    for (const c of r.commits ?? []) {
      const got = fetched.get(`${root}\0${c.hash}`) ?? { nsR: { ok: false, out: "" }, nums: new Map() };
      for (const f of parseNameStatusZ(got.nsR.out)) {
        const key = `${label}/${f.path}`;
        if (seen.has(key)) continue;
        seen.add(key);
        entries.push({
          status: f.status, path: key,
          ...(f.oldPath ? { oldPath: `${label}/${f.oldPath}` } : {}),
          repo: root, repoLabel: label, commit: c.short, note: `commit ${c.short} · ${c.subject}`,
          // The content behind a deferred entry is the blob at THIS commit —
          // immutable, so its identity is the commit itself (0.22.1).
          contentRev: `c:${c.hash}`,
          _src: { commit: c.hash, rel: f.path, oldRel: f.oldPath, abs: path.join(root, f.path) },
        });
        const n = got.nums.get(f.path);
        if (n) numstat.set(key, n);
      }
    }
    for (const f of r.dirty ?? []) {
      const key = `${label}/${f.path}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push({
        status: f.status, path: key,
        ...(f.oldPath ? { oldPath: `${label}/${f.oldPath}` } : {}),
        repo: root, repoLabel: label, note: "uncommitted",
        // A dirty file's content is the LIVE work tree: its disk identity is
        // the revision the panel's per-file cache must not outlive (0.22.1).
        contentRev: statSig(path.join(root, f.path)),
        _src: { dirty: true, rel: f.path, oldRel: f.oldPath, abs: path.join(root, f.path) },
      });
    }
    // counts for the dirty side: one numstat vs HEAD per repo (untracked files
    // fall back to content-length counting inside enrichFiles)
    if ((r.dirty ?? []).length) {
      const dnR = await runGit(["diff", "--numstat", "-M", "HEAD"], { cwd: root });
      const dnums = numstatMapOf(dnR.ok ? dnR.out : "");
      for (const f of r.dirty ?? []) {
        const n = dnums.get(f.path);
        const key = `${label}/${f.path}`;
        if (n && !numstat.has(key)) numstat.set(key, n);
      }
    }
  }
  // Files OUTSIDE any git repo, LAST so their group header closes the list
  // (the panel renders the "~" group as "Outside git").
  for (const raw of outside) {
    const e = outsideEntry(raw);
    if (e && !seen.has(e.path)) {
      seen.add(e.path);
      entries.push(e);
    }
  }
  await enrichFiles({
    entries,
    numstat,
    ...turnReaders(),
    buildPatches: null,
    cwd: activeWorkspace,
    withContent,
  });
  // Outside files whose content didn't fit the budget (or is binary): no text
  // can ride — flag binary so the panel shows its honest plain-note instead of
  // an empty diff box. In LIGHT mode nothing was read: the file is deferred,
  // and the per-file read reports binary/too-big then.
  if (withContent) {
    for (const f of entries) {
      if (f._src?.outside && !f.gone && f.after === undefined) f.binary = true;
    }
  }
  return entries;
}

// Repo root of an app-checkpoint path. repoRootOf needs the tree on disk, but
// a subagent's worktree is often GONE by the time the history is read (wt-done
// removes it after the merge) — the path convention itself is then the root:
// <parent>/.worktrees/<repo>-<slug>, the same label the live worktree had.
// Without it a vanished worktree's files fell into the "~" (Outside git)
// group, which told the wrong story about them.
function turnRepoRoot(abs) {
  const root = repoRootOf(abs);
  if (root) return root;
  const marker = `${path.sep}.worktrees${path.sep}`;
  const at = String(abs).indexOf(marker);
  if (at < 0) return null;
  const rest = String(abs).slice(at + marker.length).split(path.sep)[0];
  return rest ? String(abs).slice(0, at + marker.length + rest.length) : null;
}

// Items of an app-backed turn → repo groups in display order: repos by
// first appearance, files outside any repo LAST under the "~" pseudo-repo.
function appTurnGroups(items) {
  const groups = new Map(); // label -> { label, path, items[] }
  for (const item of items) {
    const root = turnRepoRoot(item.path);
    const label = root ? path.basename(root) : OUTSIDE_LABEL;
    const group = groups.get(label) ?? { label, path: root ?? os.homedir(), items: [] };
    group.items.push(item);
    groups.set(label, group);
  }
  return [...groups.values()].sort(
    (a, b) => Number(a.label === OUTSIDE_LABEL) - Number(b.label === OUTSIDE_LABEL),
  );
}

// Panel entries for an app-backed turn (0.10.10): one per item, grouped by
// repo and namespaced "<label>/<rel>" — the capture model's layout, so the
// panel's repo → folder → file grouping works unchanged. Content is the
// app's own first-before → final-after; the shared enrichFiles applies the
// payload budget and carries the app's counts through its numstat seam.
async function appTurnEntries(items, { withContent = true } = {}) {
  const ordered = appTurnGroups(items);
  const entries = [];
  const numstat = new Map();
  const home = os.homedir();
  for (const g of ordered)
    for (const item of g.items) {
      const key = g.label === OUTSIDE_LABEL ? outsideKey(item.path, home) : `${g.label}/${path.relative(g.path, item.path)}`;
      numstat.set(key, { added: String(item.additions), deleted: String(item.deletions) });
      entries.push({
        status: item.before === null ? "A" : "M",
        path: key,
        repo: g.path,
        repoLabel: g.label,
        note: `${item.writeCount} escritura${item.writeCount === 1 ? "" : "s"} · ${item.toolNames.join(" + ")}`,
        // Each checkpoint is one write: the count is the app's cheap identity
        // of the content, so a light entry's cached text dies on the next one.
        contentRev: `w:${item.writeCount}`,
        _src: { app: true, abs: item.path, item },
        // Nothing to show (the app kept no final content and its patch
        // cannot rebuild it): the honest plain note, not an empty diff box.
        ...(item.after === undefined ? { binary: true } : {}),
      });
    }
  await enrichFiles({
    entries,
    numstat,
    getBefore: (f) => Promise.resolve(f._src.item.before),
    getAfter: (f) => Promise.resolve(f._src.item.after ?? null),
    buildPatches: null,
    cwd: activeWorkspace,
    withContent,
  });
  return { entries, repos: ordered.map((g) => ({ label: g.label, path: g.path, files: g.items.length })) };
}

// ---- panel focus (the fork's end-of-turn file click) ---------------------
// The fork calls get_turn_diff { turn, focus } when the user clicks a file in
// the turn-end summary. The request parks here (TTL'd, one-shot) and resolves
// to an entry key at the next PANEL read of that turn (payload.focusPath);
// every other payload carries pendingTurnFocus so the panel switches views
// first. The tool-call build itself does NOT resolve (it would consume the
// focus before the panel ever reads it).
const FOCUS_TTL_MS = 30_000;
let pendingFocus = null; // { abs, turn, atMs } | null

export function requestTurnFocus(rawPath, turn = "latest", atMs = Date.now()) {
  const raw = String(rawPath ?? "").trim();
  if (!raw) return { ok: false, message: "empty focus" };
  pendingFocus = {
    abs: path.resolve(raw.replace(/^~(?=\/|$)/, os.homedir())),
    turn: String(turn || "latest"),
    atMs,
  };
  for (const uri of subs) sendNotification("notifications/resources/updated", { uri });
  return { ok: true };
}

// Hint for payloads that are NOT the focused turn: the panel switches views.
// Peeks without consuming — only the focused turn's read consumes.
function peekPendingTurnFocus() {
  if (!pendingFocus) return null;
  if (Date.now() - pendingFocus.atMs > FOCUS_TTL_MS) {
    pendingFocus = null;
    return null;
  }
  return { turn: pendingFocus.turn };
}

function sameFile(a, b) {
  if (a === b) return true;
  try {
    return fs.realpathSync(a) === fs.realpathSync(b);
  } catch {
    return false;
  }
}

// Diff of a turn: "latest" = LIVE turn (window open until now);
// an id = saved turn. Multi-repo: every file travels with repoLabel.
// withContent:false is the panel's light read (0.11.0): file headers and
// counts only — the heavy before/after rides a per-file read when the user
// reaches it (`buildTurnFile`), so switching turns never moves megabytes.
export async function buildTurnDiff(id, opts = {}) {
  return (await buildTurnBundle(id, opts)).payload;
}

async function buildTurnBundle(id, { workspace = activeWorkspace, resolveFocus = true, sid: scopeSid, withContent = true } = {}) {
  let rec;
  let isLive = false;
  // scopeSid: the panel's EXPLICIT task (diff://turn/<id>?sid=…) — see listTurns.
  // `latest` is a CONVERSATION-scoped read (the open turn): an ended binding
  // follows the workspace's NEWEST live conversation (0.27.2). A SPECIFIC id
  // keeps its own session — that record is the conversation's history.
  const sid = id === "latest" ? servedSid(scopeSid) : scopeSid || currentSid();
  // The live turn only serves THIS session (0.10.1); a foreign open turn is
  // someone else's "latest" — fall through to the saved per-session list.
  const lane = id === "latest" ? await liveTurn(sid) : null;
  // A turn's files (0.10.10): { source: "app", items } — the app's own
  // truth, the list its end-of-turn summary shows — or { source: "capture",
  // repos, outside } for sessions the app does not know.
  let source;
  if (id === "latest" && lane) {
    isLive = true;
    const stopMs = Date.now();
    // The open turn is the CHAIN the running prompt belongs to (0.27.1): the
    // next prompt continues it by default, so the live view keeps the work
    // already on screen while the new prompt runs. Answering "new" (or the
    // fixed button) cuts the prompt out, and only then does the view start
    // at it.
    const chain = await liveChain(lane);
    const startedAt = chain.startedAt ?? new Date(lane.startMs).toISOString();
    const startMs = Date.parse(startedAt) || lane.startMs;
    const stoppedAt = new Date(stopMs).toISOString();
    // The open turn grows while the agent works: the app persists a
    // checkpoint as each write lands, so the live view is what was written so far.
    const items = await turnItems({ sid: lane.sid, startedAt, stoppedAt });
    source = items
      ? { source: "app", items }
      : {
          source: "capture",
          ...(await collectTurnChanges({
            sid: lane.sid,
            cwd: lane.cwd,
            startMs,
            stopMs,
            // WINDOW SLICE (L5): only the writes inside THIS chain's window.
            touched: sliceByWindow(tapTouched.entries(), startMs - TURN_GUARD_MS),
            gitRoots: sliceByWindow(tapGitRoots.entries(), startMs - TURN_GUARD_MS).map(([root]) => root),
          })),
        };
    rec = { id: "latest", workspace: lane.cwd, prompt: chain.prompt || lane.prompt, startedAt, stoppedAt };
  } else {
    // This conversation's turns only (0.27.0): an id from another task does
    // not resolve here — it is not this conversation's turn, and the panel
    // must not show it. The calling session's running turn is the live row,
    // never a folded member — the same exclusion listTurns counts files with.
    const saved = await sessionTurnsAsync(sid);
    // A turnId inside a chain resolves to the chain: the fork's end-of-turn
    // file click names the CONTRIBUTION's turnId, and folding it must not make
    // the click land on "unknown turn".
    rec = saved.find((t) => t.id === id)
      ?? saved.find((t) => (t.memberIds ?? []).includes(id) || (t.memberKeys ?? []).includes(id))
      ?? null;
    if (!rec && id === "latest") {
      // no open turn (for this session): THIS session's last saved turn —
      // never another task's.
      const mine = sid ? saved.filter((t) => String(t.sid ?? "") === sid) : saved;
      rec = mine[0] ?? null;
    }
    // Read-time attribution (0.10.6): records stored BEFORE the territory
    // rules carry repos captured machine-wide — drop repos that are OTHER
    // top-level sessions' cwd with overlapping windows, so old records
    // render clean without migrating the 8000-file store. The record's OWN
    // workspace repo is NEVER dropped (0.10.6b: two tasks on the same
    // project are both legitimate — consecutive same-repo turns were going
    // empty).
    if (rec) {
      const recStart = Date.parse(rec.startedAt ?? "") || 0;
      const recStop = Date.parse(rec.stoppedAt ?? "") || Date.now();
      const ivs = foreignCwds(String(rec.sid ?? ""), recStart, recStop);
      const ownRoot = rec.workspace ? repoRootOf(rec.workspace) : null;
      if (ivs.size) {
        const foreignRoots = new Set(
          [...ivs].map((c) => repoRootOf(c)).filter(Boolean).filter((root) => root !== ownRoot),
        );
        if (foreignRoots.size)
          rec = { ...rec, repos: (rec.repos ?? []).filter((r) => !foreignRoots.has(r.path)) };
      }
      // Read-time noise drop (0.10.9): records stored BEFORE the ~/.zcode
      // allow-list carry daemon plumbing in their outside list (bot state,
      // locks, recorder, diagnostics, artifacts) — the same isTapNoise
      // predicate filters them at read, so old records render clean without
      // migrating the store. Outside paths are "~/rel" or absolute.
      const outside = (rec.outside ?? []).filter((o) => {
        const rel = homeRelOutside(o?.path ?? o);
        return rel === null || !isTapNoise(rel);
      });
      if (outside.length !== (rec.outside ?? []).length) rec = { ...rec, outside };
    }
    if (!rec) {
      if (id !== "latest")
        return {
          entries: [],
          payload: { error: "unknown_turn", message: `I could not find turn "${id}".`, workspace, files: [], fileCount: 0 },
        };
      return {
        entries: [],
        payload: {
          error: "no_turns",
          message: "No turns recorded yet. Every message in the session opens a turn and closes it when the answer ends.",
          workspace,
          files: [],
          fileCount: 0,
        },
      };
    }
    // Records stored before 0.10.10 carry the captured repos; the app's
    // truth still wins whenever it has the session.
    const items = await turnItems(rec);
    source = items ? { source: "app", items } : { source: "capture", repos: rec.repos ?? [], outside: rec.outside ?? [] };
  }
  const { entries, repos: appRepos } =
    source.source === "app"
      ? await appTurnEntries(source.items, { withContent })
      : { entries: await turnEntries(source.repos, source.outside, { withContent }), repos: null };
  const pruned = pruneList(entries, false);
  // Reviewed flags ride the headers (0.20.0). Light payloads resolve content
  // ONLY for paths that already carry a mark, so laziness is preserved.
  await annotateReviewedTurnEntries(pruned.files);
  // The light read hands the panel the headers and keeps the entries HERE:
  // the per-file read (`buildTurnFile`) picks the content out of this cache.
  if (!withContent) rememberTurnEntries(turnCacheKey(id, scopeSid, workspace), entries);
  // Focus resolution (one-shot): the click's absolute path → the entry key the
  // panel can scroll to. Consumed here so later refreshes don't re-scroll.
  let focusPath = null;
  if (resolveFocus && pendingFocus) {
    if (Date.now() - pendingFocus.atMs > FOCUS_TTL_MS) {
      pendingFocus = null;
    } else if (pendingFocus.turn === id) {
      const hit = entries.find((f) => f._src?.abs && sameFile(f._src.abs, pendingFocus.abs));
      if (hit) {
        focusPath = hit.path;
        pendingFocus = null;
      }
    }
  }
  const atLabel = String(rec.startedAt ?? "").slice(11, 16);
  const outsideCount = (source.outside ?? []).length;
  const payload = {
    workspace: rec.workspace || workspace,
    head: "",
    mode: "turn",
    ...(focusPath ? { focusPath } : {}),
    // The panel is reading a DIFFERENT turn than the focused one: hint the
    // switch (the focused turn's own read resolves focusPath).
    ...(resolveFocus && pendingFocus && pendingFocus.turn !== id
      ? { pendingTurnFocus: { turn: pendingFocus.turn } }
      : {}),
    turn: {
      id: rec.id,
      at: rec.startedAt,
      stoppedAt: rec.stoppedAt,
      prompt: rec.prompt,
      reply: rec.reply ?? "",
      isLive,
      interrupted: Boolean(rec.interrupted),
      // "app": the app's own file list (its end-of-turn summary); "capture": repos and loose files captured by the tap.
      source: source.source,
      repos:
        appRepos ??
        [
          ...(source.repos ?? []).map((r) => ({
            label: r.label,
            path: r.path,
            commits: (r.commits ?? []).length,
            dirty: (r.dirty ?? []).length,
            ...(r.dirtyHidden ? { dirtyHidden: r.dirtyHidden } : {}),
          })),
          // The pseudo-repo for files touched outside git (header "Outside git").
          ...(outsideCount
            ? [{ label: OUTSIDE_LABEL, path: os.homedir(), commits: 0, dirty: 0, outside: outsideCount }]
            : []),
        ],
      outside: source.outside ?? [],
    },
    baseLabel: `turn ${atLabel}`,
    snapshotAt: rec.startedAt,
    dirty: entries.length > 0,
    truncated: pruned.truncated,
    fileCount: entries.length,
    // LIGHT payload: headers only + a `deferred` flag per file whose content
    // the panel must request (`diff://file/…?path=`). `_src` is internal
    // (it carried the app item — before/after TWICE in the old payload) and
    // never rides the wire.
    ...(withContent ? {} : { light: true }),
    files: pruned.files.map(({ _src, ...f }) => ({
      ...f,
      // The copy button's truth (0.18.0): the entry's own absolute path.
      absPath: _src?.abs ?? "",
      ...(withContent ? {} : f.binary || f.gone ? {} : { deferred: true }),
    })),
    generatedAt: new Date().toISOString(),
  };
  return { payload, entries };
}

// ---- light turns: the per-file read (0.11.0) ----------------------------
// The light payload's cache: the parsed turn entries (with their internal
// `_src`) of the last few turns. A per-file read is then a find + one file's
// content, never a whole-turn rebuild.
const TURN_ENTRY_MAX = 6;
const TURN_ENTRY_TTL_MS = 30_000;
const turnEntryCache = new Map(); // key -> { at, entries }

function turnCacheKey(id, scopeSid, workspace) {
  return `${workspace ?? ""}\0${id}\0${scopeSid || currentSid()}`;
}

function rememberTurnEntries(key, entries) {
  turnEntryCache.delete(key);
  turnEntryCache.set(key, { at: Date.now(), entries });
  while (turnEntryCache.size > TURN_ENTRY_MAX) turnEntryCache.delete(turnEntryCache.keys().next().value);
}

// The one content resolution shared by the per-file read and the review
// annotation: app checkpoints answer from their own before/after, capture
// entries from the work tree/git.
async function turnEntryContent(entry) {
  if (entry._src?.app) {
    const item = entry._src.item;
    return {
      path: entry.path,
      before: item.before ?? null,
      after: item.after ?? null,
      ...(item.after === undefined ? { binary: true } : {}),
    };
  }
  if (entry.gone) return { path: entry.path, before: null, after: null, gone: true };
  const readers = turnReaders();
  const before = entry.status === "A" || entry.status === "?" ? null : await readers.getBefore(entry);
  const after = entry.status === "D" ? null : await readers.getAfter(entry);
  return {
    path: entry.path,
    before,
    after,
    ...(before === null && after === null ? { binary: true } : {}),
  };
}

// Reviewed flags for a turn view. A LIGHT payload carries no content, so the
// content is resolved ONLY for paths that already have a reviewed mark: a
// fresh checklist pays zero reads, and an unreviewed file stays deferred.
async function annotateReviewedTurnEntries(entries) {
  await mapPool(entries, ENRICH_CONCURRENCY, async (entry) => {
    const abs = entry._src?.abs ?? "";
    if (!abs || !reviewStore.hasAny(abs)) {
      entry.reviewed = false;
      entry.reviewStale = false;
      return;
    }
    const c = await turnEntryContent(entry);
    const sig = reviewSigOf({ after: c.after, status: entry.status, gone: entry.gone ?? c.gone, abs });
    entry.reviewed = reviewStore.has(abs, sig);
    // Backfill, same rule as the working view: a mark without a baseline that
    // names this text gets one now, so the next change shows a delta.
    if (entry.reviewed && reviewStore.snapshot(abs) === null && reviewStore.canSnapshot(c.after)) {
      reviewStore.mark(abs, sig, c.after);
    }
    entry.reviewStale = !entry.reviewed && reviewStore.snapshot(abs) !== null;
  });
  return entries;
}

/**
 * One file's content of a turn, on demand (the light payload's other half).
 * App-backed turns answer from the app's own before/after; capture turns run
 * the same readers the full build used. Degrades to an honest `error` — the
 * panel shows a note, never a broken diff.
 * @returns {Promise<{path:string, before:string|null, after:string|null, binary?:boolean, gone?:boolean, error?:string, message?:string}>}
 */
export async function buildTurnFile(id, filePath, { workspace = activeWorkspace, sid: scopeSid } = {}) {
  const key = turnCacheKey(id, scopeSid, workspace);
  let bundle = turnEntryCache.get(key);
  if (!bundle || Date.now() - bundle.at > TURN_ENTRY_TTL_MS) {
    await buildTurnBundle(id, { workspace, sid: scopeSid, withContent: false, resolveFocus: false });
    bundle = turnEntryCache.get(key);
  }
  const entry = bundle?.entries.find((e) => e.path === filePath);
  if (!entry) return { error: "unknown_file", path: filePath, content: true, message: `The turn does not have the file "${filePath}".` };
  if (entry._content) return entry._content;
  const content = await turnEntryContent(entry);
  content.content = true; // marks a per-file payload (never a view)
  entry._content = content;
  return content;
}

// ---- turn list pagination ------------------------------------------------
// 2000+ stored turns used to ride ONE payload with FULL prompts — megabytes
// per reactive read, the panel choked. Now: newest first (live turn on top),
// slices of `limit` + hasMore, and summaries are PREVIEWS (first line, capped)
// — the full prompt lives in the turn's diff payload (buildTurnDiff).
const TURN_PAGE = 20;
const TURN_PREVIEW_MAX = 300;

// Repos an app-backed turn wrote in ("~" for files outside any repo) — the
// same groups its view will show.
const appRepoCount = (items) => appTurnGroups(items).length;

export async function listTurns({ skip = 0, limit = TURN_PAGE, sid: scopeSid } = {}) {
  // scopeSid: the panel's EXPLICIT task (turn://list?sid=…) — resources/read
  // carries no request context, and the cached sid is whoever called any
  // tool last; the panel's view must follow ITS OWN task, always (0.10.8).
  // The LIST is that conversation's history (0.27.0): another task's turns
  // never appear here, and the sid also decides which open turn is "live".
  // An ENDED binding follows the workspace's NEWEST live conversation (0.27.2
  // — the panel surface outlived its conversation): the list shows what the
  // user is actually watching instead of a dead task's history.
  const sid = servedSid(scopeSid);
  const live = await liveTurn(sid);
  // The running turn of THIS conversation is the live row (sessionTurnsAsync
  // excludes it before the fold); every listed record is a closed turn of it.
  const recs = await sessionTurnsAsync(sid);
  const total = recs.length + (live ? 1 : 0);
  const from = Math.max(0, Math.min(Number(skip) || 0, total));
  const lim = Math.max(1, Math.min(Number(limit) || TURN_PAGE, 100));
  const preview = (s) => String(s ?? "").split("\n")[0].slice(0, TURN_PREVIEW_MAX);
  const taskOf = (t) => String(t.taskTitle || (t.workspace ? path.basename(String(t.workspace)) : ""));
  // One open turn per session asks: the chain that contains the newest start.
  // Its pending boundary is the newest new start — the live row while it runs,
  // or the last member that landed once it stopped. Older chains are history:
  // their boundaries were answered, cut, or defaulted.
  const state = turnState();
  const newestBySid = new Map();
  for (const r of recs) {
    const k = String(r.sid ?? "");
    const at = Date.parse(r.lastStartedAt ?? r.startedAt ?? "") || 0;
    const cur = newestBySid.get(k);
    if (!cur || at > (Date.parse(cur.lastStartedAt ?? cur.startedAt ?? "") || 0)) newestBySid.set(k, r);
  }
  const ask = new Set(); // the open chains whose newest boundary waits
  for (const r of recs) {
    if (newestBySid.get(String(r.sid ?? "")) !== r) continue;
    const p = pendingBoundary(r, live, state);
    if (p && !p.decided) ask.add(r);
  }
  const at = async (i) => {
    if (live && i === 0)
      return {
        id: "latest",
        at: new Date(live.startMs).toISOString(),
        stoppedAt: "",
        prompt: preview(live.prompt),
        reply: "",
        workspace: live.cwd,
        task: taskOf({ workspace: live.cwd }),
        repoCount: 0,
        fileCount: 0,
        isLive: true,
        interrupted: false,
        cancelled: false,
        needsTurnDecision: false,
      };
    const t = recs[i - (live ? 1 : 0)];
    // The row counts what the turn's view will show (0.10.10): the app's
    // file list when it has the session, the captured repos otherwise.
    const items = await turnItems(t);
    return {
      id: t.id,
      at: t.startedAt,
      stoppedAt: t.stoppedAt,
      prompt: preview(t.prompt),
      reply: preview(t.reply),
      workspace: t.workspace,
      task: taskOf(t),
      repoCount: items ? appRepoCount(items) : (t.repos ?? []).length,
      fileCount: items ? items.length : turnFileCount(t),
      isLive: false,
      interrupted: Boolean(t.interrupted),
      cancelled: Boolean(t.cancelled),
      needsTurnDecision: ask.has(t),
    };
  };
  const turns = [];
  for (let i = from; i < total && turns.length <= lim; i++) turns.push(await at(i));
  const hasMore = turns.length > lim;
  // sessionFilter: the panel renders "· this task" when non-null (0.10.1).
  return { count: total, skip: from, limit: lim, hasMore, sessionFilter: sid || null, turns: turns.slice(0, lim) };
}

// The panel's live boundary state, in ONE cheap read of ITS session (not the
// all-sessions list): the pending "same or new?" question and a manual cut
// whose new turn has not started yet. The panel polls this on every turn
// event and renders it as a banner in every view — the question used to live
// only inside the turns LIST, so a user watching a turn diff never saw it.
export async function turnStatus({ sid: scopeSid } = {}) {
  // The panel's banner follows the conversation it shows (0.27.2): an ended
  // binding still names the workspace's NEWEST live conversation, so the
  // "same or new?" question is not lost behind a stopped task.
  const sid = servedSid(scopeSid);
  if (!sid) return { sid: null, ask: null, newTurnAt: null };
  const live = liveLane(sid);
  const tap = sidTurns(sid);
  const app = (await appTurnRecords({ sid })) ?? [];
  const raw = mergeTurnSources(tap, app);
  const ended = live ? raw.filter((r) => !isRunningRecord(r, live)) : raw;
  const recs = foldTurnDecisions(ended).filter((t) => !isDeletedTurn(t));
  const startedAt = (r) => Date.parse(r.lastStartedAt ?? r.startedAt ?? "") || 0;
  const mine = recs.filter((r) => String(r.sid ?? "") === sid);
  const newest = mine.reduce((a, b) => (!a || startedAt(b) > startedAt(a) ? b : a), null);
  const pending = newest ? pendingBoundary(newest, live, turnState()) : null;
  const ask = pending && !pending.decided
    ? {
        turn: newest.id,
        at: pending.running && live ? new Date(live.startMs).toISOString() : newest.lastStartedAt,
        running: Boolean(pending.running),
      }
    : null;
  const state = turnState();
  const cutAt = (state.cuts ?? [])
    .filter((c) => String(c.sid ?? "") === sid)
    .map((c) => Number(c.atMs))
    .filter(Number.isFinite)
    .reduce((a, b) => (a === null || b > a ? b : a), null);
  let newTurnAt = null;
  if (cutAt !== null) {
    const startedSince = (live && live.startMs > cutAt) || mine.some((r) => startedAt(r) > cutAt);
    if (!startedSince) newTurnAt = new Date(cutAt).toISOString();
  }
  return { sid, ask, newTurnAt };
}

export async function deleteTurn(id, { workspace = activeWorkspace } = {}) {
  await inboxLane.catch(() => {}); // no in-flight finalize may resurrect the file
  // Scoped (0.27.0): an id from another conversation is unknown here, so no
  // task can delete the turn of a task it is not.
  const rec = (await sessionTurnsAsync(currentSid())).find((t) => t.id === id);
  if (!rec) return { error: "unknown_turn", message: `I could not find turn "${id}".` };
  try {
    fs.rmSync(path.join(TURNS2_DIR, `${rec.id}.json`), { force: true });
  } catch { /* gone already */ }
  // A turn the app derived has no tap file: the tombstone (by window) hides it
  // and any tap record of the same window, so neither representation comes back.
  tombstoneTurn(rec);
  return { ok: true, remaining: (await sessionTurnsAsync(currentSid())).length };
}

/**
 * The panel's answer to the turn question: "same" continues the open turn,
 * "new" cuts the newest new start out of it. The decision is keyed by the
 * PREDECESSOR of that start — the chain's last member while the prompt runs,
 * the second-to-last once the successor landed — so the fold applies it to
 * exactly that boundary.
 */
export async function mergeTurns({ turn, same = false } = {}) {
  const liveSid = currentSid();
  // Scoped (0.27.0): the question is answered inside the conversation that
  // owns the turn — a foreign id is unknown, never a decision on its chain.
  const rec = (await sessionTurnsAsync(liveSid)).find((t) => t.id === String(turn ?? ""));
  if (!rec) return { error: "unknown_turn", message: `I could not find turn "${turn}".` };
  const state = turnState();
  const pending = pendingBoundary(rec, liveSid ? liveLane(liveSid) : null, state);
  const keys = rec.memberKeys ?? [];
  const boundary = pending?.key ?? keys.at(-1) ?? String(rec.appTurnId ?? rec.id);
  recordTurnDecision({ sid: String(rec.sid ?? ""), turnId: String(boundary), same: Boolean(same) });
  for (const uri of subs) sendNotification("notifications/resources/updated", { uri });
  return { ok: true, turn: rec.id, same: Boolean(same), boundary };
}

/**
 * The fixed "New turn" button: cut NOW. Every turn already started stays in
 * the previous chain — a running turn's record is atomic, so pressing mid-run
 * keeps it whole there — and the next prompt starts a new one. A manual cut is
 * not a per-boundary decision: it also closes the open question, which is why
 * the fold compares the two by their timestamps.
 */
export async function startNewTurn({ atMs = Date.now(), sid = currentSid() } = {}) {
  if (!sid) return { error: "no_session", message: "I could not tell which task this panel belongs to." };
  recordTurnCut({ sid, atMs });
  for (const uri of subs) sendNotification("notifications/resources/updated", { uri });
  return { ok: true, sid, at: new Date(atMs).toISOString() };
}

export async function clearTurns({ workspace = activeWorkspace } = {}) {
  await inboxLane.catch(() => {}); // no in-flight finalize may resurrect records
  const sid = currentSid();
  if (!sid) {
    try {
      fs.rmSync(TURNS2_DIR, { recursive: true, force: true });
    } catch { /* nothing to delete */ }
    turnStoreCache = null;
    openTurns.clear(); // global clear drops every live lane too
    return { ok: true, remaining: 0 };
  }
  // Scoped (0.10.1): the panel's "Delete all" is per task view — with a
  // known session it must NOT nuke every other task's history. Its own
  // live lane dies with the view (dropped, never persisted as a record).
  openTurns.delete(sid);
  // The app-derived turns have no tap file: tombstone their windows BEFORE the
  // tap records go, so "delete all" of a task also covers the turns the tap
  // never saw (0.19.0) and nothing is derived back.
  for (const t of (await appTurnRecords({ sid })) ?? []) tombstoneTurn(t);
  let remaining = 0;
  for (const t of readTurnFiles()) {
    if (String(t.sid ?? "") === sid) {
      try {
        fs.rmSync(path.join(TURNS2_DIR, `${t.id}.json`), { force: true });
      } catch { /* gone already */ }
    } else remaining++;
  }
  turnStoreCache = null;
  return { ok: true, remaining, scoped: sid };
}

// Default workspace for the panel's "Work per repository" tab (spec
// 22/11): the git repo with the MOST changes of the last recorded turn. An
// all-outside turn (or no turns at all) suggests nothing: the tab then
// shows "select repository…" and waits for a manual pick.
//
// 0.10.10 — "changes" follow the turn's own truth. When the app knows the
// session they are the files the turn WROTE (its end-of-turn summary), and
// the newest turn that wrote any decides: a turn that only ran commands
// writes none, and the tab should still land where the work is. The
// captured commits + dirty files remain the measure for sessions the app
// does not know.
const SUGGEST_LOOKBACK = 10; // newest turns searched for one that wrote files

export async function suggestWorkspace() {
  const recs = await sidTurnsAsync();
  const rec = recs[0] ?? null;
  if (!rec) return { ok: true, turnId: null, workspace: null, reason: "no_turns" };
  let appKnown = false;
  for (const candidate of recs.slice(0, SUGGEST_LOOKBACK)) {
    const items = await turnItems(candidate);
    if (!items) continue;
    appKnown = true;
    // Most files written; ties go to the most changed lines, then the path.
    const best = appTurnGroups(items)
      .filter((g) => g.label !== OUTSIDE_LABEL)
      .map((g) => ({
        label: g.label,
        path: g.path,
        files: g.items.length,
        lines: g.items.reduce((n, i) => n + i.additions + i.deletions, 0),
      }))
      .sort((a, b) => b.files - a.files || b.lines - a.lines || String(a.path).localeCompare(String(b.path)))[0];
    if (!best) continue;
    // The repo may be gone (a deleted worktree): an honest null beats a
    // suggestion the panel cannot apply.
    const inside = await runGit(["rev-parse", "--is-inside-work-tree"], { cwd: best.path });
    return inside.ok
      ? { ok: true, turnId: candidate.id, workspace: best.path, label: best.label, files: best.files }
      : { ok: true, turnId: candidate.id, workspace: null, reason: "repo_gone" };
  }
  if (appKnown) return { ok: true, turnId: rec.id, workspace: null, reason: "no_repos" };
  const best = (rec.repos ?? [])
    .filter((r) => r.path && ((r.commits?.length ?? 0) + (r.dirty?.length ?? 0)) > 0)
    .sort(
      (a, b) =>
        (b.commits.length + b.dirty.length) - (a.commits.length + a.dirty.length) ||
        b.commits.length - a.commits.length ||
        String(a.path).localeCompare(String(b.path)),
    )[0] ?? null;
  if (!best) return { ok: true, turnId: rec.id, workspace: null, reason: "no_repos" };
  // The repo may be gone (a deleted worktree): an honest null beats a
  // suggestion the panel can't apply.
  const inside = await runGit(["rev-parse", "--is-inside-work-tree"], { cwd: best.path });
  if (!inside.ok) return { ok: true, turnId: rec.id, workspace: null, reason: "repo_gone" };
  return {
    ok: true,
    turnId: rec.id,
    workspace: best.path,
    label: best.label ?? path.basename(best.path),
    commits: best.commits.length,
    dirty: best.dirty.length,
  };
}

// Every open, top-level conversation of this workspace (0.27.2), newest
// first. A panel surface can outlive its conversation — the host keeps
// serving the surface's old session id — and this list is how the handshake
// recovers the conversation in front of the owner. Child sessions (subagents,
// workflows) never qualify: their work belongs to the parent's story.
export function liveTurnsFor(lanes = openTurns, workspace = activeWorkspace) {
  const raw = String(workspace ?? "");
  if (!raw) return [];
  const ws = path.resolve(raw);
  const out = [];
  for (const t of lanes.values()) {
    if (!t?.sid || !t?.cwd) continue;
    if (CHILD_SESSION_PREFIXES.some((p) => String(t.sid).startsWith(p))) continue;
    if (path.resolve(String(t.cwd)) !== ws) continue;
    out.push({
      sessionId: t.sid,
      prompt: t.prompt ?? "",
      startedAt: new Date(t.startMs).toISOString(),
    });
  }
  return out.sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt));
}

// The workspace's live conversation the panel follows when its OWN is gone:
// the NEWEST prompt (the list is newest-first). Several tasks can run in one
// workspace; the one just started is the one in front of the owner (0.27.2),
// and the full list still rides whoami for an explicit pick.
export function liveTurnFor(lanes = openTurns, workspace = activeWorkspace) {
  return liveTurnsFor(lanes, workspace)[0] ?? null;
}

// Panel handshake (0.10.1): ANY tool call caches the request context's
// session id (noteRequestMeta in the tools/call dispatch) — this cheap call
// at panel boot is the one that teaches the server WHICH task it serves, so
// every later turn read (even resources/read, which carries no _meta) is
// scoped to this task.
export function whoAmI() {
  const host = hostSid() || null;
  const liveConversations = liveTurnsFor(openTurns, activeWorkspace);
  // Handshake rule (0.27.2): the host's stamp names a conversation with NO
  // open turn — a panel surface that outlived its task. The panel follows the
  // NEWEST live conversation of this workspace and claims it for the server
  // life, so every later read and tool answers for what is on screen instead
  // of a stopped task's history. A later handshake (the panel reopened) may
  // move the claim to a prompt that STARTED AFTER the claimed one — the one
  // just typed — and a dead claim is always reconsidered. A host stamp whose
  // conversation IS running is never moved.
  if (host && !liveLane(host) && liveConversations.length) {
    const newest = liveConversations[0];
    const claimedStart = liveConversations.find((c) => c.sessionId === claimedSid)?.startedAt;
    if (!claimedSid || !claimedStart || Date.parse(newest.startedAt) > Date.parse(claimedStart)) {
      claimedSid = newest.sessionId;
    }
  }
  const bound = boundSid() || null;
  const served = currentSid() || null;
  return {
    ok: true,
    // What turn reads and turn tools USE: the panel's claim, else the host
    // stamp, with the ended-conversation fallback (0.27.2).
    sessionId: served,
    // The host's own stamp and the panel's claim, so the substitution is
    // always visible, never silent.
    hostSessionId: host,
    claimedSessionId: claimedSid || null,
    boundSessionId: bound,
    boundLive: bound ? Boolean(liveLane(bound)) : Boolean(liveConversations[0]),
    followedLive: Boolean(host && served && served !== host),
    live: liveConversations[0] ?? null,
    // Every live conversation of this workspace, newest first (0.27.2): one
    // is followed automatically; the list is here for an explicit pick.
    liveConversations,
    workspace: activeWorkspace,
    version: serverInfo.version,
  };
}

// ------------------------------------------------------------ commits

export async function listCommits({ skip = 0, limit = 10, query = "", workspace = activeWorkspace } = {}) {
  const ws = workspace;
  const meta = await repoMeta(ws);
  if (!meta.inside)
    return { error: "not_a_repo", message: `The workspace is not a git repository (${ws}).`, workspace: ws };
  const q = query.trim();

  if (!q) {
    // Plain pagination: request limit+1 to know whether there is more ("…" in the panel).
    const r = await runGit(
      ["log", "--skip", String(skip), "-n", String(limit + 1), `--format=${LOG_FMT}`],
      { cwd: ws },
    );
    const arr = r.out.trim() ? r.out.trim().split("\n") : [];
    const hasMore = arr.length > limit;
    return {
      workspace: ws,
      query: "",
      skip,
      limit,
      hasMore,
      commits: arr.slice(0, limit).map(parseLogLine).filter(Boolean),
    };
  }

  // Search: exact/prefix hash first (if it resolves), then by subject
  // text (--fixed-strings -i: literal substring, no regex).
  let exact = null;
  if (/^[0-9a-f]{4,40}$/i.test(q)) {
    const v = await runGit(["rev-parse", "--verify", "--quiet", `${q}^{commit}`], { cwd: ws });
    if (v.ok) {
      const s = await runGit(["show", "-s", `--format=${LOG_FMT}`, q], { cwd: ws });
      exact = parseLogLine(s.out.trim());
    }
  }
  const g = await runGit(
    ["log", "-n", "30", "-i", "--fixed-strings", "--grep", q, `--format=${LOG_FMT}`],
    { cwd: ws },
  );
  const seen = new Set();
  const commits = [];
  if (exact) {
    commits.push(exact);
    seen.add(exact.hash);
  }
  for (const line of g.out.trim() ? g.out.trim().split("\n") : []) {
    const c = parseLogLine(line);
    if (c && !seen.has(c.hash)) {
      commits.push(c);
      seen.add(c.hash);
    }
  }
  return { workspace: ws, query: q, skip: 0, limit: 30, hasMore: false, commits, exactMatch: Boolean(exact) };
}

export async function buildCommitDiff(ref, { workspace = activeWorkspace } = {}) {
  const ws = workspace;
  const meta = await repoMeta(ws);
  if (!meta.inside)
    return { error: "not_a_repo", message: `The workspace is not a git repository (${ws}).`, workspace: ws };
  const full = await runGit(["rev-parse", "--verify", `${ref}^{commit}`], { cwd: ws });
  if (!full.ok)
    return { error: "unknown_commit", message: `I could not find commit "${ref}" in ${ws}.`, workspace: ws };
  const sha = full.out.trim();

  const [metaR, parentsR, numR] = await Promise.all([
    runGit(["show", "-s", `--format=${LOG_FMT}`, sha], { cwd: ws }),
    runGit(["show", "-s", "--format=%P", sha], { cwd: ws }),
    runGit(["diff", "--numstat", "-M", `${sha}^`, sha], { cwd: ws }),
  ]);
  const commit = parseLogLine(metaR.out.trim());
  const parents = parentsR.out.trim().split(/\s+/).filter(Boolean);
  const isMerge = parents.length > 1;
  // Root commit: parent = canonical empty tree. Merge: first parent (noted in
  // the panel).
  const parent = parents[0] ?? EMPTY_TREE;

  const nsR = await runGit(["diff", "--name-status", "-z", "-M", parent, sha], { cwd: ws });
  const entries = parseNameStatusZ(nsR.out);
  const { files, truncated } = await enrichFiles({
    entries,
    numstat: numstatMapOf(numR.out),
    getBefore: (f) => gitShow(parent, f.oldPath ?? f.path, ws),
    getAfter: (f) => gitShow(sha, f.path, ws),
    buildPatches: async () =>
      splitPatch((await runGit(["diff", "--no-color", "-U10", parent, sha], { cwd: ws, maxOut: GIT_OUT_CAP })).out),
    cwd: ws,
  });

  const pruned = pruneList(files, truncated);
  return {
    workspace: ws,
    branch: meta.branch,
    head: meta.head,
    mode: "commit",
    baseLabel: `commit ${commit?.short ?? sha.slice(0, 7)}`,
    commit: commit ? { ...commit, hash: sha, isMerge, parents } : { hash: sha, short: sha.slice(0, 7), subject: "", author: "", date: "", isMerge, parents },
    isMerge,
    dirty: false,
    truncated: pruned.truncated,
    fileCount: files.length,
    files: annotateReviewedFiles(
      pruned.files.map((f) => ({ ...f, absPath: absPathOf(f, ws) })),
    ),
    generatedAt: new Date().toISOString(),
  };
}

// ---- the reviewed checkbox's server edge (0.20.0) ------------------------
// The panel sends the file it is showing (`path`, the payload key) plus the
// view. The VIEW's own content is hashed — never an arbitrary disk path — so a
// mark made on an old turn keeps that turn's identity and a mark made on the
// working tree keeps the working content. The payload annotation calls the
// same reviewSigOf, so the checkbox and the stored state cannot disagree.
async function reviewTarget({ path: rel, view, turn, commit, workspace, sid }) {
  const key = String(rel ?? "");
  if (!key) return { error: "invalid_path", message: "No file path." };
  if (view === "turn") {
    const id = turn || "latest";
    // Resolve FRESH: a live turn must answer for the content the panel shows,
    // never for a per-file cache older than the last write.
    const bundle = await buildTurnBundle(id, { workspace, sid, withContent: false, resolveFocus: false });
    if (bundle.payload?.error) return { error: bundle.payload.error, message: bundle.payload.message };
    const entry = bundle.entries.find((e) => e.path === key);
    if (!entry) return { error: "unknown_file", message: `The turn does not have the file "${key}".` };
    const abs = entry._src?.abs ?? "";
    if (!abs) return { error: "no_abs_path", message: "This file has no absolute path; review it from the working tree." };
    const c = await turnEntryContent(entry);
    return {
      abs,
      sig: reviewSigOf({ after: c.after, status: entry.status, gone: entry.gone ?? c.gone, abs }),
      // The reviewed TEXT becomes the since-review baseline (0.22.0); binary
      // or unavailable content has no baseline.
      content: typeof c.after === "string" ? c.after : null,
    };
  }
  if (view === "commit") {
    const payload = await buildCommitDiff(String(commit ?? ""), { workspace });
    if (payload.error) return { error: payload.error, message: payload.message };
    const f = payload.files.find((x) => x.path === key);
    if (!f) return { error: "unknown_file", message: `The commit does not have the file "${key}".` };
    const abs = f.absPath || absPathOf(f, workspace);
    return {
      abs,
      sig: reviewSigOf({ after: f.after, status: f.status, abs }),
      content: typeof f.after === "string" ? f.after : null,
    };
  }
  // working: the key is workspace-relative; the content is the work tree's.
  const root = path.resolve(workspace);
  const abs = path.resolve(root, key);
  if (abs !== root && !abs.startsWith(root + path.sep))
    return { error: "invalid_path", message: `"${key}" escapes the workspace.` };
  const after = readWorkFile(key, root);
  return {
    abs,
    sig: reviewSigOf({ after, abs }),
    content: typeof after === "string" ? after : null,
  };
}

/**
 * Mark/unmark ONE file as reviewed in a view. Exported for the unit tests;
 * the panel reaches it through the `review_file` tool.
 * @returns {Promise<{ok?: true, reviewed?: boolean, absPath?: string, error?: string, message?: string}>}
 */
export async function reviewFile({ path: rel, reviewed, view = "working", turn = "latest", commit = "", workspace = activeWorkspace, sid } = {}) {
  const target = await reviewTarget({ path: rel, view, commit, turn, workspace, sid });
  if (target.error) return target;
  // The reviewed text rides the mark: it is the delta baseline the panel
  // diffs against the current content when the file changes (0.22.0).
  if (reviewed) reviewStore.mark(target.abs, target.sig, target.content);
  else reviewStore.unmark(target.abs, target.sig);
  // The working payload is cached whole: the next read must carry the new
  // flag, or a reopened panel would paint the pre-click checklist.
  diffCache = { key: null, sig: null, payload: null };
  return { ok: true, reviewed: Boolean(reviewed), absPath: target.abs, path: rel };
}

/** The reviewed baseline text for `abs` (the panel's diff://review read; exported for tests). */
export function readReviewedSnapshot(abs) {
  return reviewStore.readSnapshot(abs);
}

// ------------------------------------------------------- reactive watch

const subs = new Set();
let worktreeWatcher = null;
let gitWatcher = null;
let debounce = null;
let lastSig = null;

function sendNotification(method, params) {
  writeStdout(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
}

// The signature includes the upstream: a fetch that moves origin/* also changes
// the working header's ↑/↓ chips and has to refresh the panel. Two spawns
// (measured ~93 ms on a 19.5k-file repo vs ~267 ms with four): porcelain=v2
// --branch carries per-file status, untracked, HEAD, upstream and ahead/behind
// in ONE call; numstat stays because a content edit in an already-modified
// file changes only the line counts (same XY, same hashes → same v2 record).
// Content closure: a SURGICAL edit (same lines, same counts, same v2 record)
// used to change NO signature input — no notification fired and the panel
// showed a stale diff until something else moved (the blind spot behind the
// cache bug and the flaky reload asserts). Closed with mtime:size digests of
// the changed paths — sub-millisecond statSync per file, no extra spawns, no
// content reads. Deleted-between-stat-and-hash paths are skipped; the next
// settle re-hashes the settled state.
const SIG_STAT_FILES = 250; // same bound as MAX_CONTENT_FILES — the diff cap
const SIG_STAT_BYTES = 300_000; // CONTENT_LIMIT's byte twin, for big trees' safety
async function signature() {
  const [v2, n] = await Promise.all([
    runGit(["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"]),
    runGit(["diff", "HEAD", "--numstat"]),
  ]);
  const digest = createHash("sha1").update(`${v2.out}\u0000${n.out}`);
  const { files } = parsePorcelainV2Z(v2.out);
  for (const f of files.slice(0, SIG_STAT_FILES)) {
    try {
      const st = fs.statSync(path.join(activeWorkspace, f.path));
      if (st.size <= SIG_STAT_BYTES) digest.update(`\u0000${f.path}\u0001${st.mtimeMs}:${st.size}`);
    } catch {
      /* vanished mid-settle — the next settle re-hashes the settled state */
    }
  }
  return digest.digest("hex");
}

function onFsEvent(_evt, file) {
  if (file && file.split("/")[0] === ".git" && !gitWatcher) return; // covered below
  clearTimeout(debounce);
  debounce = setTimeout(async () => {
    try {
      const sig = await signature();
      if (sig !== lastSig) {
        lastSig = sig;
        for (const uri of subs)
          sendNotification("notifications/resources/updated", { uri });
      }
    } catch {
      /* transient git error — next event retries */
    }
  }, 600);
}

function ensureWatchers() {
  ensureInboxWatcher();
  if (worktreeWatcher) return;
  // A dead watcher (workspace deleted/renamed under us) would otherwise stay
  // non-null forever and block re-arming: drop it AND notify subscribers so
  // the panel re-reads NOW and shows its "repo gone — pick another folder"
  // state instead of a stale diff nobody can leave.
  try {
    worktreeWatcher = fs.watch(activeWorkspace, { recursive: true }, onFsEvent);
    worktreeWatcher.on("error", () => { worktreeWatcher?.close(); worktreeWatcher = null; for (const uri of subs) sendNotification("notifications/resources/updated", { uri }); });
    worktreeWatcher.unref?.();
  } catch {
    /* recursive watch unsupported — panel still has its refresh button */
  }
  try {
    gitWatcher = fs.watch(path.join(activeWorkspace, ".git"), { recursive: true }, onFsEvent);
    gitWatcher.on("error", () => { gitWatcher?.close(); gitWatcher = null; for (const uri of subs) sendNotification("notifications/resources/updated", { uri }); });
    gitWatcher.unref?.();
  } catch {
    /* .git missing or unwatchable */
  }
}

// ------------------------------------------------------------- MCP core

// Non-blocking, ORDERED stdio writers, picked by fd type — three hazards
// measured live shaped this, and no single writer survives all of them:
// (1) process.stdout on a POSIX pipe is SYNCHRONOUS — a client that pauses
//     draining (busy on a megabyte payload) fills the OS pipe and the next
//     write BLOCKS THIS EVENT LOOP FOREVER: the server freezes alive-but-deaf
//     (`req #32 → list_git_projects` never answered after a backpressure
//     streak on the big diff reads).
// (2) Threadpool writes (fs.write / fs.createWriteStream over a pipe fd)
//     NEVER DRAIN in the plugin-host's Helper process: Electron leaves the
//     stdio pipe NON-BLOCKING, a 4.25 MB response fills the pipe, the write
//     gets EAGAIN, and a threadpool-written fd has no poller to learn when
//     the pipe frees — the response sat buffered forever and the panel's
//     ui:// read timed out ("request timed out", measured through the exact
//     __zcode-plugin-host spawn).
// (3) net.Socket over a fd that is NOT a pipe wedges the whole server:
//     with stderr "ignore" (fd 2 = /dev/null, a character device) even the
//     initialize answer never arrived (measured).
// So: PIPES (FIFO/socket) → net.Socket, which rides libuv's event-loop pipe
// machinery — kqueue-driven, EAGAIN-aware (waits for writability, retries),
// ordered, backpressured, correct on both blocking and non-blocking pipes.
// CHARACTER DEVICES and FILES (/dev/null, TTYs, redirected logs) → the
// process stream: those writes complete immediately, never block the loop
// meaningfully, and net.Socket would wedge on them (hazard 3).
function makeStdWriter(fd, fallback) {
  let kind = "sync";
  try {
    kind = fs.fstatSync(fd).isFIFO() || fs.fstatSync(fd).isSocket() ? "pipe" : "char";
  } catch {
    /* fstat failed — fall back to the process stream */
  }
  if (kind !== "pipe") return fallback; // char devices and files: sync writes are safe and instant there
  const sock = new net.Socket({ fd, readable: false, writable: true });
  sock.on("error", () => {}); // a dead client (EPIPE) must not kill the server
  return (str) => sock.write(str);
}

const writeStdout = makeStdWriter(1, (str) => process.stdout.write(str));
const writeStderr = makeStdWriter(2, (str) => process.stderr.write(str));

function send(msg) {
  writeStdout(`${JSON.stringify(msg)}\n`);
}

const TOOLS = [
  {
    name: "get_diff",
    description:
      "Get the live diff of the session workspace as structured JSON: per-file path, status, added/deleted counts and unified patch (working tree vs HEAD + untracked; the payload also carries upstream/ahead/behind when an upstream exists). Opens the Diff Ask panel, where the user can also press '+' on any diff line to ask about that exact line. For per-turn diffs use list_turns + get_turn_diff.",
    inputSchema: {
      type: "object",
      properties: {
        include_patches: {
          type: "boolean",
          default: true,
          description: "Include the unified patch text per file (false → metadata only).",
        },
      },
    },
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { resourceUri: PANEL_URI, surface: "diff-ask", visibility: ["model", "app"] },
    },
  },
  {
    name: "list_commits",
    description:
      "List repository commits: latest N with title/author/date (paginate with skip), or search by commit hash/prefix or title text. Returns short hash, subject, author, relative date — enough to then call get_commit_diff.",
    inputSchema: {
      type: "object",
      properties: {
        skip: { type: "integer", minimum: 0, default: 0, description: "Skip the first N commits (pagination)." },
        limit: { type: "integer", minimum: 1, maximum: 50, default: 10, description: "How many commits to return." },
        query: { type: "string", default: "", description: "Commit hash/prefix or title text to search for." },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_commit_diff",
    description:
      "Get the full diff of one commit (vs its first parent; root commits diff against the empty tree) as structured JSON, same shape as get_diff. Opens the Diff Ask panel on that commit.",
    inputSchema: {
      type: "object",
      properties: {
        commit: { type: "string", description: "Commit hash (full or short) or any revision resolving to a commit." },
      },
      required: ["commit"],
    },
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { resourceUri: PANEL_URI, surface: "diff-ask", visibility: ["model", "app"] },
    },
  },
  {
    name: "list_turns",
    description:
      "List recorded turns of THIS conversation (newest first, paginated in small pages — use skip to page deeper). A Diff Ask turn is a CHAIN of ZCode turnIds: it starts at the first prompt and continues through every following prompt until the owner says 'new' — a mid-turn steer stays in the SAME atomic turn. Each conversation has its own turns: another task's turns never appear here. The OPEN turn of the calling session is the live row. Each entry: id, startedAt/stoppedAt, a PREVIEW of the prompt and the reply, the task, how many repos/worktrees were touched and how many files changed; needsTurnDecision marks the open turn whose newest new start waits for 'same or new?'. The first entry may be the OPEN turn (isLive); call get_turn_diff for the full prompt and its files.",
    inputSchema: {
      type: "object",
      properties: {
        skip: { type: "integer", minimum: 0, default: 0, description: "Skip the first N turns (pagination, newest first)." },
        limit: { type: "integer", minimum: 1, maximum: 100, default: 20, description: "How many turns per page." },
      },
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_turn_diff",
    description:
      "Get the diff of one turn of THIS conversation: every commit made DURING the window and every file left dirty, across ALL repos the turn touched (agents commit per unit, often in .worktrees of other repos — paths are namespaced by repo label). 'latest' returns the open turn live; an id from another conversation is unknown_turn. Same JSON shape as get_diff. Opens the Diff Ask panel on that turn.",
    inputSchema: {
      type: "object",
      properties: {
        turn: { type: "string", description: "Turn id, or 'latest' for the open/last turn." },
        focus: {
          type: "string",
          description:
            "Absolute path of one file to open the panel at (the app's end-of-turn file click; the panel opens that turn scrolled to the file's section). Not for model use.",
        },
      },
      required: ["turn"],
    },
    annotations: { readOnlyHint: true },
    _meta: {
      ui: { resourceUri: PANEL_URI, surface: "diff-ask", visibility: ["model", "app"] },
    },
  },
  {
    name: "delete_turn",
    description: "Delete one recorded turn (the panel's ✕).",
    inputSchema: {
      type: "object",
      properties: { id: { type: "string" } },
      required: ["id"],
    },
  },
  {
    name: "merge_turns",
    description:
      "Answer the panel's 'same turn or new turn?' question for an open turn. same=true: the newest new prompt continues this turn — its files, span and final answer join the record. same=false: that prompt was a new turn, so it is cut out of this record and stands on its own. The panel calls this from the question's buttons.",
    inputSchema: {
      type: "object",
      properties: {
        turn: { type: "string", description: "The open turn's id (the row carrying needsTurnDecision)." },
        same: { type: "boolean", description: "true = the new prompt continues this turn; false = it is a new turn." },
      },
      required: ["turn", "same"],
    },
  },
  {
    name: "start_new_turn",
    description:
      "Start a new turn NOW (the panel's fixed 'New turn' button). Every turn that already started stays in the previous turn — a running turn's record is atomic and stays whole there — and the next prompt opens a new one.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "write_file",
    description:
      "Autosave from the Diff Ask panel's inline editor (IntelliJ-style save-all). Conflict policy: THE AGENT WINS — if the file changed on disk since the panel's base (expect_base = sha1 of the base content), the write is refused; with on_conflict=shelve the panel's version is saved aside (full content + .patch) under ~/.zcode/diff-ask/shelved/. The model should NOT call this to edit files (use your own edit tools).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace-relative path of the file." },
        content: { type: "string", description: "Full new content (utf8)." },
        base: { type: "string", description: "The content the panel believes is on disk (conflict check — hashed SERVER-side; do NOT pre-hash)." },
        expect_base: { type: "string", description: "Legacy: sha1 hex of the base content (only used when 'base' is absent)." },
        on_conflict: { type: "string", enum: ["shelve", "drop"], default: "shelve" },
      },
      required: ["path", "content", "base"],
    },
  },
  {
    name: "review_file",
    description:
      "Mark or unmark ONE file as REVIEWED in the Diff Ask panel. The mark is content-addressed: it shows while the view still shows the content that was reviewed, so a changed file renders unchecked by itself. The panel calls this; the model does not need it. `view` selects where the file is shown: working (the repo tab), turn (turn id or 'latest'), commit (commit hash).",
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: "The file's path AS THE PAYLOAD SHOWS IT (working: workspace-relative; turn/commit: the entry key).",
        },
        reviewed: { type: "boolean", description: "true = mark as reviewed, false = unmark." },
        view: { type: "string", enum: ["working", "turn", "commit"], default: "working" },
        turn: { type: "string", description: "Turn id, or 'latest' for the open/last turn (view=turn)." },
        commit: { type: "string", description: "Commit hash/ref (view=commit)." },
      },
      required: ["path", "reviewed", "view"],
    },
  },
  {
    name: "clear_turns",
    description: "Delete ALL recorded turns (the panel's 'Delete all').",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "set_workspace",
    description:
      "Change the workspace the Diff Ask panel diffs (and its reactive watchers) to another local git repository path. Used by the panel's 📁 chip; the model may call it when the user asks to diff a different folder.",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path of a local git repository (~ allowed)." },
      },
      required: ["path"],
    },
  },
  {
    name: "suggest_workspace",
    description:
      "Suggest the default workspace for the panel's repo tab: the git repo with the most changes (commits + dirty files) of the LAST recorded turn. Returns workspace=null (reason: no_turns | no_repos | repo_gone) when nothing can be suggested — the panel then waits for a manual pick.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "whoami",
    description:
      "Identify the session this Diff Ask server serves (panel handshake; turns, suggestions and clear_turns are scoped to it when known).",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "tap_state",
    description:
      "Read-only tap diagnostics: whether the file-write tap has seen paths and which git roots it knows (the e2e/turn capture tests use it to wait deterministically).",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "list_git_projects",
    description:
      "List local git repositories under a folder (recursive, bounded depth, skips node_modules/Library/hidden — except .worktrees agent-worktree containers) for the panel's 📁 repo picker. Default folder: parent of the active workspace.",
    inputSchema: {
      type: "object",
      properties: {
        under: { type: "string", description: "Folder to scan (~ allowed). Default: parent of the active workspace." },
        maxDepth: { type: "number", description: "Max subfolder depth to walk (default 4)." },
      },
    },
  },
];

const RESOURCES = [
  { uri: PANEL_URI, name: "panel", mimeType: "text/html;profile=mcp-app" },
  { uri: DIFF_URI, name: "workspace-diff", mimeType: "application/json" },
  { uri: "turn://list", name: "turns", mimeType: "application/json" },
  { uri: "turn://status", name: "turn-status", mimeType: "application/json" },
  { uri: "log://commits", name: "commits", mimeType: "application/json" },
];

// ---- grammar catalogue (0.16.0): "color every file type" without bloating
// the panel. dist/grammars (scripts/gen-grammars.mjs) holds one deflated
// artifact per shiki language plus an index {langs, aliases}; the panel asks
// for grammar://<id> when a file of that type appears and the engine paints it.
// The catalogue is DATA, not code: the server has no shiki dependency at
// runtime and the panel never carries more than the types on screen.
const GRAMMAR_URI = "grammar://";
const GRAMMARS_DIR = path.join(PLUGIN_ROOT, "dist", "grammars");
// Decompressed artifacts held for the session: 24 keeps the working set (the
// types a diff of one repo actually shows) without pinning the whole corpus.
const GRAMMAR_CACHE_MAX = 24;
const grammarTexts = new Map();
let grammarIndex = null;

/** Index of the built catalogue; empty (panel renders plain) when it was never
 *  generated — a plugin checkout without `npm run grammars` must not crash. */
function grammarIndexOf() {
  if (grammarIndex) return grammarIndex;
  try {
    grammarIndex = JSON.parse(fs.readFileSync(path.join(GRAMMARS_DIR, "index.json"), "utf8"));
  } catch {
    grammarIndex = { shiki: null, langs: {}, aliases: {} };
  }
  return grammarIndex;
}

/** TextMate registrations of one language as JSON. `id` is a shiki id or an
 *  alias (kts → kotlin, yml → yaml, cmd → bat); null when the catalogue does
 *  not know it (unknown files stay plain, never a failed read loop). */
export function readGrammar(id) {
  const index = grammarIndexOf();
  const key = String(id ?? "").toLowerCase();
  const canon = index.langs[key] ? key : index.aliases[key];
  if (!canon || !index.langs[canon]) return null;
  const hit = grammarTexts.get(canon);
  if (hit) return hit;
  const text = zlib.gunzipSync(fs.readFileSync(path.join(GRAMMARS_DIR, `${canon}.json.gz`))).toString("utf8");
  grammarTexts.set(canon, text);
  if (grammarTexts.size > GRAMMAR_CACHE_MAX) grammarTexts.delete(grammarTexts.keys().next().value);
  return text;
}

function uriDiffData(uri) {
  const u = new URL(uri);
  if (u.protocol === "diff:") {
    if (u.host === "workspace") return cachedWorkspaceDiff();
    if (u.host === "turn") {
      const id = decodeURIComponent(u.pathname.replace(/^\/+/, ""));
      const sid = u.searchParams.get("sid") ?? "";
      // ?light=1 (0.11.0): headers only — the panel fetches each file's
      // content from diff://file/… when the user reaches it.
      const light = u.searchParams.get("light") === "1";
      ensureInboxWatcher();
      // Reads drain the inbox first (0.10.8): the fs.watch notifier can
      // miss appends on macOS, and a blind read served a stale/empty turn
      // list — the exact "both tabs show nothing" live failure.
      return processInbox().then(() =>
        buildTurnDiff(id || "latest", { ...(sid ? { sid } : {}), ...(light ? { withContent: false } : {}) }),
      );
    }
    if (u.host === "file") {
      const id = decodeURIComponent(u.pathname.replace(/^\/+/, ""));
      const sid = u.searchParams.get("sid") ?? "";
      const filePath = u.searchParams.get("path") ?? "";
      ensureInboxWatcher();
      return processInbox().then(() =>
        buildTurnFile(id || "latest", filePath, sid ? { sid } : {}),
      );
    }
    if (u.host === "review") {
      // The reviewed baseline for "what changed since you reviewed" (0.22.0):
      // the stored TEXT of the latest review. Only reviewed paths have one;
      // the abs path is a KEY into the store, never a disk read on its own.
      const abs = u.searchParams.get("abs") ?? "";
      const text = readReviewedSnapshot(abs);
      return text == null
        ? { error: "no_snapshot", message: "No reviewed snapshot for this file.", content: true }
        : { abs, text, content: true };
    }
    if (u.host === "commit") {
      const ref = decodeURIComponent(u.pathname.replace(/^\/+/, ""));
      return buildCommitDiff(ref);
    }
  }
  if (u.protocol === "turn:" && u.host === "status") {
    ensureInboxWatcher();
    const sid = u.searchParams.get("sid") ?? "";
    return processInbox().then(() => turnStatus(sid ? { sid } : {}));
  }
  if (u.protocol === "turn:" && u.host === "list") {
    ensureInboxWatcher();
    const sid = u.searchParams.get("sid") ?? "";
    return processInbox().then(() =>
      listTurns({
        skip: parseInt(u.searchParams.get("skip") ?? "0", 10) || 0,
        limit: parseInt(u.searchParams.get("limit") ?? "20", 10) || 20,
        ...(sid ? { sid } : {}),
      }),
    );
  }
  if (u.protocol === "log:" && u.host === "commits") {
    const skip = parseInt(u.searchParams.get("skip") ?? "0", 10) || 0;
    const limit = parseInt(u.searchParams.get("limit") ?? "10", 10) || 10;
    const q = u.searchParams.get("q") ?? "";
    return listCommits({ skip, limit, query: q });
  }
  return null;
}

async function handleRequest(msg) {
  const { method, params = {} } = msg;
  switch (method) {
    case "initialize":
      return {
        protocolVersion:
          typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18",
        capabilities: {
          tools: { listChanged: true },
          resources: { subscribe: true, listChanged: true },
        },
        serverInfo,
      };
    case "ping":
      return {};
    case "tools/list":
      return { tools: TOOLS };
    case "tools/call": {
      // Every tool call carries the request context (panel AND model calls):
      // cache the session id so turn reads — including bare resources/read,
      // which has no _meta — are scoped to THIS task (0.10.1).
      noteRequestMeta(params._meta);
      let data;
      switch (params.name) {
        case "get_diff":
          data = await buildDiff({ includePatches: params.arguments?.include_patches !== false });
          break;
        case "list_commits": {
          data = await listCommits({
            skip: Number(params.arguments?.skip ?? 0) || 0,
            limit: Math.min(Number(params.arguments?.limit ?? 10) || 10, 50),
            query: String(params.arguments?.query ?? ""),
          });
          return { structuredContent: data, content: [{ type: "text", text: `${data.commits?.length ?? 0} commit(s).` }] };
        }
        case "get_commit_diff":
          data = await buildCommitDiff(String(params.arguments?.commit ?? ""));
          break;
        case "list_turns": {
          await processInbox(); // drain before reading — watcher misses must not blind reads
          data = await listTurns({
            skip: Number(params.arguments?.skip ?? 0) || 0,
            limit: Math.min(Number(params.arguments?.limit ?? 20) || 20, 100),
          });
          return {
            structuredContent: data,
            content: [{ type: "text", text: `${data.turns.length} of ${data.count} turn(s).` }],
          };
        }
        case "get_turn_diff":
          ensureInboxWatcher();
          await processInbox();
          // The fork's end-of-turn click parks a focus request here; the build
          // below does NOT resolve it — the panel's own resource read is the
          // one that consumes it (this build would eat it first).
          if (params.arguments?.focus)
            requestTurnFocus(params.arguments.focus, params.arguments?.turn ?? "latest");
          data = await buildTurnDiff(String(params.arguments?.turn ?? "latest"), { resolveFocus: false });
          break;
        case "delete_turn": {
          data = await deleteTurn(String(params.arguments?.id ?? ""));
          return {
            structuredContent: data,
            content: [{ type: "text", text: data.ok ? `Turn deleted (${data.remaining} left).` : data.message }],
          };
        }
        case "merge_turns": {
          data = await mergeTurns({
            turn: String(params.arguments?.turn ?? ""),
            same: Boolean(params.arguments?.same),
          });
          return {
            structuredContent: data,
            content: [
              {
                type: "text",
                text: data.ok
                  ? data.same
                    ? "The new prompt continues this turn."
                    : "The new prompt is a turn of its own."
                  : data.message,
              },
            ],
          };
        }
        case "start_new_turn": {
          data = await startNewTurn();
          return {
            structuredContent: data,
            content: [
              {
                type: "text",
                text: data.ok
                  ? "New turn started: the work so far stays in the previous turn."
                  : data.message,
              },
            ],
          };
        }
        case "write_file": {
          data = await writeFileGuarded({
            path: params.arguments?.path,
            content: params.arguments?.content,
            base: typeof params.arguments?.base === "string" ? params.arguments.base : undefined,
            expect_base: params.arguments?.expect_base,
            on_conflict: params.arguments?.on_conflict === "drop" ? "drop" : "shelve",
          });
          return {
            structuredContent: data,
            content: [{ type: "text", text: data.ok ? "Guardado." : data.message }],
          };
        }
        case "review_file": {
          data = await reviewFile({
            path: params.arguments?.path,
            reviewed: Boolean(params.arguments?.reviewed),
            view: String(params.arguments?.view ?? "working"),
            turn: String(params.arguments?.turn ?? "latest"),
            commit: String(params.arguments?.commit ?? ""),
          });
          return {
            structuredContent: data,
            content: [
              {
                type: "text",
                text: data.ok ? (data.reviewed ? "Reviewed." : "Unreviewed.") : data.message,
              },
            ],
          };
        }
        case "clear_turns": {
          data = await clearTurns();
          return { structuredContent: data, content: [{ type: "text", text: "Turns deleted." }] };
        }
        case "set_workspace": {
          data = await setActiveWorkspace(params.arguments?.path);
          return {
            structuredContent: data,
            content: [{ type: "text", text: data.ok ? `📁 Workspace activo: ${data.workspace}` : data.message }],
          };
        }
        case "list_git_projects": {
          const under = params.arguments?.under ?? path.dirname(activeWorkspace);
          data = listGitProjects(under, params.arguments?.maxDepth);
          return {
            structuredContent: data,
            content: [{ type: "text", text: data.ok ? `${data.repos.length} repos bajo ${data.under}` : data.message }],
          };
        }
        case "suggest_workspace": {
          await processInbox(); // the suggestion ranks SAVED turns — drain first
          data = await suggestWorkspace();
          return {
            structuredContent: data,
            content: [
              {
                type: "text",
                text: data.workspace
                  ? `Suggestion: ${data.workspace} (${data.commits} commit(s) + ${data.dirty} dirty, turn ${data.turnId}).`
                  : `No suggestion (${data.reason}).`,
              },
            ],
          };
        }
        case "whoami": {
          // The handshake reports AND follows the workspace's live work
          // (0.27.2): drain first, so a prompt that just opened is visible
          // to the panel at boot instead of one watcher tick later.
          await processInbox();
          data = whoAmI();
          return {
            structuredContent: data,
            content: [{ type: "text", text: `Session: ${data.sessionId ?? "(global)"} · workspace: ${data.workspace}` }],
          };
        }
        case "tap_state": {
          data = tapState();
          return {
            structuredContent: data,
            content: [{ type: "text", text: `tap: ${data.touched} path(s) · ${data.gitRoots.length} root(s)` }],
          };
        }
        default:
          return { content: [{ type: "text", text: `Unknown tool: ${params.name}` }], isError: true };
      }
      // The model does not need the full file content (before/after are for the
      // panel): a light response with paths + patches.
      const slim = data.error
        ? data
        : {
            ...data,
            files: data.files.map(({ before: _b, after: _a, ...f }) => f),
          };
      return {
        structuredContent: slim,
        content: [
          {
            type: "text",
            text: data.error
              ? data.message
              : `${data.fileCount} file(s) with changes in ${data.branch} (${data.head}) vs ${data.baseLabel}${data.truncated ? " — truncated by size (patches and/or file list)" : ""}. Details in structuredContent.`,
          },
        ],
      };
    }
    case "resources/list":
      return { resources: RESOURCES };
    case "resources/templates/list":
      return {
        resourceTemplates: [
          {
            uriTemplate: `${GRAMMAR_URI}{lang}`,
            name: "grammar",
            mimeType: "application/json",
            description:
              "TextMate registrations of one shiki language (id or alias: kts, yml, cmd…) — the panel's syntax engine fetches these on demand.",
          },
        ],
      };
    case "resources/read": {
      if (params.uri === PANEL_URI) {
        const html = fs.readFileSync(path.join(PLUGIN_ROOT, "dist", "panel.html"), "utf8");
        return { contents: [{ uri: PANEL_URI, mimeType: "text/html;profile=mcp-app", text: html }] };
      }
      if (params.uri.startsWith(GRAMMAR_URI)) {
        const id = params.uri.slice(GRAMMAR_URI.length).toLowerCase();
        const text = readGrammar(id);
        if (text == null) throw new Error(`Unknown grammar: ${id}`);
        return { contents: [{ uri: params.uri, mimeType: "application/json", text }] };
      }
      const build = uriDiffData(params.uri);
      if (!build) throw new Error(`Unknown resource: ${params.uri}`);
      const data = await build;
      // Panel-focus hint: a parked click (requestTurnFocus) tells any view
      // that is NOT the focused turn to switch to it; the focused turn's own
      // payload carries focusPath (resolved + consumed by buildTurnDiff).
      // Per-file content payloads are not views — they never carry the hint.
      const nav = peekPendingTurnFocus();
      if (nav && data && typeof data === "object" && !data.error && !data.content && data.mode !== "turn")
        data.pendingTurnFocus = nav;
      return {
        contents: [
          { uri: params.uri, mimeType: "application/json", text: JSON.stringify(data) },
        ],
      };
    }
    case "resources/subscribe": {
      subs.add(params.uri);
      ensureWatchers();
      return {};
    }
    case "resources/unsubscribe": {
      subs.delete(params.uri);
      return {};
    }
    default:
      const err = new Error(`Method not found: ${method}`);
      err.code = -32601;
      throw err;
  }
}

// The ZCode plugin host (zcode.cjs __zcode-plugin-host) imports this module
// in-process and calls `await main()` — exporting main() is REQUIRED. When
// run directly (`node server.mjs`, e.g. tools/check-server.mjs) main() runs
// via the argv guard below, the same pattern as the official documents server.
export async function main() {
  // Boot wiring (0.10.8): the inbox watcher, the cold offset and the boot
  // heal must all be armed AT STARTUP — a restart mid-turn receives events
  // (the deploy's own stop!) before any turn read; without this, nothing
  // watched the inbox until the first tools/call, and those early appends
  // fell in the cold-offset gap: unseen by the watcher, skipped by the
  // first drain. This is the restart race's second half.
  ensureInboxWatcher();
  // Warm the turn store (0.11.0): the FIRST scan of a server life parses every
  // record (~2 s on the live 8.7k store); the panel usually opens seconds
  // after startup, so parse in the background — its first list read then hits
  // the warm cache instead of paying the full scan. setTimeout keeps the MCP
  // handshake (initialize/tools/list) completely ahead of the warm-up.
  setTimeout(() => {
    try {
      readTurnFiles();
    } catch {
      /* a warm-up failure is not a boot failure — the first read retries */
    }
  }, 250).unref?.();
  const rl = readline.createInterface({ input: process.stdin, terminal: false });
  rl.on("line", (line) => {
    line = line.trim();
    if (!line) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return; // not JSON — ignore the line
    }
    if (typeof msg.method !== "string") return;
    if (msg.id === undefined) return; // client notification — nothing to do
    handleRequest(msg)
      .then((result) => send({ jsonrpc: "2.0", id: msg.id, result }))
      .catch((e) =>
        send({
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: e.code ?? -32603, message: e.message ?? String(e) },
        }),
      );
  });
  log(`server up — workspace: ${WORKSPACE}`);
}

process.on("uncaughtException", (e) => log("uncaught:", e?.stack ?? e));
process.on("unhandledRejection", (e) => log("unhandled:", e?.stack ?? e));

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
