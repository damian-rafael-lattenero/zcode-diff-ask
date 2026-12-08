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
import { splitTurnAtInputs } from "./turn-split.mjs";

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
// A ZCode turn keeps running through a mid-turn steer, so its checkpoint group
// is finer than what the user said: 0.23.2 cuts it at every real user message
// that entered the history (turn-split.mjs), and each cut becomes its own
// record — a steer that wrote nothing is still a turn.
//
// Per record: the prompt is the text of the boundary's user message, the reply
// is the last assistant text under that same parent. Windows come from the
// checkpoints themselves, exact at both ends (a later segment starts at the
// boundary, so the +2 s late-flush guard would leak its writes backwards).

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

// ---- real user inputs: the turn's boundaries (0.23.2) --------------------
//
// A turn is named by the turnId its checkpoints share; every REAL user
// message carrying that turnId is one speech act inside it: the first opens
// the turn, each later one — a ⏳ soft steer, a ⚡ cut-and-continue hard steer,
// a plan-approval follow-up — opens a new one. The message's time_created is
// when the app persisted it INTO the turn's history (for a guide that is the
// drain, not the admission), which is the honest split instant: work already
// in flight stays with the step that was running.
//
// Queued inputs (admittedDelivery "queue") are NOT boundaries: a queued
// message runs as its own turn after this one stops. Older stores carry no
// `semantics`: the app's synthetic markers then decide (a reminder is
// synthetic or model-only; a typed prompt is neither).

function isRealUserInput(row) {
  if (row.admitted === "queue") return false;
  const origin = String(row.origin ?? "");
  if (origin === "real_user") return true;
  if (origin) return false; // agent_runtime, system, …
  return (
    Number(row.synthetic) !== 1 &&
    row.visibility !== "model-only" &&
    row.meta_visibility !== "model-only"
  );
}

/** @returns {{messageId:string, turnId:string, atMs:number}[]} */
function userInputsOf(db, sid) {
  let rows;
  try {
    rows = db
      .prepare(
        `select id,
                time_created,
                json_extract(data, '$.anchor.turnId') as turn_id,
                coalesce(json_extract(data, '$.semantics.origin'), '') as origin,
                coalesce(json_extract(data, '$.metadata.inputIntent.admittedDelivery'), '') as admitted,
                coalesce(json_extract(data, '$.synthetic'), 0) as synthetic,
                coalesce(json_extract(data, '$.visibility'), '') as visibility,
                coalesce(json_extract(data, '$.metadata.visibility'), '') as meta_visibility
         from message
         where session_id = ? and json_extract(data, '$.role') = 'user'
         order by time_created`,
      )
      .all(sid);
  } catch {
    return []; // a store without the message table: no boundaries to read
  }
  return rows
    .filter(isRealUserInput)
    .map((row) => ({
      messageId: row.id,
      turnId: String(row.turn_id ?? ""),
      atMs: row.time_created,
    }))
    .filter((input) => input.turnId);
}

/**
 * The app's turn records for one session, or null when the app does not know
 * it (no session row, no checkpoints, no sqlite). Each record matches the
 * tap's shape: id (the app's turnId — a steered turn appends `~<messageId>`
 * per segment), sid, workspace, prompt, reply, startedAt, stoppedAt,
 * source:"app". A turn still RUNNING has stoppedAt = its latest checkpoint so
 * far — the panel's next refresh sees it grow.
 *
 * Cost: a handful of queries for the WHOLE list (the per-turn lookups are
 * batched — 89 turns cost ~1 s when each was its own query), then cached by
 * the checkpoint set and the user inputs.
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
    // The cache key is every INPUT of the answer: the checkpoint set AND the
    // user inputs (a steer arrives with no new checkpoint; the list must still
    // see the boundary).
    const inputs = userInputsOf(db, sid);
    const lastInput = inputs.at(-1);
    const key = `${rows.length}:${rows.at(-1)?.time_created ?? 0}:${inputs.length}:${lastInput?.atMs ?? 0}:${lastInput?.messageId ?? ""}`;
    if (turnListCache.get(sid)?.key === key) return turnListCache.get(sid).records;

    const byTurn = new Map(); // turnId → { turnId, messageId, marks }
    for (const row of rows) {
      const turnId = row.turn_id;
      if (!turnId) continue;
      const cur = byTurn.get(turnId) ?? { turnId, messageId: null, marks: [] };
      cur.marks.push({ ms: row.time_created });
      if (!cur.messageId && row.message_id) cur.messageId = row.message_id;
      byTurn.set(turnId, cur);
    }
    if (!byTurn.size) return null;
    const inputsByTurn = new Map();
    for (const input of inputs) {
      if (!byTurn.has(input.turnId)) continue;
      const list = inputsByTurn.get(input.turnId) ?? [];
      list.push(input);
      inputsByTurn.set(input.turnId, list);
    }
    // One record per segment. A steered turn yields its opener plus one record
    // per steer; a steer is a turn because the user spoke, so it is listed even
    // when it wrote nothing. The opener keeps the old rule: with no checkpoints
    // of its own it is the tap's (or the live row's) story.
    const segments = [];
    for (const turn of byTurn.values()) {
      for (const seg of splitTurnAtInputs(turn.marks, inputsByTurn.get(turn.turnId) ?? [])) {
        if (seg.index === 0 && seg.count === 0) continue;
        segments.push({ turn, seg });
      }
    }
    if (!segments.length) return null;
    const promptIds = [
      ...new Set(
        segments.map(({ turn, seg }) => seg.input?.messageId ?? turn.messageId).filter(Boolean),
      ),
    ];
    const prompts = textsOfMessages(db, promptIds);
    const replies = repliesOfMessages(db, sid, promptIds);
    const workspace = session.directory ?? "";
    const records = segments.map(({ turn, seg }) => {
      const messageId = seg.input?.messageId ?? turn.messageId;
      return {
        // Segment 0 keeps the turn's own id (stable for the whole turn); a
        // steer appends its message id — "~" is opaque and URL-safe.
        id: seg.index === 0 ? turn.turnId : `${turn.turnId}~${seg.input.messageId}`,
        sid,
        workspace,
        prompt: (prompts.get(messageId) ?? "").trim(),
        reply: (replies.get(messageId) ?? "").trim(),
        startedAt: new Date(seg.fromMs).toISOString(),
        stoppedAt: new Date(seg.toMs).toISOString(),
        source: "app",
        repos: [],
        outside: [],
        // Split identity for the server's merge (0.23.2): a tap record of the
        // same turn is trimmed at its first steer's `boundaryAt`, and an app
        // segment's stop is exact (no late-flush guard).
        parentTurnId: turn.turnId,
        segIndex: seg.index,
        boundaryAt: seg.input ? new Date(seg.input.atMs).toISOString() : null,
        exactStop: true,
      };
    });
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

/**
 * The real-user input signal of one session since `fromMs`: a compact string
 * that moves exactly when the user speaks (count + latest message id). The
 * server's database watcher compares it to repaint a LIVE turn when a steer
 * lands — the store also changes on every streamed token, so the notification
 * must not fire on raw writes. null = the store could not be read.
 * @param {{sid:string, fromMs:number}} window
 * @returns {Promise<string|null>}
 */
export async function appInputSignal({ sid, fromMs }) {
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
    const rows = db
      .prepare(
        `select id,
                time_created,
                json_extract(data, '$.anchor.turnId') as turn_id,
                coalesce(json_extract(data, '$.semantics.origin'), '') as origin,
                coalesce(json_extract(data, '$.metadata.inputIntent.admittedDelivery'), '') as admitted,
                coalesce(json_extract(data, '$.synthetic'), 0) as synthetic,
                coalesce(json_extract(data, '$.visibility'), '') as visibility,
                coalesce(json_extract(data, '$.metadata.visibility'), '') as meta_visibility
         from message
         where session_id = ? and time_created >= ? and json_extract(data, '$.role') = 'user'
         order by time_created`,
      )
      .all(sid, fromMs);
    const inputs = rows.filter((row) => isRealUserInput(row) && row.turn_id);
    return `${inputs.length}:${inputs.at(-1)?.id ?? ""}`;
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
/**
 * The REAL user inputs of one session inside [fromMs, toMs], with their text:
 * the boundaries a steered turn is cut at. Exposed for tools/turns.mjs so the
 * CLI and the panel tell the same story — null means the store could not be
 * read (the caller keeps its whole-window row).
 * @param {{sid:string, fromMs:number, toMs:number}} window
 * @returns {Promise<{messageId:string, turnId:string, atMs:number, prompt:string}[] | null>}
 */
export async function appUserInputs({ sid, fromMs, toMs }) {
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
    if (!db.prepare("select 1 from session where id = ?").get(sid)) return null;
    const inputs = userInputsOf(db, sid).filter((i) => i.atMs >= fromMs && i.atMs <= toMs);
    if (!inputs.length) return [];
    const prompts = textsOfMessages(db, inputs.map((i) => i.messageId));
    return inputs.map((i) => ({ ...i, prompt: (prompts.get(i.messageId) ?? "").trim() }));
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
