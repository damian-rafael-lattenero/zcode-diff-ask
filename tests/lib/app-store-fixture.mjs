// A fake of ZCode's own session store (0.10.10): the two tables and the
// artifact layout the plugin's edge reads. It lets tests and the e2e rig
// play the app — the sessions it knows and the workspace checkpoints it
// persists as its tools write files.
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

// What the Write tool stores: the whole new content, no patch.
export const written = (p, after, existedBefore = false) => ({
  path: p,
  existedBefore,
  beforeContent: existedBefore ? "THE OLD CONTENT\n" : null,
  afterContent: after,
  structuredPatch: [],
});

// The single hunk an Edit checkpoint carries: the common head and tail stay
// untouched, the middle is replaced.
function patchBetween(before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail])
    tail++;
  return [
    {
      oldStart: head + 1,
      oldLines: a.length - head - tail,
      newStart: head + 1,
      newLines: b.length - head - tail,
      lines: [...a.slice(head, a.length - tail).map((l) => `-${l}`), ...b.slice(head, b.length - tail).map((l) => `+${l}`)],
    },
  ];
}

// What the Edit tool stores: the content before, the patch, no content after.
export const edited = (p, before, after) => ({
  path: p,
  existedBefore: true,
  beforeContent: before,
  afterContentLength: after.length,
  structuredPatch: patchBetween(before, after),
});

/** @param {string} dir a fresh tmp dir for this store */
export function createAppStore(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, "app.sqlite");
  const artifacts = path.join(dir, "artifacts");
  const db = new DatabaseSync(dbPath);
  db.exec(`
    create table session (
      id text primary key, parent_id text, title text, directory text,
      time_created integer
    );
    create table session_entry (
      id text primary key, session_id text not null, type text not null,
      time_created integer not null, data text not null
    );
    create index session_entry_session_type_idx on session_entry(session_id, type);
    create table message (
      id text primary key, session_id text not null, time_created integer not null,
      time_updated integer not null, data text not null, sequence integer
    );
    create table part (
      id text primary key, message_id text not null, session_id text not null,
      time_created integer not null, data text not null, sequence integer
    );
    create index part_message_idx on part(message_id);
    create table turn_usage (
      session_id text not null, turn_id text, trace_id text,
      user_message_id text, status text not null, started_at integer not null,
      first_model_start_at integer, first_token_at integer, completed_at integer,
      duration_ms integer, time_to_first_token_ms integer
    );
  `);
  let calls = 0;
  return {
    // Env for a server that must read THIS store.
    env: { ZCODE_DIFF_ASK_APP_DB: dbPath, ZCODE_DIFF_ASK_APP_ARTIFACTS: artifacts },
    dbPath,
    artifacts,
    know(sid, directory = null) {
      db.prepare("insert or ignore into session (id, directory) values (?, ?)").run(sid, directory);
      if (directory) db.prepare("update session set directory = ? where id = ?").run(directory, sid);
    },
    // A subagent session the app created DURING a turn: child of `parentSid`,
    // spawned at `atMs`. The parent link + spawn time are what the turn's
    // history reads (0.21.0).
    spawn(parentSid, sid, atMs, directory = null) {
      db.prepare("insert into session (id, parent_id, directory, time_created) values (?, ?, ?, ?)").run(
        sid, parentSid, directory, atMs,
      );
    },
    // A user prompt exactly as the app stores it: the message row + its text
    // part. Returns the message id checkpoints point at.
    prompt(sid, atMs, text) {
      const id = `msg_${randomUUID()}`;
      db.prepare("insert into message (id, session_id, time_created, time_updated, data, sequence) values (?, ?, ?, ?, ?, ?)").run(
        id, sid, atMs, atMs, JSON.stringify({ role: "user", agent: "zcode-agent" }), 1,
      );
      db.prepare("insert into part (id, message_id, session_id, time_created, data, sequence) values (?, ?, ?, ?, ?, ?)").run(
        `part_${randomUUID()}`, id, sid, atMs, JSON.stringify({ type: "text", text }), 1,
      );
      return id;
    },
    // The assistant's answer under one prompt (its summary in the turn list).
    answer(sid, atMs, userMessageId, text) {
      const id = `msg_${randomUUID()}`;
      db.prepare("insert into message (id, session_id, time_created, time_updated, data, sequence) values (?, ?, ?, ?, ?, ?)").run(
        id, sid, atMs, atMs, JSON.stringify({ role: "assistant", parentID: userMessageId }), 2,
      );
      db.prepare("insert into part (id, message_id, session_id, time_created, data, sequence) values (?, ?, ?, ?, ?, ?)").run(
        `part_${randomUUID()}`, id, sid, atMs, JSON.stringify({ type: "text", text }), 1,
      );
      return id;
    },
    // One app turn window (turn_usage) with its session title — the exact
    // columns the turns tool reads.
    turn(sid, fromMs, toMs, { status = "completed", title = null } = {}) {
      db.prepare("update session set title = ? where id = ?").run(title, sid);
      db.prepare(
        "insert into turn_usage (session_id, status, started_at, completed_at, duration_ms) values (?, ?, ?, ?, ?)",
      ).run(sid, status, fromMs, toMs, toMs - fromMs);
    },
    // One workspace checkpoint exactly as the app persists it: a
    // tool-result artifact plus its session_entry row. `messageId` is the
    // prompt message the checkpoint points at (the app's payload.messageId).
    checkpoint(sid, atMs, toolName, files, { messageId = null, turnId = null } = {}) {
      const id = `tool-result-${randomUUID()}`;
      const call = `call_${++calls}`;
      fs.mkdirSync(path.join(artifacts, sid), { recursive: true });
      fs.writeFileSync(
        path.join(artifacts, sid, `${call}-${id}.json`),
        JSON.stringify({
          version: 1,
          kind: "workspace_file_before_change",
          createdAt: new Date(atMs).toISOString(),
          toolCallId: call,
          toolName,
          files,
        }),
      );
      db.prepare("insert into session_entry (id, session_id, type, time_created, data) values (?, ?, ?, ?, ?)").run(
        `wc:${id}`,
        sid,
        "runtime/workspace_checkpoint",
        atMs,
        JSON.stringify({
          eventId: id,
          payload: {
            scope: "workspace",
            snapshotRef: `zcode-artifact://${sid}/${id}`,
            ...(messageId ? { messageId } : {}),
          },
          turnId: turnId ?? `turn_${sid}_${Math.floor(atMs / 60_000)}`,
        }),
      );
      return path.join(artifacts, sid, `${call}-${id}.json`);
    },
    close() {
      db.close();
    },
  };
}
