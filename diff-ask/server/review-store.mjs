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
// Persistence is a small JSON file owned by the server (the state dir that
// already holds turns); a corrupt or unreadable file degrades to "nothing was
// reviewed", never to an error. The store is bounded (a big repo browsed for
// months must not grow without a ceiling).

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const REVIEW_MISSING = "missing";
const REVIEW_VERSION = 1;
const MAX_FILES = 5000;
// Browsing older turns must not steal the mark from the current content: a
// file keeps a small history of reviewed signatures (oldest dropped first).
const MAX_SIGS_PER_FILE = 8;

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
 * @param {{maxFiles?: number, maxSigs?: number}} [opts]
 */
export function createReviewStore(filePath, opts = {}) {
  const maxFiles = Math.max(1, Number(opts.maxFiles) || MAX_FILES);
  const maxSigs = Math.max(1, Number(opts.maxSigs) || MAX_SIGS_PER_FILE);
  /** @type {Map<string, string[]>} abs path → reviewed signatures (newest last) */
  const files = new Map();
  let warned = false;

  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    const saved = parsed?.version === REVIEW_VERSION ? parsed.files : null;
    if (saved && typeof saved === "object") {
      for (const [abs, sigs] of Object.entries(saved)) {
        if (!abs || !Array.isArray(sigs)) continue;
        const clean = [...new Set(sigs.filter((s) => typeof s === "string" && s))].slice(-maxSigs);
        if (clean.length) files.set(abs, clean);
      }
    }
  } catch {
    /* missing or corrupt: an empty checklist, never a boot failure */
  }

  function persist() {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ version: REVIEW_VERSION, files: Object.fromEntries(files) }));
      fs.renameSync(tmp, filePath);
    } catch (e) {
      if (!warned) {
        warned = true;
        console.error(`review-store: could not persist ${filePath}: ${e?.message ?? e}`);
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
    /** Mark one content signature as reviewed (idempotent, bounded). */
    mark(abs, sig) {
      if (!abs || typeof sig !== "string" || !sig) return;
      const cur = files.get(abs) ?? [];
      if (cur.includes(sig)) {
        // Re-marking the newest signature keeps the LRU order honest without
        // duplicating it.
        files.delete(abs);
        files.set(abs, cur);
        return;
      }
      cur.push(sig);
      files.delete(abs);
      files.set(abs, cur.slice(-maxSigs));
      while (files.size > maxFiles) files.delete(files.keys().next().value);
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
      persist();
    },
  };
}
