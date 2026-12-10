// app-store.mjs — the EDGE that reads ZCode's own session store (0.10.10).
//
// Denotation: "the app's truth for one turn" — the workspace checkpoints the
// app persisted inside the turn's span, turned into the same items its
// end-of-turn summary shows, PLUS the checkpoints of the subagents that turn
// spawned (0.21.0 — descendants by session.parent_id). A subagent is an agent
// of the turn, not a turn of its own: its writes usually land in its own
// worktree (.worktrees/<repo>-<slug>), and reading only the parent session's
// id hid them (report 06/12: the bot-mirror Kotlin work never appeared in the
// turn that asked for it).
//
// 0.24.0 — the turn is the app's turnId, whole. A mid-turn steer keeps the
// same turnId on every message and checkpoint it produces, so it is NOT a new
// turn (0.23.2 cut it per user message and the pre-steer files vanished from
// the live view). The span is the turn's own messages, not its first
// checkpoint: opener (the real user message time) → final assistant answer.
// That span is also what decides which spawned agents belong to the turn: an
// agent spawned between the prompt and the parent's first write used to fall
// outside the checkpoint window and disappear. A turn with NO checkpoints of
// its own is still listed when an agent it spawned wrote files — the app's own
// end-of-turn summary does the same.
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
// Denotation: a turn is the app's turnId — every message and checkpoint that
// carries it, from the real user input that opened it to the final assistant
// answer. The tap (UserPromptSubmit/Stop hooks) only sees turns that STARTED
// through the prompt hook — and the fork deliberately skips it for background
// task notifications, subagent responses and other model-only inputs, so those
// turns were invisible (report 04/12: qwen_index's last turn missing). The app
// records EVERY turn in its own store; this reads it.
//
// A mid-turn steer (soft "⏳" or "⚡ cut and continue") keeps the SAME turnId —
// the app appends the steer to the running history and its work stays under the
// opening message — so it is one turn, not a boundary (0.23.2's per-input split
// removed the pre-steer files from the live view; reverted 0.24.0).
//
// Per record: the prompt is the opener's text, the reply is the last assistant
// answer under the LAST real user input (the steer's answer when there is one).
// The span is the turn's own messages: opener time → last message time, with
// the checkpoints as a floor/ceiling for stores that carry no message rows.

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

// Incremental reads: one entry per session, keyed by everything the answer
// depends on (checkpoint count/last stamp, message count/last edit, title,
// workspace). A new write in ONE session re-reads that session; browsing
// another task never pays for it again (0.24.0).
const sessionTurnCache = new Map(); // sid → { key, records }
const SESSION_CACHE_MAX = 400;

// ---- the turn's own messages: opener, last input, final answer, Stop ------
//
// One row per message, only the fields the turn list needs, read in SQL so
// the huge tool payloads never enter JS. A REAL user input opens the turn; a
// later real input (a ⏳ soft steer, a ⚡ cut-and-continue hard steer) is the
// SAME turn — the app keeps the turnId — and its answer is the turn's final
// one. Queued inputs (admittedDelivery "queue") run as their own later turn,
// so they are not inputs of this one.
//
// `turnResult: "cancelled"` on the turn's last assistant message is the
// user's Stop (the fork persists an AiSdkModelAdapterError with that marker);
// the panel turns it into the "same turn or new?" question.
const MESSAGE_FIELDS = `id, time_created, time_updated,
  json_extract(data, '$.anchor.turnId') as turn_id,
  json_extract(data, '$.role') as role,
  json_extract(data, '$.parentID') as parent_id,
  json_extract(data, '$.error.data.turnResult') as turn_result,
  coalesce(json_extract(data, '$.semantics.origin'), '') as origin,
  coalesce(json_extract(data, '$.metadata.inputIntent.admittedDelivery'), '') as admitted,
  coalesce(json_extract(data, '$.synthetic'), 0) as synthetic,
  coalesce(json_extract(data, '$.visibility'), '') as visibility,
  coalesce(json_extract(data, '$.metadata.visibility'), '') as meta_visibility`;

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

function messagesOfSession(db, sid) {
  try {
    return db
      .prepare(`select ${MESSAGE_FIELDS} from message where session_id = ? order by time_created`)
      .all(sid);
  } catch {
    return []; // a store without the message table: the checkpoints alone tell the story
  }
}

/**
 * turnId → { turnId, firstMs, lastMs, openerId, openerMs, lastInputId, cancelled }
 * — the turn's own timeline, in one fold over its messages.
 * @param {readonly Record<string, any>[]} messages a session's rows, time order
 */
function turnTimelines(messages) {
  const byTurn = new Map();
  for (const m of messages) {
    const turnId = String(m.turn_id ?? "");
    if (!turnId) continue;
    const cur = byTurn.get(turnId) ?? {
      turnId,
      firstMs: m.time_created,
      lastMs: m.time_updated ?? m.time_created,
      openerId: null,
      openerMs: 0,
      lastInputId: null,
      cancelled: false,
    };
    cur.firstMs = Math.min(cur.firstMs, m.time_created);
    cur.lastMs = Math.max(cur.lastMs, m.time_updated ?? m.time_created);
    if (m.role === "user" && isRealUserInput(m)) {
      if (!cur.openerId) {
        cur.openerId = m.id;
        cur.openerMs = m.time_created;
      }
      cur.lastInputId = m.id;
    }
    if (m.role === "assistant") cur.cancelled = m.turn_result === "cancelled";
    byTurn.set(turnId, cur);
  }
  return byTurn;
}

function checkpointsOfSession(db, sid) {
  try {
    return db
      .prepare(
        `select time_created,
                json_extract(data, '$.turnId') as turn_id,
                json_extract(data, '$.payload.messageId') as message_id
         from session_entry
         where session_id = ? and type = ?
         order by time_created`,
      )
      .all(sid, CHECKPOINT_TYPE);
  } catch {
    return [];
  }
}

// The spawn graph and the checkpoint counts, read ONCE per store read: the
// eligibility of a turn that wrote nothing itself is "an agent it spawned
// wrote something", and that question is asked for every turn.
function spawnMaps(db) {
  const childrenOf = new Map(); // parent id → [{ id, at }]
  const counts = new Map(); // session id → checkpoint rows
  try {
    for (const row of db.prepare(`select id, parent_id, time_created from session where parent_id is not null`).all()) {
      const list = childrenOf.get(row.parent_id) ?? [];
      list.push({ id: row.id, at: row.time_created ?? 0 });
      childrenOf.set(row.parent_id, list);
    }
    for (const row of db
      .prepare(`select session_id, count(*) as n from session_entry where type = ? group by session_id`)
      .all(CHECKPOINT_TYPE))
      counts.set(row.session_id, row.n);
  } catch {
    /* an older store: no descendants to attribute */
  }
  return { childrenOf, counts };
}

// Any agent spawned in the window (at any depth) with at least one checkpoint.
// Only the DIRECT children are windowed (a grandchild spawned later is still
// the subtree of an agent the turn started), matching appTurnFiles' walk.
function spawnedWorkNear({ childrenOf, counts }, sid, fromMs, toMs) {
  const subtreeHasWork = (id) =>
    (counts.get(id) ?? 0) > 0 || (childrenOf.get(id) ?? []).some((c) => subtreeHasWork(c.id));
  return (childrenOf.get(sid) ?? [])
    .filter((c) => c.at >= fromMs && c.at <= toMs)
    .some((c) => subtreeHasWork(c.id));
}

// The records of ONE session, one per turnId. The prompt is the opener's
// text; the reply is the last assistant answer under the LAST real input (the
// steer's answer when the user steered); the span is the turn's own messages,
// falling back to its checkpoints. A turn with no checkpoints of its own is
// kept only when an agent it spawned wrote — otherwise it changed no files.
function turnRecordsForSession(db, sid, { session, maps }) {
  const messages = messagesOfSession(db, sid);
  const checkpoints = checkpointsOfSession(db, sid);
  const timelines = turnTimelines(messages);
  const messageById = new Map(messages.map((m) => [m.id, m]));
  const marksByTurn = new Map();
  for (const cp of checkpoints) {
    const turnId = String(cp.turn_id ?? "");
    if (!turnId) continue;
    const list = marksByTurn.get(turnId) ?? [];
    list.push(cp);
    marksByTurn.set(turnId, list);
  }
  const rows = [];
  for (const turnId of new Set([...timelines.keys(), ...marksByTurn.keys()])) {
    const timeline = timelines.get(turnId);
    const marks = marksByTurn.get(turnId) ?? [];
    const firstMark = marks[0]?.time_created ?? 0;
    const lastMark = marks.at(-1)?.time_created ?? 0;
    const promptId = timeline?.openerId ?? marks.find((m) => m.message_id)?.message_id ?? null;
    // The opener's own timestamp beats the first checkpoint: an agent spawned
    // between the prompt and the parent's first write belongs to the turn.
    // Older stores carry no turnId on the prompt row — its id still matches.
    const promptMessage = promptId ? messageById.get(promptId) : null;
    const openedAt = timeline?.openerMs || promptMessage?.time_created || timeline?.firstMs || firstMark;
    const closedAt = Math.max(timeline?.lastMs ?? 0, lastMark, openedAt);
    const replyParentId = timeline?.lastInputId ?? promptId;
    const own = marks.length > 0;
    if (!own && !spawnedWorkNear(maps, sid, openedAt, closedAt)) continue;
    rows.push({
      id: turnId,
      sid,
      workspace: session.directory ?? "",
      promptId,
      replyParentId,
      startedAt: new Date(openedAt).toISOString(),
      stoppedAt: new Date(closedAt).toISOString(),
      cancelled: Boolean(timeline?.cancelled),
      taskTitle: session.title ?? "",
    });
  }
  if (!rows.length) return null;
  const promptIds = [...new Set(rows.map((r) => r.promptId).filter(Boolean))];
  const replyIds = [...new Set(rows.map((r) => r.replyParentId).filter(Boolean))];
  const prompts = textsOfMessages(db, promptIds);
  const replies = repliesOfMessages(db, sid, replyIds);
  return rows
    .map((r) => ({
      id: r.id,
      sid: r.sid,
      workspace: r.workspace,
      prompt: (prompts.get(r.promptId) ?? "").trim(),
      reply: (replies.get(r.replyParentId) ?? "").trim(),
      startedAt: r.startedAt,
      stoppedAt: r.stoppedAt,
      cancelled: r.cancelled,
      taskTitle: r.taskTitle,
      // The span ends at the turn's own final message: no late-flush band —
      // the next turn starts after it, and the band would pull its writes in.
      exactStop: true,
      source: "app",
      repos: [],
      outside: [],
    }))
    .sort((a, b) => Date.parse(b.stoppedAt) - Date.parse(a.stoppedAt));
}

// The per-session cache seam: a changed checkpoint set, a changed message set
// or a changed title re-reads THAT session; every other entry is reused.
function recordsForSessionCached(db, session, maps) {
  const sid = session.id;
  const cp = db
    .prepare(`select count(*) as n, max(time_created) as t from session_entry where session_id = ? and type = ?`)
    .get(sid, CHECKPOINT_TYPE);
  const msg = db
    .prepare(`select count(*) as n, max(time_updated) as t from message where session_id = ?`)
    .get(sid);
  const key = `${cp.n}:${cp.t}:${msg.n}:${msg.t}:${session.title ?? ""}:${session.directory ?? ""}`;
  const cached = sessionTurnCache.get(sid);
  if (cached?.key === key) return cached.records;
  const records = turnRecordsForSession(db, sid, { session, maps });
  sessionTurnCache.set(sid, { key, records });
  if (sessionTurnCache.size > SESSION_CACHE_MAX) sessionTurnCache.delete(sessionTurnCache.keys().next().value);
  return records;
}

/**
 * The app's turn records for one session, or null when the app does not know
 * it (no session row, no turn, no sqlite). Each record matches the tap's
 * shape: id (the app's turnId), sid, workspace, prompt, reply, startedAt,
 * stoppedAt, source:"app" — plus `cancelled` (the user stopped it) and
 * `taskTitle` (the session's title, for the turn's task label).
 *
 * Cost: one query for the changed session only (the cache key is the
 * session's checkpoint and message aggregates), then the batched text reads.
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
    const session = db.prepare("select id, title, directory from session where id = ?").get(sid);
    if (!session) return null;
    return recordsForSessionCached(db, session, spawnMaps(db));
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
 * Every top-level session's turn records, newest first, from ONE store read —
 * the identity-less global mode (CLI, tests, the e2e rig) where there is no
 * conversation to scope to. A panel always knows its sid and reads its own
 * session (appTurnRecords), so another task's turns never enter its list
 * (0.27.0). Subagent sessions never appear on their own: their checkpoints are
 * the parent turn's files (appTurnFiles). A delegation-only turn (no
 * checkpoint of its own, agents wrote) is included because the session
 * qualifies through a checkpointed descendant.
 *
 * null = the store cannot be read. Incremental: the session graph and the
 * candidate list are one cheap read; only sessions whose aggregates moved (the
 * live one) are re-parsed, so a running turn never re-reads the whole store.
 */
export async function appTurnRecordsAll() {
  const DatabaseSync = await loadSqlite();
  if (!DatabaseSync) return null;
  let db;
  try {
    db = new DatabaseSync(dbPath(), { readOnly: true });
  } catch {
    return null;
  }
  try {
    const sessions = db.prepare(`select id, parent_id, title, directory from session`).all();
    const byId = new Map(sessions.map((s) => [s.id, s]));
    const maps = spawnMaps(db);
    // A top-level session enters the list when any checkpointed session sits
    // under it — its own writes or a spawned agent's. The walk maps a child at
    // any depth to the top-level task that owns the turn.
    const candidates = new Set();
    for (const s of sessions) {
      if (!(maps.counts.get(s.id) ?? 0)) continue;
      let top = s;
      const seen = new Set();
      while (top.parent_id && byId.has(top.parent_id) && !seen.has(top.id)) {
        seen.add(top.id);
        top = byId.get(top.parent_id);
      }
      candidates.add(top.id);
    }
    const records = [];
    for (const sid of candidates) {
      records.push(...(recordsForSessionCached(db, byId.get(sid), maps) ?? []));
    }
    records.sort((a, b) => Date.parse(b.stoppedAt) - Date.parse(a.stoppedAt));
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

// The boundaries a steered turn was once cut at (0.23.2) died with the split:
// the panel and the CLI read whole turns now.

