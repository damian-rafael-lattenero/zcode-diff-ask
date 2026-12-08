// Persistent `git cat-file --batch -z` per repo — one long-lived process
// answers N object reads pipelined over stdin/stdout, instead of N `git show`
// spawns (measured 250 blobs: 377 ms with a 12-way spawn pool → 7 ms here).
//
// Wire protocol (probed live 2026-11-28 on this machine's git): requests are
// NUL-terminated (`HEAD:path\0` — so paths with newlines stay addressable,
// which `git show ref:path` also allowed). A hit replies `<oid> <type> <size>
// \n<size raw bytes>` followed by ONE separator byte — LF on this git, NUL on
// gits that extend -z to the output; the parser accepts either. A miss replies
// `<spec> missing\n` (or `ambiguous`). Replies arrive strictly in request
// order, so a FIFO of resolvers maps them back to callers.
//
// Semantics match the `gitShow` it replaces: null for missing, error or
// oversize. Content comes back utf8-decoded, like runGit's output.

import { spawn } from "node:child_process";

// A blob bigger than this is read-and-discarded (the stream must stay in sync)
// and reported null — same outcome as gitShow's CONTENT_LIMIT without
// buffering megabytes nobody would use.
const HARD_CAP_BYTES = 4_000_000;
// One "no progress at all" deadline for the whole in-flight queue: a git
// stuck on a corrupt repo or a wedged filesystem must fail the reads, never
// hang the MCP tool call (same bound as runGit's GIT_TIMEOUT_MS).
const STALL_TIMEOUT_MS = 30_000;
// Registry cap: the server diffs one workspace, but turn enrichment touches
// several repos per turn — keep the 8 most recently used, kill the rest.
const MAX_PROCS = 8;

class BatchProc {
  constructor(cwd, onDead) {
    this.cwd = cwd;
    this.onDead = onDead;
    this.queue = []; // resolvers, in reply order
    this.buf = Buffer.alloc(0);
    this.dead = false;
    this.stall = null;
    this.child = spawn("git", ["-C", cwd, "cat-file", "--batch", "-z"], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stdout.on("data", (d) => this.#onData(d));
    // Drain stderr so git's gripes can never backpressure the process.
    this.child.stderr.resume();
    this.child.stdin.on("error", () => {}); // EPIPE after death — die() flushes
    const die = () => this.#die();
    this.child.on("error", die);
    this.child.on("close", die);
  }

  request(spec) {
    return new Promise((resolve) => {
      this.queue.push(resolve);
      this.child.stdin.write(`${spec}\u0000`);
      this.#armStall();
    });
  }

  kill() {
    try {
      this.child.kill();
    } catch {
      /* already gone — close fires and cleans up */
    }
  }

  // Fail every queued read NOW. Replies already sitting in the OS buffer are
  // delivered after the kill was issued, so without this the reads could
  // settle with content the caller asked to abandon — and the test could not
  // tell a failed read from one that won the race (measured on the Linux
  // runner, 08/12: the reply beat the signal).
  failAll() {
    this.dead = true;
    if (this.stall) {
      clearTimeout(this.stall);
      this.stall = null;
    }
    for (const resolve of this.queue.splice(0)) resolve(null);
  }

  #armStall() {
    if (this.stall) clearTimeout(this.stall);
    if (this.queue.length === 0) return;
    this.stall = setTimeout(() => this.kill(), STALL_TIMEOUT_MS);
    this.stall.unref?.();
  }

  #onData(chunk) {
    if (this.dead) return;
    this.buf = this.buf.length === 0 ? chunk : Buffer.concat([this.buf, chunk]);
    this.#drain();
  }

  #drain() {
    for (;;) {
      const resolve = this.queue[0];
      if (resolve === undefined || this.buf.length === 0) return;
      const nl = this.buf.indexOf(0x0a);
      if (nl < 0) return; // header still incomplete
      const header = this.buf.subarray(0, nl).toString("utf8");
      const toks = header.split(" ");
      let size = Number(toks[2]);
      if (toks.length === 3 && Number.isInteger(size) && size >= 0) {
        // Hit: header\n + size bytes + one separator (\n here, \0 on newer gits).
        const total = nl + 1 + size + 1;
        if (this.buf.length < total) return; // wait for the body
        let content = null;
        if (size <= HARD_CAP_BYTES) {
          content = this.buf.subarray(nl + 1, nl + 1 + size).toString("utf8");
        } // else: consumed and discarded below — stream stays in sync
        this.buf = this.buf.subarray(total);
        this.#settle(content);
      } else if (toks.length === 2 && (toks[1] === "missing" || toks[1] === "ambiguous")) {
        this.buf = this.buf.subarray(nl + 1);
        this.#settle(null);
      } else {
        // Unknown reply shape: resyncing a desynced stream is how bytes get
        // misdelivered as file content — fail the queue and respawn instead.
        this.kill();
        return;
      }
    }
  }

  #settle(content) {
    const resolve = this.queue.shift();
    resolve(content);
    this.#armStall();
  }

  #die() {
    if (this.dead) return;
    this.dead = true;
    if (this.stall) clearTimeout(this.stall);
    // Every pending read fails honestly (same as gitShow on a spawn error);
    // the next request respawns a fresh process through the registry.
    for (const resolve of this.queue.splice(0)) resolve(null);
    this.onDead(this);
  }
}

const procs = new Map(); // cwd → BatchProc, Map order = LRU order

function obtain(cwd) {
  const existing = procs.get(cwd);
  if (existing && !existing.dead) {
    procs.delete(cwd);
    procs.set(cwd, existing); // refresh recency
    return existing;
  }
  const proc = new BatchProc(cwd, (p) => {
    const cur = procs.get(cwd);
    if (cur === p) procs.delete(cwd);
  });
  procs.set(cwd, proc);
  // Evict idle eldest procs past the cap; a proc with in-flight requests
  // (non-empty queue) would fail real reads if killed, so skip those.
  for (const [oldCwd, old] of procs) {
    if (procs.size <= MAX_PROCS) break;
    if (old.queue.length === 0 && old.cwd !== cwd) {
      procs.delete(oldCwd);
      old.kill();
    }
  }
  return proc;
}

// Content of `ref:path` as utf8 (or null if missing / ambiguous / oversize /
// the process died under us). One shared process per repo serves every caller.
export function catBatchShow(ref, p, cwd) {
  return obtain(cwd).request(`${ref}:${p}`);
}

// Test + shutdown hook: fail every pending read, kill every live process and
// clear the registry — a read in flight when the caller closes the batch ends
// as null, never as content that raced the signal.
export function closeAllGitBatch() {
  for (const proc of procs.values()) {
    proc.failAll();
    proc.kill();
  }
  procs.clear();
}
