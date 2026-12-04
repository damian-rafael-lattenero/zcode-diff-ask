// app-store.mjs — the EDGE that reads ZCode's own session store (0.10.10).
//
// Denotation: "the app's truth for one turn" — the workspace checkpoints the
// app persisted for a session inside the turn's prompt→stop window, turned
// into the same items its end-of-turn summary shows.
//
// Read-only and best-effort (degradation is an honest null, never an error):
// a missing database, a runtime without node:sqlite, a session the app does
// not know — each answers null and the caller keeps its own fallback. The
// store is the app's private shape: everything crossing this edge parses
// once in turn-files.mjs, and a shape the app moves degrades to null.
//
// Layout (the fork's NodeToolArtifactStore + sqlite session store):
//   ~/.zcode/cli/db/db.sqlite            session(id) · session_entry(session_id, type, time_created, data)
//   ~/.zcode/cli/artifacts/<sid>/<toolCallId>-tool-result-<uuid>.json   workspace_file_before_change
// Test seams: ZCODE_DIFF_ASK_APP_DB and ZCODE_DIFF_ASK_APP_ARTIFACTS.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { aggregateTurnFiles, parseCheckpointArtifact, parseCheckpointEvent } from "./turn-files.mjs";

const CHECKPOINT_TYPE = "runtime/workspace_checkpoint";
const MEMO_MAX = 64; // turns whose artifacts stay parsed

// The store's location (shared with tools/turns.mjs — the same env law).
export const dbPath = () =>
  process.env.ZCODE_DIFF_ASK_APP_DB || path.join(os.homedir(), ".zcode", "cli", "db", "db.sqlite");
const artifactsRoot = () =>
  process.env.ZCODE_DIFF_ASK_APP_ARTIFACTS || path.join(os.homedir(), ".zcode", "cli", "artifacts");
// The app's own folder name for a session.
const sanitizeSegment = (value) => value.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 120) || "unknown";

let sqliteLoader = null;
// Resolved once per server life; null = this runtime cannot read the store.
const loadSqlite = () =>
  (sqliteLoader ??= import("node:sqlite")
    .then((m) => m.DatabaseSync)
    .catch(() => null));

const memo = new Map(); // key → TurnFileChange[]

// "zcode-artifact://<sid>/<artifactId>" → the one file of the session folder carrying that id.
function artifactName(names, snapshotRef) {
  let id;
  try {
    id = decodeURIComponent(new URL(snapshotRef).pathname.split("/").pop());
  } catch {
    return null;
  }
  return id ? names.find((name) => name.includes(id)) ?? null : null;
}

// Checkpoint rows of the window → parsed artifacts, in write order. A row
// whose artifact is gone or unreadable is skipped: the turn shows what the
// app still has.
function readCheckpoints(sid, rows) {
  const dir = path.join(artifactsRoot(), sanitizeSegment(sid));
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const checkpoints = [];
  for (const row of rows) {
    const event = parseCheckpointEvent(row.data);
    if (event.tag !== "ok" || (event.value.scope !== "workspace" && event.value.scope !== "both")) continue;
    const name = artifactName(names, event.value.snapshotRef);
    if (!name) continue;
    const artifact = parseCheckpointArtifact(fs.readFileSync(path.join(dir, name), "utf8"));
    if (artifact.tag === "ok") checkpoints.push(artifact.value);
  }
  return checkpoints;
}

/**
 * The app's file changes of one turn window (prompt→stop of session `sid`),
 * or null when the app has no truth for it.
 * @param {{sid: string, fromMs: number, toMs: number}} window
 * @returns {Promise<import("./turn-files.mjs").TurnFileChange[] | null>}
 */
export async function appTurnFiles({ sid, fromMs, toMs }) {
  if (!sid) return null;
  const DatabaseSync = await loadSqlite();
  if (!DatabaseSync) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath(), { readOnly: true });
  } catch {
    return null;
  }
  try {
    if (!db.prepare("select 1 from session where id = ?").get(sid)) return null; // not an app session
    const rows = db
      .prepare(
        `select time_created, data from session_entry
         where session_id = ? and type = ? and time_created >= ? and time_created <= ?
         order by time_created`,
      )
      .all(sid, CHECKPOINT_TYPE, fromMs, toMs);
    // Rows come ordered from a fixed start, so their count and last stamp
    // identify the whole set: a closed window parses its artifacts once, a
    // live one only again once it has grown.
    const key = `${sid}\0${fromMs}\0${rows.length}\0${rows.at(-1)?.time_created ?? 0}`;
    if (!memo.has(key)) {
      memo.set(key, aggregateTurnFiles(readCheckpoints(sid, rows)));
      if (memo.size > MEMO_MAX) memo.delete(memo.keys().next().value);
    }
    return memo.get(key);
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
}

// ---- the turn list from the app's own store (0.19.0) ----------------------
//
// Denotation: a turn is a group of the session's workspace checkpoints by
// turnId. The tap (UserPromptSubmit/Stop hooks) only sees turns that STARTED
// through the prompt hook — and the fork deliberately skips it for background
// task notifications, subagent responses and other model-only inputs, so those
// turns were invisible (report 04/12: qwen_index's last turn missing). The app
// records EVERY turn in its own store; this reads it.
//
// Per turn: the prompt is the text of the user message the checkpoint points
// at (payload.messageId → message → part), the reply is the last assistant
// text under that same parent. Windows come from the checkpoints themselves.

/** `in (?, …)` chunks: SQLite caps the bound parameters per statement. */
const CHUNK = 300;
function chunked(list) {
  const out = [];
  for (let i = 0; i < list.length; i += CHUNK) out.push(list.slice(i, i + CHUNK));
  return out;
}

/** Texts of many messages at once: messageId → joined part text. */
function textsOfMessages(db, messageIds) {
  const out = new Map();
  for (const chunk of chunked(messageIds)) {
    const marks = chunk.map(() => "?").join(",");
    try {
      const rows = db
        .prepare(`select message_id, data from part where message_id in (${marks}) order by sequence`)
        .all(...chunk);
      for (const row of rows) {
        let text = "";
        try {
          text = JSON.parse(row.data).text ?? "";
        } catch {
          /* a part whose shape moved: skip it */
        }
        out.set(row.message_id, (out.get(row.message_id) ?? "") + text);
      }
    } catch {
      /* older stores have no part table: prompts stay empty */
    }
  }
  return out;
}

/** The last assistant answer under each prompt: userMessageId → reply text. */
function repliesOfMessages(db, sid, userMessageIds) {
  const out = new Map();
  const last = new Map(); // userMessageId → assistant message id (latest wins)
  for (const chunk of chunked(userMessageIds)) {
    const marks = chunk.map(() => "?").join(",");
    let rows;
    try {
      // ONE scan per chunk of the session's assistant messages; the parent link
      // and the role live inside `data`, so they are read in SQL (json_extract),
      // not by parsing thousands of rows in JS.
      rows = db
        .prepare(
          `select id, json_extract(data, '$.parentID') as pid, time_updated
           from message
           where session_id = ? and json_extract(data, '$.role') = 'assistant'
             and json_extract(data, '$.parentID') in (${marks})
           order by time_updated`,
        )
        .all(sid, ...chunk);
    } catch {
      return out;
    }
    for (const row of rows) if (row.pid) last.set(row.pid, row.id);
  }
  const texts = textsOfMessages(db, [...new Set(last.values())]);
  for (const [pid, id] of last) out.set(pid, texts.get(id) ?? "");
  return out;
}

const turnListCache = new Map(); // sid → { key, records }

/**
 * The app's turn records for one session, or null when the app does not know
 * it (no session row, no checkpoints, no sqlite). Each record matches the
 * tap's shape: id (the app's turnId), sid, workspace, prompt, reply,
 * startedAt, stoppedAt, source:"app". A turn still RUNNING has stoppedAt = its
 * latest checkpoint so far — the panel's next refresh sees it grow.
 *
 * Cost: a handful of queries for the WHOLE list (the per-turn lookups are
 * batched — 89 turns cost ~1 s when each was its own query), then cached by
 * the checkpoint set.
 */
export async function appTurnRecords({ sid }) {
  if (!sid) return null;
  const DatabaseSync = await loadSqlite();
  if (!DatabaseSync) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath(), { readOnly: true });
  } catch {
    return null;
  }
  try {
    const session = db.prepare("select directory from session where id = ?").get(sid);
    if (!session) return null;
    // Only what the grouping needs, extracted in SQL: parsing every
    // checkpoint's full JSON in JS was a large slice of the cold cost.
    const rows = db
      .prepare(
        `select time_created,
                json_extract(data, '$.turnId') as turn_id,
                json_extract(data, '$.payload.messageId') as message_id
         from session_entry
         where session_id = ? and type = ?
         order by time_created`,
      )
      .all(sid, CHECKPOINT_TYPE);
    if (!rows.length) return null;
    // The cache key is the checkpoint set itself: count + last stamp.
    const key = `${rows.length}:${rows.at(-1)?.time_created ?? 0}`;
    if (turnListCache.get(sid)?.key === key) return turnListCache.get(sid).records;

    const byTurn = new Map(); // turnId → { turnId, messageId, first, last }
    for (const row of rows) {
      const turnId = row.turn_id;
      if (!turnId) continue;
      const cur = byTurn.get(turnId) ?? {
        turnId,
        messageId: row.message_id ?? null,
        first: row.time_created,
        last: row.time_created,
      };
      cur.last = row.time_created;
      if (!cur.messageId && row.message_id) cur.messageId = row.message_id;
      byTurn.set(turnId, cur);
    }
    if (!byTurn.size) return null;
    const turns = [...byTurn.values()];
    const promptIds = [...new Set(turns.map((t) => t.messageId).filter(Boolean))];
    const prompts = textsOfMessages(db, promptIds);
    const replies = repliesOfMessages(db, sid, promptIds);
    const workspace = session.directory ?? "";
    const records = turns.map((t) => ({
      id: t.turnId,
      sid,
      workspace,
      prompt: (prompts.get(t.messageId) ?? "").trim(),
      reply: (replies.get(t.messageId) ?? "").trim(),
      startedAt: new Date(t.first).toISOString(),
      stoppedAt: new Date(t.last).toISOString(),
      source: "app",
      repos: [],
      outside: [],
    }));
    records.sort((a, b) => Date.parse(b.stoppedAt) - Date.parse(a.stoppedAt));
    turnListCache.set(sid, { key, records });
    if (turnListCache.size > MEMO_MAX) turnListCache.delete(turnListCache.keys().next().value);
    return records;
  } catch {
    return null;
  } finally {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
}
