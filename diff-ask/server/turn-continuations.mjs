// turn-continuations — the PURE CORE of the owner's turn boundaries (0.25.0).
//
// Denotation: a Diff Ask turn is a CHAIN of atomic app turns. The atomic turn
// is ZCode's turnId (one prompt → final answer, a mid-turn steer included). A
// chain keeps the first prompt, grows through every continuation and ends
// when the owner says so — never because the model happened to answer.
//
// Three inputs decide one boundary:
//   • the owner's answer at the panel's question (`same` / `new`);
//   • a manual "New turn" press, a CUT time: every turn that STARTED before
//     the cut stays in the previous chain, everything that starts at/after it
//     belongs to the next one (a running turn started earlier stays whole in
//     the previous chain — its record is atomic);
//   • the default: from `joinFromMs` (the first run of this version) onward an
//     unanswered boundary CONTINUES. Boundaries whose next turn predates the
//     epoch stay split, so the upgrade never rewrites history.
//
// Laws (tests/turn-continuations.test.mjs):
//   K1 CONTINUE  — with an active epoch, undecided consecutive turns chain
//                  (A←B←C); the root keeps the first prompt, the last member
//                  gives the stop, the answer and the cancelled marker.
//   K2 NEW       — `same:false` on the boundary after T cuts the next turn
//                  out; later boundaries are unaffected.
//   K3 SAME      — `same:true` joins (explicitly) and silences the question.
//   K4 CUT       — a cut strictly after T's start and at/before the next
//                  start splits that boundary, exactly like `new`.
//   K5 LATEST    — when a decision and a cut both touch a boundary, the one
//                  recorded LATER wins (the owner changed their mind).
//   K6 LEGACY    — with no epoch (Infinity), undecided turns stay split; a
//                  `same` decision still joins (the 0.24.0 behavior).
//   K7 SAFE      — decisions/cuts for missing turns or another session are
//                  ignored; a chain never crosses sessions.
//
// Pure: records, decisions, cuts and the epoch arrive as values — no fs, no
// clock. The server persists the state and wires the effects.

/** @typedef {{id:string, sid:string, appTurnId?:string, startedAt:string, stoppedAt:string, reply?:string, cancelled?:boolean}} TurnRecord */
/** @typedef {{sid:string, turnId:string, same:boolean, atMs:number}} TurnDecision */
/** @typedef {{sid:string, atMs:number}} TurnCut */

const startOf = (r) => Date.parse(r.startedAt ?? "") || 0;
const stopOf = (r) => Date.parse(r.stoppedAt ?? "") || startOf(r);
/** The boundary key: the app turnId when the merge kept it. */
const keyOf = (r) => String(r.appTurnId ?? r.id);

/** The folded chain: root's identity, last member's stop/answer, and the
 *  member keys the panel needs to name the pending boundary. */
function foldChain(chain) {
  const root = chain[0];
  const last = chain.at(-1);
  const latest = chain.reduce((a, b) => (stopOf(b) >= stopOf(a) ? b : a), root);
  return {
    ...root,
    stoppedAt: new Date(Math.max(...chain.map(stopOf))).toISOString(),
    reply: latest.reply ?? root.reply,
    cancelled: Boolean(latest.cancelled),
    memberKeys: chain.map(keyOf),
    memberIds: chain.map((r) => r.id),
    lastStartedAt: last.startedAt,
  };
}

/**
 * @param {readonly TurnRecord[]} records the atomic turns, any order.
 * @param {{decisions?:readonly TurnDecision[], cuts?:readonly TurnCut[], joinFromMs?:number}} [opts]
 * @returns {{records:TurnRecord[], hidden:string[]}} the folded chains (roots
 *   in input order) and the ids the fold consumed.
 */
export function applyTurnDecisions(records, { decisions = [], cuts = [], joinFromMs = Infinity } = {}) {
  if (!records?.length) return { records: [], hidden: [] };

  const bySid = new Map(); // sid → records
  for (const r of records) {
    const sid = String(r.sid ?? "");
    const list = bySid.get(sid) ?? [];
    list.push(r);
    bySid.set(sid, list);
  }

  // One answer per boundary; the latest write wins when the store kept older
  // rows (recordTurnDecision replaces, but migrated/edited files may not).
  const decisionByBoundary = new Map(); // sid\0key → decision
  for (const d of decisions ?? []) {
    const key = `${String(d.sid ?? "")}\0${String(d.turnId ?? "")}`;
    const prev = decisionByBoundary.get(key);
    if (!prev || Number(d.atMs ?? 0) >= Number(prev.atMs ?? 0)) decisionByBoundary.set(key, d);
  }

  const cutsBySid = new Map(); // sid → ascending cut times
  for (const c of cuts ?? []) {
    const atMs = Number(c.atMs);
    if (!Number.isFinite(atMs)) continue;
    const sid = String(c.sid ?? "");
    const list = cutsBySid.get(sid) ?? [];
    list.push(atMs);
    cutsBySid.set(sid, list);
  }
  for (const list of cutsBySid.values()) list.sort((a, b) => a - b);

  // The latest cut strictly after `a` and at/before `b` (the cut that falls
  // between two consecutive starts), or null.
  const cutBetween = (list, a, b) => {
    let found = null;
    for (const at of list) {
      if (at > a && at <= b) found = at;
      else if (at > b) break;
    }
    return found;
  };

  const chainOfRoot = new Map(); // root id → chain members
  for (const [sid, list] of bySid) {
    list.sort((a, b) => startOf(a) - startOf(b) || String(a.id).localeCompare(String(b.id)));
    const cutsHere = cutsBySid.get(sid) ?? [];
    let chain = [];
    let prev = null;
    for (const r of list) {
      let join = false;
      if (prev) {
        const at = startOf(r);
        const cut = cutBetween(cutsHere, startOf(prev), at);
        const decision = decisionByBoundary.get(`${sid}\0${keyOf(prev)}`);
        if (decision && (!cut || Number(decision.atMs ?? 0) >= cut)) join = Boolean(decision.same);
        else if (cut) join = false;
        else join = at >= joinFromMs;
      }
      if (prev && join) {
        chain.push(r);
      } else {
        if (chain.length) chainOfRoot.set(chain[0].id, chain);
        chain = [r];
      }
      prev = r;
    }
    if (chain.length) chainOfRoot.set(chain[0].id, chain);
  }

  const hidden = [];
  for (const chain of chainOfRoot.values()) for (const r of chain.slice(1)) hidden.push(r.id);
  // Roots in INPUT order: the fold never reshuffles the caller's list.
  const out = [];
  for (const r of records) {
    const chain = chainOfRoot.get(r.id);
    if (chain) out.push(foldChain(chain));
  }
  return { records: out, hidden };
}
