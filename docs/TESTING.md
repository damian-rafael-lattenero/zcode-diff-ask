# Testing Diff Ask

The pyramid, with real timings, how the e2e rig works inside, and the pits
we kept learning from (so we do not fall in again). For the architecture,
[ARCHITECTURE.md](ARCHITECTURE.md).

---

## Summary

| Level | Files | What it covers | Count | Time (M1, mid-load) |
|---|---|---|---|---|
| Unit (pure lib) | `tests/lib.test.mjs`, `lib-frag`, `lib-merge` | tokenizers, LCS word-diff, `revertLines`/`revertFrags`/`surgeryLine`/`restoreOldWords`, space cuts, `wordRanges` | 80 total | **~7 s** |
| Unit (MCP server) | `tests/server-*.test.mjs` | diff modes, 📸 turns, `write_file` + conflicts/shelve, parsing — with REAL git repos in tmp | ↑ | ↑ |
| Integration | `tests/revert-integration.test.mjs` | lib → `writeFileGuarded` → `git diff` closes the circuit in a real tmp repo | ↑ | ↑ |
| E2E | `tests/e2e/revert.e2e.mjs` | the REAL panel (`dist/panel.html`) + REAL server, **real mouse and keyboard** via CDP, every revert verified against git | **100+ checks** | **~2 min** |

```bash
npm test          # 80/80 in ~7 s
npm run test:e2e  # 100+ checks in ~2 min (requires Google Chrome installed)
```

0.11.0 adds `tests/server-turns-light.test.mjs` (the light turn payload
carries no before/after; `buildTurnFile` answers one file byte-identical to
the full build; the turn store re-parses only the changed record) and the
e2e's section X now proves the LAZY turn end to end: the panel's payload says
`light: true` with `deferred` files and no content, expanding a file fetches
exactly that file's before/after, and the content is cached. The general
health block also asserts the progress bar and the skeleton animation are
wired.

0.20.0 adds `tests/review-store.test.mjs` + `tests/server-review.test.mjs`
(a mark is content-addressed: a no-op save keeps it, a content edit clears it,
an old commit or turn keeps its own snapshot, and a path that escapes the
workspace is refused) and an e2e section that clicks the header checkbox with
a real mouse and watches it clear after a disk edit — the reactive refresh
proves the whole loop, not just the DOM state.

0.22.0 extends both: the store tests cover the reviewed-text snapshots
(persistence, per-file and total caps, v1→v2 upgrade, a ref that escapes the
dir, orphan GC), the server tests assert `reviewStale` plus the baseline text
per view, and the same e2e section now waits for the since-review mini-diff
(its rows contain the reviewed and the current line), then re-checks the box
and asserts the delta disappears.

0.22.1 adds the two cases that made the delta silently vanish: a working-view
file the content budget left without `after` (251 files; the reviewed one
sorts last) now ships `reviewAfter`, resolved only for stale marked paths;
and a light turn entry carries `contentRev` (two same-count writes → `w:2`
while the per-file read is the SECOND write), the identity the panel's
content cache and section reuse now key on. The e2e's section X asserts every
deferred file carries a `contentRev`.

0.22.2 proves the reactivity the owner asked for: section X writes a NEW
checkpoint inside the open turn's window (an Edit turning THREE into FOUR)
and waits for the panel's payload to move to `contentRev: "w:2"` with NO
refresh call — the app-artifacts watcher is the only event that can have
repainted it.

0.23.0 splits the coloring path in two and tests both. `tests/hl-patch.test.mjs`
proves the pure core: rows group per hunk, each side tokenizes its own lines in
document order, a gap in pierre's unified index starts a new run, and a
tokenizer with no answer paints nothing (no failure memoized). E2e section R2
opens a temp repo with three `.rs` files — one past the server's
`CONTENT_LIMIT` (patch only), one past the UI's whole-file budget with content
present (the `main.js` case), one small — and asserts each paints: the first
two through the ROW path with exact changed/deleted text and the rust grammar
fetched on demand, the small one through the whole-file path.

0.24.0 makes the turn the app's turnId, whole. `tests/server-app-steers.test.mjs`
runs the REAL edge against a fake app store whose rows carry the shapes the app
writes: a soft steer and a cut-and-continue stay ONE record (opener prompt,
both files, the steer's final answer); a queued message does not become the
running turn's prompt; the live row keeps the opener and `latest` keeps every
file; a turn whose last assistant message was cancelled says so (the Stop
question's signal); an agent spawned before the parent's first write belongs to
the turn; a delegation-only turn is listed by its agent's files; the list spans
tasks with their labels; deleting a turn removes the whole unit; and answering
"same" folds the next turn's files, reply and span into the stopped one.
`tests/turn-continuations.test.mjs` pins the pure fold laws K1–K5 (next only,
transitive chains on the root, `new` hides nothing, identity, safe on unknown
turns and cycles) plus the pending answer that links the turn when it lands.
`tests/tools-turns.test.mjs` proves `fleet turns` reports the same whole turn.

0.23.4 covers the two ways the delta used to never appear. In
`tests/server-review.test.mjs`, a 220k-char file (over the old snapshot cap,
under the content limit) keeps a baseline and turns a word-only edit into
`reviewStale`; `tests/server-review-backfill.test.mjs` seeds a legacy mark
with NO snapshot before the server loads the store and proves the next payload
backfills it on both paths — the working view (text from the work tree) and a
light turn (text from the app's checkpoint) — with the edit after the backfill
showing a delta. 0.23.5 pins the raised cap in
`tests/review-store.test.mjs`: the default store keeps a 700k baseline (a
turn's checkpoint text has no reader cap) and refuses one past 1M chars, with
the mark still landing.

0.26.0 pins the delta's READABILITY, not just its existence: e2e section Y
asserts the mini-diff has no "N unmodified lines" banner and no inner file
header (`(reviewed)` gone), its header carries the exact +N −M hunk counts,
and a `.full-diff-head` bar labels the main diff with its own baseline and
the fact that it repeats the Δ above. The same run repairs section X, stale
since 0.25.0: a new prompt now CONTINUES the open turn unless the owner cuts,
so the no-writes turn presses **New turn** first and is stamped after the cut.

0.26.2 pins the composer's visibility in e2e section Q5. The file card clips
its own overflow, so a box hung under the LAST rows of a file used to lose its
textarea at the card's bottom edge. The test selects a line at the bottom of
notes.md with a real click on its gutter, opens the box, and asserts the
textarea's rect is FULLY inside the section, the element under its center IS
the textarea (not the next file), a live write while typing moves neither tick
nor rect, and after blur the re-hung draft is whole again while closing it
releases the reserved room. The same run makes section X's no-writes stamp
deterministic: the synthetic prompt must start AFTER the section's last
checkpoint (`t0x+2500`) — on a fast machine it used to start earlier and that
checkpoint landed INSIDE the empty turn's window, inventing its 1 file.

0.27.1 pins the live view in `tests/server-live-chain.test.mjs`: a new prompt
keeps the open turn's files on screen (the view is the chain the prompt
continues by default, under the turn's own opener), the banner asks about the
running start, answering "new" or pressing the fixed button cuts the prompt
into its own view, "same" keeps the union and silences the question, and a
session's first prompt has no chain to continue.

## Why this shape

- **The pure logic does not know a browser exists.** All the revert algebra
  (offsets, chars surgery, region restoration, space rules) lives in
  `lib.js` without DOM — that is why 80 tests run in 7 seconds and every
  edge case ("double space", "half a word", "a lone letter") is a test with
  an exact-text assert, no timing or layout.
- **The e2e exists because half of this plugin's bugs were real
  integration bugs**: shadow DOM hit-testing, `caretRangeFromPoint`
  retargeting, native selection vs multiple selectionchange, the
  component's layout, the reactive refresh after writing. None of that can
  be simulated honestly — the rig uses the same input pipeline as the
  user's mouse (CDP's `Input.dispatchMouseEvent`).

## The e2e rig inside

```
revert.e2e.mjs
 ├─ apply-fixture-mods.mjs     resets tests/diffs/ from HEAD + 22
 │                             deterministic edits (unique marker words:
 │                             alpha, bravo, charlie, delta, echo, foxtrot)
 ├─ spawn server/server.mjs    the REAL MCP over stdio (ZCODE_WORKSPACE_ROOT=repo)
 ├─ http harness (127.0.0.1)   serves dist/panel.html + injects test mode:
 │     __DA_TEST__  = fixture + workspace
 │     __DA_E2E__   = bridge: fetch /mcp → the server's stdio; SSE /events
 │                    → resources/updated (the REAL reactivity)
 │     __DA_HL_READY = highlighter stub (hlColorize runs its pipeline)
 └─ REAL headless Chrome       --remote-debugging-port via CDP; mouse/keyboard
                                with Input.dispatchMouseEvent/KeyEvent
```

Key rig helpers (injected as `__E2E.*`):
- `locate(rel, needle, type?, noScroll?)` — finds the row, scrolls,
  **waits for the scroll to settle**, measures the needle with real Ranges
  and returns per-char rects. It skips hidden rows (degenerate rect) and
  resolves needles that end at the end of the row.
- `rowAt(rel, x, y)` — which row is REALLY under a point? (aiming
  diagnostics: `shadowRoot.elementFromPoint`).
- `frags(rel)` / `allFrags()` — what is painted, with text and offsets.
- `head(rel)` — the file header: scrolls to the CENTER (with
  `block:"start"` it stays under the sticky modebar and the click is
  lost), waits for settle, aims at the chevron.

The sections (A–O) follow Damian's gestures: double-click word,
triple-click line, drag left→right / right→left / ONE letter, gutter
boxes, Enter, brush mode with general rollback, coexistence, slow 1.7 s
drag, twin word, classic two-row diff + per-word boxes + toolbar order,
EXACT text after colorizing and refresh, and ✏️ editing with a real
keyboard (insertText + Backspace + autosave verified on disk).

**Every revert is verified by reading the file on disk** (and the panel's
state after its reactive refresh) — we never trust the DOM state alone.

### Medley for manual testing

`node tests/e2e/apply-fixture-rich.mjs` — 42 quite diverse edits
(multi-word, mixed, intra-word, twins) to test by hand. The e2e always
starts from the standard fixture (it resets itself on start).

## Flake policy (read it before cursing)

- **Zero `sleep` as synchronization (0.11.1)**: the rig waits by CONDITION
  (a promise in the page that resolves on the frame the state arrives,
  `waitForExpr`), by EVENT (`fs.watch` for disk writes and for Chrome's
  port) or by QUIESCENCE (`quiesce`: two frames without tick/file/scroll
  changes). The only timers are hard deadlines (a dead server or Chrome
  must fail loud, not hang) and `pace(...)` inside the gestures: the
  interval of a double-click or the rhythm of a slow drag IS part of the
  gesture being emulated. Rule: if a test needs "wait for something to
  happen", the condition exists and is waited on; it never sleeps blindly.
- **The e2e is sensitive to system load**: CDP input + reactive refresh.
  Under high load (>3) 2–6 checks in DIFFERENT sections may fail between
  runs — **retry** before investigating. If the SAME thing fails twice in
  a row, then there is a bug (that is how we found them all).
- The watcher test (macOS `fs.watch`) is the only known unit flake — same
  treatment.
- **Never weaken an assertion to make it pass**: text checks use EXACT
  (`textContent ===`), not substrings — a text-duplication bug went
  unnoticed for weeks because the assertions used `includes`. And every
  block that measures gestures cleans the state the previous ones left
  (`fragSel.clear()` + refresh) instead of trusting timing.
- Rig gestures: start drags INSIDE characters, not on borders or in no
  man's land between words (under load they select nothing); a click's
  point must be measured AFTER the scroll settles.

## Pits learned (the index of pain)

1. `caretRangeFromPoint` RETARGETS to the shadow host — useless.
   Geometric hit-testing with `shadowRoot.elementFromPoint` + binary search
   over Range rects.
2. The same gesture fires SEVERAL `selectionchange` events — without a
   per-gesture lock, the second unpainted what the first painted.
3. macOS `fs.watch` swallows events right after a write of our own → the
   panel self-refreshes after writing (do not wait for the watcher).
4. pierre exposes colors in `lab()`; parsing colors by hand fails (regex,
   canvas). Use relative `color-mix`/oklch and let the browser resolve it.
5. pierre's renderer paints tokens in SEVERAL sibling spans — writing the
   line into the first duplicates the text (the rig caught it when it
   learned to assert exact text; the highlighter stub must also actually
   LOAD — a literal `\n` silently broke the injected script).
6. In ✏️ edit mode, no panel layer touches the file: the MutationObserver
   fires per keystroke and the colorizer overwrote live rows with old
   tokens ("what you type turns black"). The e2e watches with
   `entry._hlRuns`.
7. The hidden paired red row lives EARLIER in the DOM and matches needles:
   filter `getComputedStyle(r).display !== "none"` when looking for rows.
8. `installed_plugins.json` is the registry that decides which version is
   served: updating only the cache without the registry (or the other way
   around) = "the old one still runs".

## Installing a new version (the whole chain)

```bash
npm run build                 # 1) new bundle
npm run install:local         # 2-5) marketplace + cache + registry, derived
#   npm run install:local -- --dry-run          # show the plan, write nothing
#   npm run install:local -- --version 0.17.0   # override the release version
# then restart ZCode (the panel + MCP server are spawned from the cache at startup)
```

`scripts/install-local.mjs` derives everything from the repo and the registry —
the version from `diff-ask/.zcode-plugin/plugin.json`, the marketplace id from
the `diff-ask` entry of `installed_plugins.json`, the cache path from both — so
no `dev-zcode-diff-ask-<id>` ever appears in a file. It refuses to install when
`dist/panel.html`'s `__DA_BUILD` stamp differs from the version (the classic
"bumped plugin.json, forgot `npm run build`"), backs the registry up as
`installed_plugins.json.bak-<stamp>`, and only touches the `version`,
`installPath` and `updatedAt` of the diff-ask entry.

What it does, step by step (the manual chain, for reference):

```bash
rsync -a --delete --exclude node_modules diff-ask/ \
  ~/.zcode/cli/plugins/marketplaces/dev-zcode-diff-ask-<id>/diff-ask/
cp marketplace.json ~/.zcode/cli/plugins/marketplaces/dev-zcode-diff-ask-<id>/
mkdir -p ~/.zcode/cli/plugins/cache/dev-zcode-diff-ask-<id>/diff-ask/<version>/
rsync -a --delete --exclude node_modules diff-ask/ …/diff-ask/<version>/
cp ~/.zcode/cli/plugins/installed_plugins.json ~/.zcode/cli/plugins/installed_plugins.json.bak-<stamp>
# …registry: version + installPath + updatedAt of the diff-ask@dev-… entry
```

Alternative via UI: version bump in `plugin.json` + `marketplace.json` →
`npm run build` → ZCode → Personal → dev-… → Update. Restart anyway.
