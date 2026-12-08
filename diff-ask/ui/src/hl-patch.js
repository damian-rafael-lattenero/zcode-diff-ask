// hl-patch.js — the PURE half of coloring a patch-only file (0.23.0).
//
// Denotation: a patch-only entry has no `before`/`after` — the server caps
// whole-file content (CONTENT_LIMIT, the shared payload budget,
// MAX_CONTENT_FILES) — so the entry renders from its -U10 patch and the source
// lines exist only in the rows pierre drew. `patchTokenRows` answers, for each
// row, the token line of that row: rows are grouped per hunk (a gap in
// pierre's unified line index) and tokenized per SIDE in document order, so a
// multi-line comment or string inside one hunk keeps its state. The collapsed
// lines between hunks are unknown, so a new hunk starts a new tokenization
// run — the honest maximum a patch allows.
//
// The tokenizer arrives as a callback: this module never touches shiki, the
// theme, the DOM or the clock.

/** The row type that does NOT belong to each side. Context belongs to both. */
const SIDES = [
  { skip: "change-addition" }, // before: context + deletions
  { skip: "change-deletion" }, // after:  context + additions (paints context last)
];

/**
 * Groups of row positions, one group per hunk: `index` (pierre's unified line
 * index) is consecutive inside a hunk and jumps across the collapsed lines
 * between hunks. A missing index is not a boundary — no evidence, no split.
 * @param {{index: number}[]} rows
 * @returns {number[][]}
 */
export function hunkGroups(rows) {
  const groups = [];
  let cur = [];
  for (let i = 0; i < rows.length; i++) {
    if (cur.length) {
      const prev = rows[cur[cur.length - 1]].index;
      const next = rows[i].index;
      if (Number.isFinite(prev) && Number.isFinite(next) && next !== prev + 1) {
        groups.push(cur);
        cur = [];
      }
    }
    cur.push(i);
  }
  if (cur.length) groups.push(cur);
  return groups;
}

/**
 * Token line of every row, keyed by the row's position in `rows`.
 * @param {{type: string, index: number, text: string}[]} rows
 * @param {(lines: string[]) => (Array<Array<{content: string, color?: string}>> | null)} tokenize
 * @returns {Map<number, Array<{content: string, color?: string}>>}
 */
export function patchTokenRows(rows, tokenize) {
  const out = new Map();
  for (const group of hunkGroups(rows)) {
    for (const { skip } of SIDES) {
      const positions = group.filter((i) => rows[i].type !== skip);
      if (!positions.length) continue;
      const tokens = tokenize(positions.map((i) => rows[i].text));
      if (!tokens) continue;
      positions.forEach((i, k) => {
        if (tokens[k]) out.set(i, tokens[k]);
      });
    }
  }
  return out;
}
