// turn-continuations — the PURE CORE of "the stop was the same turn" (0.24.0).
//
// Denotation: the owner answers the panel's Stop question per turn. `same`
// means the IMMEDIATELY NEXT turn of the same session is the continuation of
// the answered one: its files, its span and its final answer belong to the
// base record, and it is not listed on its own. `new` means nothing is folded
// (the answer only silences the question). A decision that arrives before the
// next turn exists links nothing yet — the same fold links it on the next
// read, at no extra state.
//
// Laws (tests/turn-continuations.test.mjs):
//   K1 NEXT      — a `same` decision links the next turn by start, never an
//                  earlier or farther one.
//   K2 TRANSITIVE— A←B and B←C yield records [A] with C's answer and span;
//                  the fold keeps the chain on its ROOT.
//   K3 NEW       — `same:false` hides nothing; unrelated records are intact.
//   K4 IDENTITY  — no decision → the very same array of records.
//   K5 SAFE      — a decision with no matching record, or a cycle, is ignored.
//
// Pure: time and records arrive as values; the edge persists decisions.

/** @typedef {{id:string, sid:string, appTurnId?:string, startedAt:string, stoppedAt:string, reply?:string, cancelled?:boolean}} TurnRecord */
/** @typedef {{sid:string, turnId:string, same:boolean, atMs:number}} StopDecision */

const startOf = (r) => Date.parse(r.startedAt ?? "") || 0;
const stopOf = (r) => Date.parse(r.stoppedAt ?? "") || startOf(r);

/** The record a decision answers: the app turnId when the merge kept it. */
function matches(record, sid, turnId) {
  return String(record.sid ?? "") === sid && (record.appTurnId ?? record.id) === turnId;
}

/**
 * @param {readonly TurnRecord[]} records the session's (or every task's)
 *   turns, MERGED with the tap representation, any order.
 * @param {readonly StopDecision[]} decisions the owner's answers, any order.
 * @returns {{records: TurnRecord[], hidden: string[]}} the folded records and
 *   the ids the fold consumed.
 */
export function applyStopDecisions(records, decisions) {
  if (!decisions?.length) return { records: [...records], hidden: [] };
  const bySid = new Map(); // sid → records sorted by start
  for (const r of records) {
    const sid = String(r.sid ?? "");
    const list = bySid.get(sid) ?? [];
    list.push(r);
    bySid.set(sid, list);
  }
  for (const list of bySid.values()) list.sort((a, b) => startOf(a) - startOf(b) || String(a.id).localeCompare(String(b.id)));

  const childOf = new Map(); // child id → root id
  const rootOf = (id) => {
    const seen = new Set();
    let cur = id;
    while (childOf.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = childOf.get(cur);
    }
    return cur;
  };
  const byId = new Map(records.map((r) => [r.id, r]));

  for (const d of [...decisions].sort((a, b) => (a.atMs ?? 0) - (b.atMs ?? 0))) {
    if (!d.same) continue;
    const list = bySid.get(String(d.sid ?? "")) ?? [];
    const base = list.find((r) => matches(r, String(d.sid ?? ""), String(d.turnId ?? "")));
    if (!base) continue; // K5: a decision for a turn the store no longer has
    const rootId = rootOf(base.id);
    const at = startOf(base);
    // K1: the IMMEDIATELY next record of this session, strictly after the
    // answered turn; the answered record itself may already be a child.
    const next = list.find((r) => startOf(r) > at || (startOf(r) === at && String(r.id) > String(base.id)));
    if (!next) continue; // pending: the fold links it when it appears
    if (rootOf(next.id) === rootId) continue; // K5: already in this chain
    if (next.id === rootId) continue;
    childOf.set(next.id, rootId);
  }
  if (!childOf.size) return { records: [...records], hidden: [] };

  // Fold each chain: the root keeps its start and prompt; the LATEST member
  // supplies the stop, the answer and the cancelled marker.
  const chains = new Map(); // root id → members
  for (const r of records) {
    const rootId = rootOf(r.id);
    const list = chains.get(rootId) ?? [];
    list.push(r);
    chains.set(rootId, list);
  }
  const hidden = [...childOf.keys()];
  const out = [];
  for (const r of records) {
    if (childOf.has(r.id)) continue;
    const members = chains.get(r.id) ?? [r];
    if (members.length === 1) {
      out.push(r);
      continue;
    }
    const last = members.reduce((a, b) => (stopOf(b) >= stopOf(a) ? b : a), r);
    out.push({
      ...r,
      stoppedAt: new Date(Math.max(...members.map(stopOf))).toISOString(),
      reply: last.reply ?? r.reply,
      cancelled: Boolean(last.cancelled),
    });
  }
  return { records: out, hidden };
}
