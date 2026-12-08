// app-store.mjs — the EDGE that reads ZCode's own session store (0.10.10).
//
// Denotation: "the app's truth for one turn" — the workspace checkpoints the
// app persisted inside the turn's prompt→stop window, turned into the same
// items its end-of-turn summary shows, PLUS the checkpoints of the subagents
// that turn spawned (0.21.0 — descendants by session.parent_id). A subagent
// is an agent of the turn, not a turn of its own: its writes usually land in
// its own worktree (.worktrees/<repo>-<slug>), and reading only the parent
// session's id hid them (report 06/12: the bot-mirror Kotlin work never
// appeared in the turn that asked for it).
//
// Read-only and best-effort (degradation is an honest null, never an error):
// a missing database, a runtime without node:sqlite, a session the app does
// not know — each answers null and the caller keeps its own fallback. The
// store is the app's private shape: everything crossing this edge parses
// once in turn-files.mjs, and a shape the app moves degrades to null.
//
// Layout (the fork's NodeToolArtifactStore + sqlite session store):
//   ~/.zcode/cli/db/db.sqlite            session(id, parent_id, time_created) · session_entry(session_id, type, time_created, data)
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
export const artifactsRoot = () =>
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

// Sessions the turn SPAWNED (0.21.0): the app links a child session to the
// session that created it (session.parent_id), so one recursive walk yields
// descendants at any depth (a subagent may spawn its own). The spawn time is
// the child's time_created; a child spawned inside the turn window belongs to
// the turn, and so does its whole subtree. ALL of a child's checkpoints
// belong to that turn — a background agent keeps writing after the parent
// answered, and that work is still what the prompt achieved. A child resumed
// by a later turn keeps its original spawn time, so its later writes stay with
// the turn that spawned it (the unit is the AGENT, which is the honest
// attribution for a history).
function spawnedSessions(db, sid, fromMs, toMs) {
  let rows;
  try {
    rows = db
      .prepare(
        `with recursive descendants(id, root_created) as (
           select id, time_created from session where parent_id = ?
           union all
           select s.id, d.root_created from session s join descendants d on s.parent_id = d.id
         )
         select id, root_created from descendants`,
      )
      .all(sid);
  } catch {
    return []; // an older store without parent_id: no descendants to read
  }
  return [...new Set(rows.filter((r) => r.root_created >= fromMs && r.root_created <= toMs).map((r) => r.id))];
}

// Checkpoint rows of one session → parsed artifacts with their write stamp.
// A row whose artifact is gone or unreadable is skipped: the turn shows what
// the app still has. `ms` lets the caller merge sessions in write order.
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
    if (artifact.tag === "ok") checkpoints.push({ ms: row.time_created, checkpoint: artifact.value });
  }
  return checkpoints;
}

/**
 * The app's file changes of one turn window (prompt→stop of session `sid`),
 * or null when the app has no truth for it. The turn's own checkpoints plus
 * every subagent session it spawned in the window, merged in write order.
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
    const ownRows = db
      .prepare(
        `select time_created, data from session_entry
         where session_id = ? and type = ? and time_created >= ? and time_created <= ?
         order by time_created`,
      )
      .all(sid, CHECKPOINT_TYPE, fromMs, toMs);
    // A subagent's session is the turn's agent: read its rows WHOLE (its work
    // can outlive the parent's stop by design). One query per child; the
    // walk itself is a single recursive lookup.
    const childRows = spawnedSessions(db, sid, fromMs, toMs).map((childSid) => ({
      sid: childSid,
      rows: db
        .prepare(
          `select time_created, data from session_entry
           where session_id = ? and type = ?
           order by time_created`,
        )
        .all(childSid, CHECKPOINT_TYPE),
    }));
    // The memo key is every INPUT of the answer: the window's own rows plus
    // each child's rows (count + last stamp). A live turn grows when the
    // parent OR a subagent writes.
    const sig = (rows) => `${rows.length}:${rows.at(-1)?.time_created ?? 0}`;
    const key = [sid, fromMs, sig(ownRows), ...childRows.map((c) => `${c.sid}:${sig(c.rows)}`)].join("\0");
    if (!memo.has(key)) {
      // Write order across sessions: first-before → final-after stays the
      // truth even when parent and child both touched one path.
      const merged = [...readCheckpoints(sid, ownRows), ...childRows.flatMap((c) => readCheckpoints(c.sid, c.rows))].sort(
        (a, b) => a.ms - b.ms,
      );
      memo.set(key, aggregateTurnFiles(merged.map((p) => p.checkpoint)));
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
