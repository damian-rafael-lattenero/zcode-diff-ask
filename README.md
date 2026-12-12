# Diff Ask — ZCode's live diff, queryable and revertible

A ZCode plugin (MCP App) with a side panel over the workspace's **live**
diff. Three capabilities over the same lines:

1. **Anchored asking**: hover any line → **＋** → the question reaches
   the conversation citing `file:line` + the exact lines. The agent
   answers about THAT line (and can pin the answer to the file with
   native `# Code comments:` cards).
2. **Surgical revert (the brush)**: you select words with the mouse —
   double-click a word, triple-click the line, drag a range of chars —
   and **paint** them; Enter or the toolbar's ↩↩ runs the revert of
   EXACTLY those characters, verified against git. It works on both
   sides: painting on the green row deletes those chars; painting on the
   red one **restores** that word in place.
3. **Live editing (✏️)**: the panel IS an editor — every keystroke
   re-diffs, autosave with debounce, conflicts resolved as "the agent
   wins".

```
┌──────────────────────────────────────────────┐
│ master @ 761da1d · 9 files           [↩file][＋][✏️][?][↩↩] │
│ ┌──────────────────────────────────────────┐ │
│ │ M  parser.py                   +6 −1     │ │
│ │  2 │ - Marker words: alpha (words), …    │ │ ← red: "words" highlighted
│ │  2 │ + Marker words: alpha (tokens), …   │ │ ← green: "tokens" highlighted
│ │        …                                 │ │
│ └──────────────────────────────────────────┘ │
└──────────────────────────────────────────────┘
```

- **Diff view**: classic line by line, like GitHub — the red row with the
  removed word highlighted, the green one below with the added one. One
  box per word (spaces stay clean between boxes), fill computed
  programmatically from the theme's real diff color.
- **Per-file toolbar** (in order): `↩` whole file · `＋` ask · `✏️` edit ·
  `?` brush mode ask · `↩↩` brush mode multiline revert (two stacked
  arrows).

In-depth docs:

- **[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)** — module-by-module
  architecture, the brush/revert pipeline, patterns and design decisions
  (the why of each one).
- **[docs/TESTING.md](docs/TESTING.md)** — the test pyramid with real
  timings, how the e2e rig with a real mouse works, and the pits we kept
  learning from.

## What's in it (state 0.27.2)

| Feature | Where |
|---|---|
| Reactive live diff (fs.watch → git signature → SSE) | server + panel |
| 2 tabs (0.10.0): **Turns** (default — the last executed turn, grouped by repo AND folder, git vs "Outside git", list of 10 going back) / **Work per repository** (📁 selector only here; default = the repo with the most changes in the last turn via `suggest_workspace`; its **Commits** button opens the chosen repo's history) | server + panel |
| Turns v2: prompt→stop window via hooks (UserPromptSubmit/Stop), FSEvents over $HOME, commits of the window + dirty ones at the end, grouped by repo/worktree | `turns2/` + `turn-tap.nu` |
| **Turns the tap never saw** (0.19.0): background-task notifications, subagent responses and other model-only inputs skip the prompt hook — their turns were invisible (qwen_index report, 04/12). The turn list now also derives turns from the app's own checkpoints (grouped by `turnId`, prompt from the message store), so every turn is listed however it started | `appTurnRecords` (app-store) + `allTurnsAsync` (server) |
| **A turn includes its subagents** (0.21.0): a subagent is an agent the turn spawned — its session is linked by `session.parent_id` and its writes (often in `.worktrees/<repo>-<slug>`) now ride the spawning turn's file list, even when they land after the parent answered. That is how the bot-mirror Kotlin work (phase 6, the test wave) shows up in history | `spawnedSessions` + `appTurnFiles` (app-store) |
| **Lazy render** (0.10.0): each file mounts its diff only when expanded; collapsing destroys it — memory stays bounded to what is expanded and a 600-file turn does not freeze the panel | `hydrateFileDiff`/`dehydrateFileDiff` (panel) |
| **Lazy turn payload** (0.11.0): a turn arrives as headers + counts (`light`), each file's before/after rides its own read on expand/hover — 1.5 MB → ~10 KB per turn switch; per-file contents cached by turn+path+revision | `diff://turn?light=1` + `diff://file` (server), `loadFileContent` (panel) |
| **Loading feedback** (0.11.0): in-flight top bar, skeletons (pending view, lists, file body), spinner on the clicked row/tab, hover prefetch, stale-while-revalidate on switch-back, highlight skipped >200 KB/side | `paintPendingView` + `#loadbar` (panel) |
| **Incremental turn store** (0.11.0): parsed records cached per file (mtime+size) — a new turn re-reads one file, not 8.7k (~2 s → ~50 ms) | `readTurnFiles` (server) |
| **Big-file open fast** (0.11.1): the lib's tokenizer is capped (`tokenizeMaxLength` = 1,200 lines) so a 3.5k-line file renders plain in ~160 ms instead of blocking ~800 ms; colors are our deferred, memoized path (engine booted eagerly, `da-hl-ready` event); the file header shows a spinner while content loads | `hydrateFileDiff` + `hlColorize` + `vendor/shiki-subset` |
| **Zero sleep-based waits** (0.11.1): the panel/server have no blind sleeps; the e2e waits by condition (`waitForExpr` on the page's frame clock), event (`fs.watch`) or quiescence — only gesture cadence and hard deadlines use timers | `tests/e2e` |
| **Language badges + recount** (0.12.1): every file header shows its type next to the A/M/D chip — the **official vendorized icon** (devicon + simple-icons subset, 50 languages incl. Kotlin, Java, Haskell, Nushell, TS/JS, MD, JSON, YAML, SQL) with a `Language (.ext)` tooltip; languages without a mark keep a brand-colored monogram (PB) and unknown extensions keep their own (BF); the view header shows the counts by type with the full breakdown | `lang-icons.js` + `src/icons` + `npm run icons` |
| **Name-first headers + dark contrast** (0.13.0): the file NAME is the primary text and the directory rides to its right (full path in the tooltip); on dark themes glyph-only marks inherit the text color and dark-painted marks get a brightness lift, so no logo disappears | `renderFileInner` + `panel.css` + icon traits |
| Refresh with short-circuit: identical payload → the DOM is not rebuilt | `payloadSig` (panel) |
| ↑ahead/↓behind chips vs upstream in the working header (the "Unpushed" view was removed in 0.10.0; the info stays) | server (payload working) + panel |
| Anchored questions ＋ (line, box range, file) | panel + skill |
| **📋 the full path, one click** (0.18.0): every file header carries a copy button right after the name and directory — the clipboard gets the file's REAL absolute path on this machine (the server ships it per file as `absPath`; `absPathOf` covers old payloads and never guesses `~`), with a ✓ when it landed | `absPathOf` (lib) + `copyText` (panel) + server payload |
| **✔ Reviewed per file** (0.20.0): a checkbox on every file header (Turns, Work per repository, Commits). A mark means "this exact content was reviewed", content-addressed by SHA-1 — the box clears itself the moment the file changes (an agent edit, a revert, a new turn), while a no-op save does not, and a bounded per-path history keeps older turns' marks theirs. Persisted in `~/.zcode/diff-ask/reviewed.json` | `review-store.mjs` + `review_file` (server) + `renderFileInner` (panel) |
| **Δ since you reviewed** (0.22.0): a file that changed after its review shows an amber chip and, ABOVE the main diff, a compact mini-diff of ONLY reviewed→current — its own read-only block, so the main diff keeps one meaning (vs HEAD). Re-checking the box drops the delta. The reviewed text is snapshotted in `~/.zcode/diff-ask/reviewed-snapshots/` (one per file, capped, LRU; the mark never depends on it) | `review-store.mjs` snapshots + `diff://review` (server) + `hydrateSinceReview` (panel) |
| **Δ always renders** (0.22.1): the deferred text carries a content revision (app write count, blob commit, disk stat), so the panel's per-file cache can never serve pre-change text to the delta; and a reviewed file the payload budget left without `after` gets its current text from the server (`reviewAfter`) instead of losing the chip | `contentRev` (turn payload) + `reviewAfter` (annotation) + `deltaCurrentText` (panel) |
| **Δ appears by itself** (0.22.2): the server watches the app's checkpoint artifacts, so a tool write repaints the live turn — chip and mini-diff included — with no ⟳. It also closes the checkpoint-vs-fs-event race (a checkpoint can land after the workspace event) and covers files outside the workspace | `ensureAppWatcher` (server) + the existing turn refresh |
| **Colors past the caps** (0.23.0): two files of the SAME extension could disagree. A file past the server's content caps (300 KB/side, the shared payload budget, the first 250 files) travels as a `-U10` patch and rendered without source text; a file past the UI's whole-file budget (200 KB / 1,200 lines — the 236 KB `main.js`) had content but was skipped. Both now paint from the rows on screen, grouped per hunk and side, so a big file with a small diff costs the diff, not the file | `hl-patch.js` + `hlColorizeRows` (panel) |
| **A trigger during a read gets its own read** (0.23.0): a refresh request that lands while a same-target read is in flight queues ONE trailing read instead of coalescing into a read that started before it — the fork's end-of-turn file click can no longer be swallowed by a read that left before the focus was parked | `refresh` trailing read (panel) |
| **Word boxes ride the scroll** (0.23.1): the green/red word boxes and the amber painted stripes are light-DOM layers anchored to the file body, but the rows scroll horizontally inside Pierre's `[data-code]` — scrolling moved the words and left the boxes behind. The layers now paint in the scroller's content space and are translated by its offset on every scroll, so a box stays on its word at any scroll position | `syncOverlayScroll` + `overlayBaseRect` (panel) |
| **A turn is the turnId, whole** (0.24.0): a mid-turn steer — soft ("⏳") or cut-and-continue ("⚡") — keeps ZCode's turn running and every checkpoint of it carries the opening message's turnId, so it is the SAME turn: prompt = opener, reply = the final answer (the steer's when there was one), files = everything the turn wrote. The span is the turn's own messages (opener → final answer), which is also what makes an agent spawned before the parent's first write belong to the turn; a delegation-only turn is listed by its agents' files. The Turns tab was then the whole app's history (superseded by 0.27.0: every conversation lists only its own). A stopped turn (`turnResult: cancelled`) asks "same turn or new?" in its row; "same" folds the session's next turn into it (pure fold, M1–M5) | `appTurnRecords`/`appTurnRecordsAll` (app-store) + `mergeTurnSources` (server) + `turn-continuations.mjs` (pure) + `merge_turns` (tool) + the row's buttons |
| **A turn ends when you say so** (0.25.0): a Diff Ask turn is a CHAIN of ZCode turns — the next prompt CONTINUES the open turn by default (its files, span and final answer join the row), and every new start asks "same turn or new?" in the row. A fixed **＋ New turn** button cuts at the press instant: everything already started stays in the previous turn (a running turn is atomic and stays whole there), the next prompt opens a new one. The Stop question is now one case of the same boundary; a persisted epoch keeps pre-upgrade history split, and a decision and a cut resolve by "the later one wins" (pure laws K1–K7) | `turn-continuations.mjs` (pure fold) + `turnState`/`pendingBoundary` (server) + `start_new_turn`/`merge_turns` (tools) + the modebar button + the row's buttons |
| **The Δ reads as a Δ, not as a second file** (0.26.0): a file that changed after its review shows ONLY the changed hunks — no inner filename header, no "N unmodified lines" banners — under a header that names the block and its exact size (+N −M). The main diff below is labelled **Full diff · All changes vs HEAD · includes the Δ above**, so "what changed since last time" comes first and the whole picture second | `hydrateSinceReview` + `fullDiffHint` (panel) + `panel.css` |
| **The turn question is visible from every view** (0.26.1): the "same turn or a new one?" question lived only inside the turns LIST, while the Turns tab opens on a turn diff — a new prompt asked in the data and showed nothing on screen. A persistent banner above the panel now renders `turn://status` (the pending question, with Same/New buttons, or a manual cut waiting for its first prompt) in EVERY view; the list's per-row buttons are gone. The fixed New turn button shows "New turn started at HH:MM — the next prompt begins here" until that prompt lands | `turn://status` + `turnStatus` (server) + `#turnbar`/`refreshTurnStatus` (panel) |
| **Each conversation keeps its own turns** (0.27.0): the Turns tab listed every top-level session, so a conversation showed other conversations' rows (the bot mirror's, a background task's). Reads are now scoped to the calling sid: `list_turns` lists only its own conversation's turns, `get_turn_diff`/`delete_turn`/`merge_turns` answer `unknown_turn` for a foreign id, and the global read survives only in the identity-less CLI/tests mode | `sessionTurnsAsync` (server) + the reworked T7 and sticky-sid regressions |
| **The open turn stays on screen** (0.27.1): writing a new prompt blanked the Turns view — `latest` rendered only the newest prompt's window, so every file the turn had written vanished until the prompt landed and folded back. The live view is now the CHAIN the running prompt belongs to: the same pure fold (K1–K7) runs with the live prompt as its newest, zero-width record, so the default "continue" keeps the work on screen and grows it, while answering "new" (or the fixed button) starts the view at the new prompt. The prompt's arrival also notifies the panel, so the "same turn or a new one?" banner appears the instant the question exists, and a prompt that wrote nothing yet is the live row only — never a zero-width chain member | `liveChain` + `isRunningRecord` (server) + the prompt-open notification |
| **The live turn is never missing** (0.27.2): a panel surface can outlive its conversation — the host keeps stamping the surface's old session id — so the Turns tab showed a stopped task's history and the workspace's live turn never appeared. When the host's conversation has NO open turn, the handshake follows the workspace's NEWEST live top-level conversation and claims it for the server life, so every later read and tool answers for what is on screen; a later handshake may move the claim to a prompt that started after the claimed one (the one just typed). A host conversation that IS running is never moved, and a SPECIFIC turn id stays in its own session, so history is never crossed. `whoami` reports `hostSessionId`/`claimedSessionId`/`followedLive`/`liveConversations`, so the substitution is visible, never silent | `servedSid` + `liveTurnsFor` (server) + `tests/server-live-session.test.mjs` |
| **The question box is always whole** (0.26.2): a question about a line near the BOTTOM of a file showed the box's head but not its textarea — the file card clips its own overflow (rounded corners + the frozen head) and `.file-body` is the box's containing block, so the card's bottom edge cut it. The body now reserves the room the open box needs with one in-flow spacer (re-measured when the textarea is resized), releases it on close, and a live change while typing still triggers no render — after blur the draft re-hangs whole | `reserveComposerRoom` + `composerRoomObserver` (panel) |
| **Δ never silently missing** (0.23.4): the baseline cap was 200k chars while a turn's checkpoint text has no reader cap (the working view's reader stops at 300k), so a reviewed big file kept its mark but no baseline — the box cleared on the next change and the delta could never appear. The cap is now 1M chars (0.23.5; the 256 MB store budget is the real bound), a mark found without a baseline (a pre-0.22.0 mark, too) is backfilled from the text it names on the next payload, a kept file section re-runs `hydrateSinceReview` so a delta that could not mount retries, and the delta's diff carries the main diff's tokenizer cap so a big pair never stalls | `MAX_SNAPSHOT_CHARS` (review-store) + backfill in `annotateReviewedFiles`/`annotateReviewedTurnEntries` + `emitFileSection`/`hydrateSinceReview` (panel) |
| **Typing and reading stay put** (0.23.6): a live write could re-hang the composer at the section's end (losing its body coordinates) and shift the line being read. While a composer holds the keyboard the reactive render stands down; on blur the deferred render re-anchors each draft by its row TEXT inside its own `.file-body`; and `renderAll` keeps the first visible row at the same screen offset across insertions/deletions above it | `composerFocused`/`replayComposerRefresh` + `rowForAnchor` + `captureReadAnchor` (panel) |
| Revert per line (right rail), per selection, per file | `revertLines` (lib) |
| **Surgical brush**: paint chars/words, coexistence by chars, Enter, cumulative brush without popups | `revertFrags` + `surgeryLine`/`restoreOldWords` (lib) |
| ✏️ live editing (autosave 900ms, ⌘Z, ↩ discard, agent wins) | pierre's Editor + `write_file` |
| **Syntax highlighting, the whole catalogue** (0.16.0): 12 grammars ride in the panel (first screen paints without a round trip) and any OTHER language of shiki's 242 — plus its aliases (`.tsx`, `.jsx`, `.kts`, `.gradle`, `.yml`, `.cmd`, `.tf`…) — is fetched on demand as a deflated JSON artifact and painted when it lands: Electron/Node files, Haskell and Cabal, shells and dotfiles, config and markup included | `hlColorize` + `vendor/shiki-subset` + `grammar://<id>` (server) + `npm run grammars` |
| **Grammars the engine lacks** (0.17.0): `diff-ask/grammars/*.tm.json` — a TextMate registration merged into the same catalogue. SQLDelight ships: `insertPlayer:` labels and `:arg` parameters get their own colors while `source.sql` colors the SQL, for `.sq` and `.sqm` | `diff-ask/grammars/sqldelight.tm.json` + `npm run grammars` |
| **One language answer for badge and colors** (0.16.0): `lang-map.js` closes what the lib calls `text` (`build.gradle` → Groovy, `build.gradle.kts` → Kotlin, `*.cabal` → Haskell, `.zshrc` → Shell, `Dockerfile.dev` → Docker, `.env.local` → dotenv, `*.svg` → XML…) so a header never says one type while the rows paint as another | `lang-map.js` + `langIdOf` |
| Composer draft survives the reactive refresh (text, focus, caret) | `keptComposers` (panel) |
| ⌘F, ＋/−/≡ filters, sticky toolbar, diff folder | panel |

## Architecture on one page

```
┌────────────────────────────── ZCode (fork, Electron) ──────────────────────────────┐
│  panel host (iframe zcode-sandbox://plugin-*)        ZCode Helper (__zcode-plugin- │
│ ┌───────────────────────────────────────────┐        -host, stdio)                │
│ │  diff-ask/dist/panel.html (inline bundle) │← MCP →┌───────────────────────────┐ │
│ │  · App SDK (ext-apps): sendMessage,       │       │ server/server.mjs        │ │
│ │    callServerTool                         │       │ (Node stdlib, 0 deps)    │ │
│ │  · <diffs-container> (@pierre/diffs,      │  SSE  │  git: diff/status/log/   │ │
│ │    shadow DOM: FileDiff + Editor)         │←──────│  hash-object/apply       │ │
│ │  · lib.js: ALL the pure revert logic      │       │  fs.watch → notifies     │ │
│ └───────────────────────────────────────────┘       │  turn-events.jsonl → 📸  │ │
│         skills/diff-ask/SKILL.md (model routing)    └───────────────────────────┘ │
└────────────────────────────────────────────────────────────────────────────────────┘
```

- **lib.js is pure** (no DOM): tokenizers, LCS word-diff, the chars
  surgery, old-side restoration, message assembly. All unit-tested
  without a browser.
- **main.js is the IO/DOM shell**: it decorates over pierre's shadow DOM
  with absolute layers measured with `Range.getClientRects()` — it almost
  never writes pierre's DOM (the one documented exception:
  `hlColorize`).
- **server.mjs with no dependencies**: it speaks MCP over stdio with pure
  Node; everything it does is `git` + `fs.watch` + JSON.

Key decisions (summary; the detail with the why in
[ARCHITECTURE.md](docs/ARCHITECTURE.md)):

- **Surgical always**: painting deletes/restores only the painted chars.
- **Native gestures define the semantics**: double-click = word,
  triple = line, drag = range. The panel does not invent selection modes.
- **A row's text is its file line**: char offsets live in the on-disk
  file's space; every coordinate conversion goes through single, tested
  utilities.
- **The editor rules alone**: in ✏️, no panel layer touches the file
  (the lesson of a real bug: the colorizer overwrote what was typed).
- **Derived colors, never fixed**: the row's real color is sampled (it
  may come as `lab()`) and the fill is computed with relative oklch /
  color-mix — no hand-parsing colors.
- **Write conflict = the agent wins**: the disk is never overwritten;
  your version goes to a shelve with a `.patch`.

## Testing (summary; details in [TESTING.md](docs/TESTING.md))

| Level | What | Count | Time |
|---|---|---|---|
| Unit | pure lib.js + MCP server (with real git repos in tmp) | 281 | **~18 s** |
| Integration | lib → `write_file` → `git diff` closes the circuit in a real tmp repo | (inside unit) | — |
| E2E | real Chromium + CDP, **real mouse and keyboard**, real dist panel + real server, every revert verified with git | 320+ checks | **~2 min** (the mega-commit section adds the render of 600 sections) |

```bash
npm test          # 281 unit + integration (~18 s)
npm run test:e2e  # full rig with a real mouse (~2 min)
```

The e2e uses a deterministic fixture (`tests/diffs/` committed +
`apply-fixture-mods.mjs` which resets from HEAD and applies 22 edits),
and a 42-edit medley (`apply-fixture-rich.mjs`) for manual testing.

## Installation and development

```bash
npm install && npm run build   # → diff-ask/dist/panel.html (inline, ~3.6 MB)
```

Install via UI: ZCode → Plugin Marketplace → Add → point at this repo →
Personal → dev-zcode-diff-ask-… → Diff Ask → Install. Restart ZCode after
every update (the panel is served from the cache at startup).

Install via script: `npm run install:local` (after `npm run build`) — it
derives the version from `plugin.json`, the marketplace id from the registry
and the cache path from both, refuses a panel whose build stamp is not the
version, and backs `installed_plugins.json` up before patching it. `--dry-run`
shows the plan; `--version X` overrides the release. Restart ZCode after every
update (the panel is served from the cache at startup). The manual chain it
replaces is in
[TESTING.md](docs/TESTING.md#installing-a-new-version-the-whole-chain).

Other commands: `npm run check` (the server's MCP contract over stdio),
`diff-ask/dist/dev.html` (the panel's visual harness without the app).

## Roadmap

- [ ] `tools/patch-zcode.sh` — turn on the "＋" inside the app's NATIVE
  diff (asar patch + ad-hoc codesign; requires freezing auto-update).
