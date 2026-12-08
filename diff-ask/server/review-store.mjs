// review-store.mjs — the EDGE that remembers which file CONTENTS were reviewed.
//
// Denotation: a review mark is a set of content signatures per file, keyed by
// the file's absolute path. "Reviewed" means "this exact content was read",
// never "the checkbox was clicked at some point": the panel compares the
// signature of the content it is about to show with the stored set, so a file
// that changes renders unchecked by itself — no timer, no event, no cleanup
// pass.
//
// Signatures:
//   content:<sha1>        the text the view shows (working tree, turn/tool
//                         snapshot, or commit blob) — the honest identity, and
//                         a no-op save (same bytes, new mtime) does NOT clear a
//                         mark;
//   stat:<mtimeMs>:<size>  binary or too-big content, where no text exists to
//                         hash — a change in either still clears the mark;
//   missing               deleted / gone: distinct from an empty file.
//
// The store also keeps the REVIEWED TEXT of the latest review per file (the
// snapshot) — not as a second source of truth, but as the baseline for "what
// changed since you reviewed": the panel diffs that text against the current
// content and shows only the delta. Snapshots are capped per file and in
// total, evicted oldest-first, and one per path (the mark history stays
// signature-only). A file with no snapshot simply shows no delta; the mark
// itself never depends on it.
//
// Persistence is a small JSON file owned by the server (the state dir that
// already holds turns); a corrupt or unreadable file degrades to "nothing was
// reviewed", never to an error. The store is bounded (a big repo browsed for
// months must not grow without a ceiling).

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const REVIEW_MISSING = "missing";
const REVIEW_VERSION = 2;
const MAX_FILES = 5000;
// Browsing older turns must not steal the mark from the current content: a
// file keeps a small history of reviewed signatures (oldest dropped first).
const MAX_SIGS_PER_FILE = 8;
// The since-review baseline: one text snapshot per file, bounded. A snapshot
// over the per-file cap is not kept (the delta is unavailable; the mark is
// unaffected), and the total budget evicts the oldest snapshots first.
const SNAPSHOT_DIR_NAME = "reviewed-snapshots";
// The baseline covers the app's checkpoint text in turn views, which has no
// reader cap (a working-view file is also capped at CONTENT_LIMIT = 300 000
// bytes by the server's reader, but a turn entry is not). 1M chars keeps a
// big reviewed file's delta alive; the 200k cap silently left every file over
// ~200k without a baseline — the mark survived, the checkbox cleared on the
// next change, and the delta could never appear. The TOTAL budget below is
// the real bound: a baseline past it only competes for space.
const MAX_SNAPSHOT_CHARS = 1_000_000;
const MAX_SNAPSHOT_BYTES = 256 * 1024 * 1024;

const sha1 = (text) => createHash("sha1").update(text, "utf8").digest("hex");

/** Signature of a text content, or null when there is no text to hash. */
export function contentSig(after) {
  return typeof after === "string" ? `content:${sha1(after)}` : null;
}

/** Signature of a file's on-disk identity; "missing" when it is gone. */
export function statSig(abs) {
  try {
    const st = fs.statSync(abs);
    return `stat:${Math.round(st.mtimeMs)}:${st.size}`;
  } catch {
    return REVIEW_MISSING;
  }
}

/**
 * The one signature a panel view compares against. Text wins (content);
 * binary/too-big content and unavailable text fall back to the stat identity;
 * a deletion is its own value, never "the empty file's hash".
 * @param {{after?: string|null, status?: string, gone?: boolean, abs?: string}} f
 * @returns {string}
 */
export function reviewSigOf({ after, status, gone, abs } = {}) {
  if (status === "D" || gone) return REVIEW_MISSING;
  return contentSig(after) ?? statSig(String(abs ?? ""));
}

/**
 * A review store backed by `filePath`. One instance per server life; the unit
 * tests build two instances on the same file to prove persistence.
 * @param {string} filePath
 * @param {{maxFiles?: number, maxSigs?: number, maxSnapshotChars?: number, maxSnapshotBytes?: number, snapshotsDir?: string}} [opts]
 */
export function createReviewStore(filePath, opts = {}) {
  const maxFiles = Math.max(1, Number(opts.maxFiles) || MAX_FILES);
  const maxSigs = Math.max(1, Number(opts.maxSigs) || MAX_SIGS_PER_FILE);
  const maxSnapshotChars = Math.max(1, Number(opts.maxSnapshotChars) || MAX_SNAPSHOT_CHARS);
  const maxSnapshotBytes = Math.max(1, Number(opts.maxSnapshotBytes) || MAX_SNAPSHOT_BYTES);
  const snapshotsDir = opts.snapshotsDir || path.join(path.dirname(filePath), SNAPSHOT_DIR_NAME);
  /** @type {Map<string, string[]>} abs path → reviewed signatures (newest last) */
  const files = new Map();
  /** @type {Map<string, {sig: string, file: string, bytes: number, at: number}>} abs → latest reviewed text */
  const snapshots = new Map();
  let warned = false;

  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    // v1 was signatures only; v2 adds the snapshots map (both load fine).
    if (parsed?.version === 1 || parsed?.version === 2) {
      const saved = parsed.files;
      if (saved && typeof saved === "object") {
        for (const [abs, sigs] of Object.entries(saved)) {
          if (!abs || !Array.isArray(sigs)) continue;
          const clean = [...new Set(sigs.filter((s) => typeof s === "string" && s))].slice(-maxSigs);
          if (clean.length) files.set(abs, clean);
        }
      }
      if (parsed.version === 2 && parsed.snapshots && typeof parsed.snapshots === "object") {
        for (const [abs, snap] of Object.entries(parsed.snapshots)) {
          if (!abs || !snap || typeof snap.sig !== "string" || !snap.sig) continue;
          const name = path.basename(String(snap.file ?? ""));
          if (!name || name !== snap.file) continue; // a ref never points outside the dir
          snapshots.set(abs, {
            sig: snap.sig,
            file: name,
            bytes: Math.max(0, Number(snap.bytes) || 0),
            at: Math.max(0, Number(snap.at) || 0),
          });
        }
      }
    }
  } catch {
    /* missing or corrupt: an empty checklist, never a boot failure */
  }

  // A ref whose file vanished (crash between write and persist, manual clean)
  // is no baseline: drop it. Orphan snapshot files (the other half of a crash)
  // are swept on boot so the directory can never grow by accident.
  for (const [abs, snap] of snapshots) {
    try {
      fs.accessSync(path.join(snapshotsDir, snap.file));
    } catch {
      snapshots.delete(abs);
    }
  }
  try {
    const names = fs.readdirSync(snapshotsDir);
    const refs = new Set([...snapshots.values()].map((s) => s.file));
    for (const name of names) {
      if (refs.has(name)) continue;
      try {
        fs.rmSync(path.join(snapshotsDir, name), { force: true });
      } catch {
        /* best effort */
      }
    }
  } catch {
    /* no snapshots dir yet */
  }

  function persist() {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(
        tmp,
        JSON.stringify({ version: REVIEW_VERSION, files: Object.fromEntries(files), snapshots: Object.fromEntries(snapshots) }),
      );
      fs.renameSync(tmp, filePath);
    } catch (e) {
      if (!warned) {
        warned = true;
        console.error(`review-store: could not persist ${filePath}: ${e?.message ?? e}`);
      }
    }
  }

  const snapshotPath = (snap) => path.join(snapshotsDir, snap.file);

  function dropSnapshot(abs) {
    const snap = snapshots.get(abs);
    if (!snap) return;
    snapshots.delete(abs);
    try {
      fs.rmSync(snapshotPath(snap), { force: true });
    } catch {
      /* gone already */
    }
  }

  // One snapshot per path, the LATEST review's text: the delta baseline. Over
  // the cap the baseline is not kept (and any older one is dropped — it would
  // compare against the wrong review); the mark itself is already persisted.
  function writeSnapshot(abs, sig, content) {
    if (typeof content !== "string" || content.length > maxSnapshotChars) {
      dropSnapshot(abs);
      return;
    }
    const bytes = Buffer.byteLength(content, "utf8");
    if (bytes > maxSnapshotBytes) {
      dropSnapshot(abs);
      return;
    }
    dropSnapshot(abs);
    let total = 0;
    for (const s of snapshots.values()) total += s.bytes;
    // Budget: evict the oldest snapshots (insertion order, newest last) until
    // this one fits. The marks stay; only the delta baseline goes.
    while (snapshots.size && total + bytes > maxSnapshotBytes) {
      const [oldAbs, old] = snapshots.entries().next().value;
      snapshots.delete(oldAbs);
      try {
        fs.rmSync(snapshotPath(old), { force: true });
      } catch {
        /* gone already */
      }
      total -= old.bytes;
    }
    try {
      fs.mkdirSync(snapshotsDir, { recursive: true });
      const file = `${sha1(abs).slice(0, 24)}.txt`;
      fs.writeFileSync(path.join(snapshotsDir, file), content);
      snapshots.set(abs, { sig, file, bytes, at: Date.now() });
    } catch (e) {
      if (!warned) {
        warned = true;
        console.error(`review-store: could not write a snapshot for ${abs}: ${e?.message ?? e}`);
      }
    }
  }

  return {
    file: filePath,
    /** Does this exact content carry a review mark? */
    has(abs, sig) {
      return Boolean(abs && sig) && (files.get(abs)?.includes(sig) ?? false);
    },
    /** Any reviewed content recorded for this path? (cheap gate for content reads) */
    hasAny(abs) {
      return Boolean(abs) && (files.get(abs)?.length ?? 0) > 0;
    },
    /** Reviewed signatures of one path (a copy; [] when none). */
    sigs(abs) {
      return [...(files.get(abs) ?? [])];
    },
    size() {
      return files.size;
    },
    /**
     * Would `writeSnapshot` keep this text? The callers that backfill an old
     * mark ask FIRST: a text over the cap would drop the ref and the mark
     * would be re-offered on every payload — one wasted persist each time.
     */
    canSnapshot(content) {
      if (typeof content !== "string") return false;
      if (content.length > maxSnapshotChars) return false;
      return Buffer.byteLength(content, "utf8") <= maxSnapshotBytes;
    },
    /**
     * Mark one content signature as reviewed (idempotent, bounded).
     * `content` (the view's text) becomes the since-review baseline when it is
     * a string; `null` means "no text" and drops any older baseline;
     * `undefined` leaves the baseline alone (signature-only callers).
     */
    mark(abs, sig, content) {
      if (!abs || typeof sig !== "string" || !sig) return;
      const cur = files.get(abs) ?? [];
      if (cur.includes(sig)) {
        // Re-marking the newest signature keeps the LRU order honest without
        // duplicating it.
        files.delete(abs);
        files.set(abs, cur);
      } else {
        cur.push(sig);
        files.delete(abs);
        files.set(abs, cur.slice(-maxSigs));
        while (files.size > maxFiles) {
          const evicted = files.keys().next().value;
          files.delete(evicted);
          dropSnapshot(evicted); // no marks, no delta
        }
      }
      if (content !== undefined) writeSnapshot(abs, sig, content);
      persist();
    },
    /** Remove ONE signature; other reviewed contents of the file stay. */
    unmark(abs, sig) {
      const cur = files.get(abs);
      if (!cur) return;
      const next = cur.filter((s) => s !== sig);
      if (next.length === cur.length) return;
      if (next.length) files.set(abs, next);
      else files.delete(abs);
      // Unchecking the baseline itself forgets the delta too.
      if (snapshots.get(abs)?.sig === sig) dropSnapshot(abs);
      persist();
    },
    /** The latest reviewed text (the delta baseline), or null. */
    readSnapshot(abs) {
      const snap = abs ? snapshots.get(abs) : null;
      if (!snap) return null;
      try {
        return fs.readFileSync(snapshotPath(snap), "utf8");
      } catch {
        return null;
      }
    },
    /** The reviewed snapshot ref for this path (presence check), or null. */
    snapshot(abs) {
      return (abs && snapshots.get(abs)) || null;
    },
  };
}
