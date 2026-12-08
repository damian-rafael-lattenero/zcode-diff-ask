#!/usr/bin/env node
// turns.mjs — the database of turns, read straight from ZCode's own truth.
//
// Denotation: «what every turn wrote» — the app's turn windows (turn_usage)
// joined with the workspace checkpoints it persisted for each one, through
// the same edge and pure layer the panel runs (app-store.appTurnFiles →
// turn-files aggregate). A ZCode turn keeps running through a steer, so one
// turn_usage row can span several user messages: the app's own records cut it
// per real user input (app-store.appTurnRecords → turn-split), and this tool
// prints the same segments the panel lists. No panel, no MCP server, nothing
// else to break: when the Diff Ask UI is dead, this still answers.
//
// Read-only over the app's private store (the dbPath/artifacts env seams of
// app-store.mjs). Files carry a derived status letter, not git's: A =
// before is null (created), D = after is undefined (deleted), M = changed —
// the same semantics the server's turn payload uses.
//
// usage: node tools/turns.mjs [--since YYYY-MM-DD[THH:mm]] [--until ISO]
//                            [--session <fragment>] [--json]
import { DatabaseSync } from "node:sqlite";
import { appTurnFiles, appTurnRecords, dbPath } from "../server/app-store.mjs";

const parseWhen = (value, fallback) => (value ? new Date(value).getTime() : fallback);

// The turn windows the app recorded in [sinceMs, untilMs], with the session's
// title. One row per completed turn_usage; status rides as recorded.
function turnWindows(db, sinceMs, untilMs, sessionFilter) {
  const like = sessionFilter ? `%${sessionFilter}%` : null;
  const rows = db
    .prepare(
      `select tu.session_id, tu.turn_id, tu.started_at, tu.completed_at, tu.status, coalesce(s.title, '') as title
       from turn_usage tu left join session s on s.id = tu.session_id
       where tu.completed_at >= ? and tu.completed_at <= ?
       ${like ? "and (tu.session_id like ? or coalesce(s.title, '') like ?)" : ""}
       order by tu.started_at`,
    )
    .all(...(like ? [sinceMs, untilMs, like, like] : [sinceMs, untilMs]));
  return rows;
}

// Everything the owner asks of a turn: window, session, and per file —
// status letter and the aggregate's own line counts. A ZCode turn keeps
// running through a steer, so one turn_usage row can span several user
// messages: the app's records already cut it at each one (turn-split), and
// this reports the same segments the panel lists — never one lumped row.
export async function turnsSince({ sinceMs, untilMs = Date.now(), sessionFilter = "" } = {}) {
  const db = new DatabaseSync(dbPath(), { readOnly: true });
  try {
    const windows = turnWindows(db, sinceMs, untilMs, sessionFilter);
    const recordsBySid = new Map(); // one full read per session, reused by its turns
    const recordsFor = async (sid) => {
      if (!recordsBySid.has(sid)) recordsBySid.set(sid, (await appTurnRecords({ sid })) ?? []);
      return recordsBySid.get(sid);
    };
    const out = [];
    for (const w of windows) {
      const segments = (await recordsFor(w.session_id))
        .filter((r) => (w.turn_id ? r.parentTurnId === w.turn_id : true))
        .filter(
          (r) =>
            Date.parse(r.stoppedAt) >= w.started_at && Date.parse(r.startedAt) <= w.completed_at,
        )
        .sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
      // The app's truth when it has the session; the turn_usage window alone
      // otherwise (a bot line, a store that cannot be read).
      const parts = segments.length
        ? segments.map((r) => ({ rec: r, fromMs: Date.parse(r.startedAt), toMs: Date.parse(r.stoppedAt) }))
        : [{ rec: null, fromMs: w.started_at, toMs: w.completed_at }];
      for (const part of parts) {
        const changes = (await appTurnFiles({ sid: w.session_id, fromMs: part.fromMs, toMs: part.toMs })) ?? [];
        out.push({
          sid: w.session_id,
          title: w.title,
          prompt: part.rec?.prompt ?? "",
          startedAt: new Date(part.fromMs).toISOString(),
          completedAt: new Date(part.toMs).toISOString(),
          minutes: Math.round((part.toMs - part.fromMs) / 60_000),
          status: w.status,
          files: changes.map((f) => ({
            status: f.before === null ? "A" : f.after === undefined ? "D" : "M",
            additions: f.additions,
            deletions: f.deletions,
            writes: f.writeCount,
            tools: f.toolNames,
            path: f.path,
          })),
        });
      }
    }
    out.sort((a, b) => Date.parse(a.startedAt) - Date.parse(b.startedAt));
    return out;
  } finally {
    try {
      db.close();
    } catch {
      /* already closed */
    }
  }
}

// ---- the edge ----
const hhmm = (ms) =>
  new Date(ms).toLocaleTimeString([], { hour12: false, hour: "2-digit", minute: "2-digit" });
const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
const has = (name) => argv.includes(name);

if (import.meta.url === `file://${process.argv[1]}`) {
  const midnight = new Date().setHours(0, 0, 0, 0);
  const sinceMs = parseWhen(flag("--since"), midnight);
  const untilMs = parseWhen(flag("--until"), Date.now());
  const sessionFilter = flag("--session") ?? "";
  const turns = await turnsSince({ sinceMs, untilMs, sessionFilter });
  const sum = (k) => turns.reduce((n, t) => n + t.files.reduce((m, f) => m + (f[k] || 0), 0), 0);
  if (has("--json")) {
    console.log(JSON.stringify({ since: new Date(sinceMs).toISOString(), turns, totals: { turns: turns.length, files: sum("writes"), additions: sum("additions"), deletions: sum("deletions") } }, null, 2));
  } else {
    for (const t of turns) {
      const prompt = String(t.prompt ?? "").split("\n")[0].slice(0, 80);
      console.log(
        `\n${hhmm(t.startedAt)} → ${hhmm(t.completedAt)} (${t.minutes}m) · ${t.files.length} file${t.files.length === 1 ? "" : "s"} · ${t.title || t.sid}${prompt ? ` — ${prompt}` : ""}${t.status !== "completed" ? ` · ${t.status}` : ""}`,
      );
      for (const f of t.files)
        console.log(`    ${f.status}  +${f.additions} −${f.deletions}  ${f.path}${f.writes > 1 ? `  (${f.writes} writes)` : ""}`);
    }
    console.log(
      `\n== ${turns.length} turns · ${sum("writes")} file writes · +${sum("additions")} −${sum("deletions")} since ${new Date(sinceMs).toLocaleString()}`,
    );
  }
}
