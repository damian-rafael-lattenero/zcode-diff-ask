// turn-split — the PURE CORE of "a turn becomes as many turns as the user spoke".
//
// Denotation: one app turn (a turnId the store links all its checkpoints to)
// is cut at every REAL user input that entered its history. The first input
// opens the turn; each later one — a soft steer, a "cut and continue" hard
// steer, a plan-approval follow-up — is a boundary: the checkpoints before it
// belong to the previous segment, the ones at/after it to the new one. What
// each segment means is unchanged (a user message and the files it caused);
// only the window got finer.
//
// The boundary instant is the input's message time_created, i.e. the moment
// the app persisted it INTO the turn's history (for a guide that is the
// drain, not the admission): work already in flight stays with the step that
// was running, and everything after the steer belongs to the steer.
//
// Laws (each one a case in tests/turn-split.test.mjs):
//   S1 PARTITION   — every checkpoint lands in exactly one segment.
//   S2 ORDER       — segments ascend in time and never overlap (half-open).
//   S3 OWNER       — segment 0 is the opener and also takes any checkpoint
//                    older than the opener (the input owns its turn).
//   S4 EDGE        — a checkpoint at exactly a boundary belongs to the NEW
//                    segment.
//   S5 TOTAL       — no input → one segment (the caller's fallback prompt);
//                    no checkpoint → one zero-width segment per input.
//   S6 IDEMPOTENT  — re-splitting a segment with its own input returns it.
//
// Pure: no fs, no clock, no sqlite. Time and rows arrive as values; the
// server and the app-store edge only assemble and persist.

/** @typedef {{ms:number}} CheckpointMark time_created of one workspace checkpoint */
/** @typedef {{messageId:string, turnId:string, atMs:number}} UserInput a real user message inside the turn */
/** @typedef {{index:number, input:UserInput|null, fromMs:number, toMs:number, count:number}} TurnSegment */

const byTime = (a, b) => a.atMs - b.atMs || String(a.messageId).localeCompare(String(b.messageId));

/**
 * Split one turn's checkpoint marks at its real user inputs (S1–S6).
 *
 * @param {readonly CheckpointMark[]} checkpoints the turn's writes, any order.
 * @param {readonly UserInput[]} inputs the turn's real user inputs, any
 *   order; `inputs[0]` after sorting opens the turn.
 * @returns {TurnSegment[]} one segment per input (plus the opener-only segment
 *   when there is no input at all), in time order.
 */
export function splitTurnAtInputs(checkpoints, inputs) {
  const bounds = [...inputs].sort(byTime);
  const marks = [...checkpoints].map((c) => Number(c.ms)).filter((ms) => Number.isFinite(ms)).sort((a, b) => a - b);
  if (!bounds.length) {
    return [
      {
        index: 0,
        input: null,
        fromMs: marks[0] ?? 0,
        toMs: marks.at(-1) ?? 0,
        count: marks.length,
      },
    ];
  }
  // S3: segment 0 takes everything younger than the second input — including
  // any mark older than the opener itself.
  const counts = new Array(bounds.length).fill(0);
  let k = 0;
  for (const ms of marks) {
    // S4: `<=` — a write stamped at the boundary is the new input's work.
    while (k + 1 < bounds.length && bounds[k + 1].atMs <= ms) k++;
    counts[k]++;
  }
  let cursor = 0;
  return bounds.map((input, index) => {
    const count = counts[index];
    const fromMs = count ? marks[cursor] : input.atMs;
    const toMs = count ? marks[cursor + count - 1] : input.atMs;
    cursor += count;
    return { index, input, fromMs, toMs, count };
  });
}
