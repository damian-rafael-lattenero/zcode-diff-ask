#!/usr/bin/env node
// turns.mjs — the database of turns, read straight from ZCode's own truth.
//
// Denotation: «what every turn wrote» — the app's turn windows (turn_usage)
// joined with the workspace checkpoints it persisted for each one, through
// the same edge and pure layer the panel runs (app-store.appTurnFiles →
// turn-files aggregate). No panel, no MCP server, nothing else to break:
// when the Diff Ask UI is dead, this still answers.
//
// Read-only over the app's private store (the dbPath/artifacts env seams of
// app-store.mjs). Files carry a derived status letter, not git's: A =
// before is null (created), D = after is undefined (deleted), M = changed —
// the same semantics the server's turn payload uses.
//
// usage: node tools/turns.mjs [--since YYYY-MM-DD[THH:mm]] [--until ISO]
//                            [--session <fragment>] [--json]
import { DatabaseSync } from "node:sqlite";
import { appTurnFiles, dbPath } from "../server/app-store.mjs";

const parseWhen = (value, fallback) => (value ? new Date(value).getTime() : fallback);

// The turn windows the app recorded in [sinceMs, untilMs], with the session's
// title. One row per completed turn_usage; status rides as recorded.
function turnWindows(db, sinceMs, untilMs, sessionFilter) {
  const like = sessionFilter ? `%${sessionFilter}%` : null;
  const rows = db
    .prepare(
      `select tu.session_id, tu.started_at, tu.completed_at, tu.status, coalesce(s.title, '') as title
       from turn_usage tu left join session s on s.id = tu.session_id
       where tu.completed_at >= ? and tu.completed_at <= ?
       ${like ? "and (tu.session_id like ? or coalesce(s.title, '') like ?)" : ""}
       order by tu.started_at`,
    )
    .all(...(like ? [sinceMs, untilMs, like, like] : [sinceMs, untilMs]));
  return rows;
}

// Everything the owner asks of a turn: window, session, and per file —
// status letter and the aggregate's own line counts.
export async function turnsSince({ sinceMs, untilMs = Date.now(), sessionFilter = "" } = {}) {
  const db = new DatabaseSync(dbPath(), { readOnly: true });
  try {
    const windows = turnWindows(db, sinceMs, untilMs, sessionFilter);
    const out = [];
    for (const w of windows) {
      const changes = (await appTurnFiles({ sid: w.session_id, fromMs: w.started_at, toMs: w.completed_at })) ?? [];
      out.push({
        sid: w.session_id,
        title: w.title,
        startedAt: new Date(w.started_at).toISOString(),
        completedAt: new Date(w.completed_at).toISOString(),
        minutes: Math.round((w.completed_at - w.started_at) / 60_000),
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
      console.log(
        `\n${hhmm(t.startedAt)} → ${hhmm(t.completedAt)} (${t.minutes}m) · ${t.files.length} file${t.files.length === 1 ? "" : "s"} · ${t.title || t.sid}${t.status !== "completed" ? ` · ${t.status}` : ""}`,
      );
      for (const f of t.files)
        console.log(`    ${f.status}  +${f.additions} −${f.deletions}  ${f.path}${f.writes > 1 ? `  (${f.writes} writes)` : ""}`);
    }
    console.log(
      `\n== ${turns.length} turns · ${sum("writes")} file writes · +${sum("additions")} −${sum("deletions")} since ${new Date(sinceMs).toLocaleString()}`,
    );
  }
}
