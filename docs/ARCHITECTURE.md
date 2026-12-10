# Diff Ask architecture

Depth document: what each piece does, how they connect, and **why** it is
the way it is. For the big picture, see the [README](../README.md). For the
tests, [TESTING.md](TESTING.md).

---

## 1. Component map

```
zcode-diff-ask/
├── diff-ask/                       ← the plugin (everything that installs)
│   ├── .zcode-plugin/plugin.json   manifest: mcpServers (stdio) + ui.surfaces
│   ├── server/server.mjs           MCP server (Node stdlib, ZERO deps)
│   ├── ui/
│   │   ├── src/lib.js              PURE LOGIC: word-diff, chars surgery,
│   │   │                           restoration, messages. No DOM. ~500 lines.
│   │   ├── src/main.js             DOM/IO shell of the panel. ~3,600 lines.
│   │   ├── src/panel.css           styles (light/dark) + overlay layers.
│   │   └── build.mjs               esbuild → dist/panel.html inline (~3.6 MB)
│   ├── skills/diff-ask/SKILL.md    how the MODEL routes anchored questions
│   └── dist/                       panel.html (build) + dev.html (harness)
├── tests/                          pyramid (see TESTING.md)
│   ├── *.test.mjs                  unit + integration (node --test)
│   ├── e2e/revert.e2e.mjs          e2e rig with a real mouse
│   └── diffs/                      fixture playground (committed base)
└── marketplace.json                dev marketplace manifest
```

## 2. Host integration (the ZCode fork)

The plugin does not live alone: it depends on four surfaces of the fork.
Understanding them explains several decisions.

| The fork provides | The plugin does with it |
|---|---|
| **Plugin runtime**: `.zcode-plugin/plugin.json` declares stdio `mcpServers`; the app brings it up via `ZCode Helper __zcode-plugin-host` | `server.mjs` speaks MCP over stdio (initialize/resources/tools/notifications) with pure Node |
| **MCP Apps SDK** (`@modelcontextprotocol/ext-apps`): persistent panel (`ui.surfaces`) with `App.sendMessage` and `app.callServerTool` | The panel sends questions as USER MESSAGES (anchored) and calls `write_file`/`get_diff` as tools |
| **Sandboxed panel host**: the HTML is served from the plugin cache inside a `zcode-sandbox://plugin-<id>` iframe | The bundle is INLINE (a single `panel.html` with no external assets), a host limit: 4 MiB |
| **Skill system** | `SKILL.md` teaches the model to recognize the "Diff Ask" blocks and to answer with `# Code comments:` |

Install chain (why it sometimes "does not update"):

```
repo (build) → ~/.zcode/cli/plugins/marketplaces/dev-…/   (marketplace copy)
            → ~/.zcode/cli/plugins/cache/dev-…/diff-ask/<version>/  (what IS SERVED)
            → ~/.zcode/cli/plugins/installed_plugins.json  (registry: version+installPath)
```

The app installs per version directory and serves from the registry's
`installPath`. Updating = refreshing the THREE things + restarting ZCode (the
panel loads at startup). Updating only one produces the classic "the old
version still runs" or "a mixed dist is served".

The diff is RENDERED with `@pierre/diffs` (the same lib as the app's native
diff): the `<diffs-container>` custom element mounts its **shadow DOM** with
the `[data-line]` rows, its own pierre-dark/light theme and the `Editor` for
editing. That shadow DOM is pierre's territory — see §6.

## 3. The server (`server/server.mjs`)

No dependencies: MCP over stdio by hand (JSON-RPC line by line), and all the
power is `git` + `fs.watch`.

**Resources**
- `diff://workspace` — the complete diff: `working` (HEAD+untracked). Since
  0.10.0 the `unpushed` mode does not exist (the view was removed); what
  survives is the `upstream`/`ahead`/`behind` info travelling in EVERY working
  payload (the panel header's ↑/↓ chips). Per file the payload includes:
  status, COMPLETE before/after (when size allows), unified patch, and the
  parsed `hunks` with their `hunkContent` (the change-by-change structure the
  revert walks).
- `turn://list`, `diff://turn/<id|latest>` — the **turns v2** system: every
  user prompt (via the user-scope hook → `~/.zcode/diff-ask/turn-events.jsonl`)
  opens a prompt→stop window; while it is open an FSEvents watcher over $HOME
  accumulates the touched paths and at Stop the server groups by repo: the
  commits made IN the window + the files dirty at the end + the files touched
  outside any repo. One JSON per turn in `turns2/`, global across sessions;
  `latest` diffs the open turn against the LIVE tree. A mid-turn STEER does
  not open a new ZCode turn (and fires no hook): it stays in the SAME turn —
  see "The turn is the turnId, whole (0.24.0)" below.
  **Recording is a pure per-session fold (0.10.8, `turn-fold.mjs`)**: the
  inbox is an append-only log and the open state is its fold into ONE lane
  per sid — the reader's identity (the sticky request-context sid in the
  app, where ONE server serves every task) scopes READS, never the fold.
  Laws L1-L6 unit-tested (own-supersede, no cross-talk, zombie cap, boot
  heal, window slice, lanes cap). Inbox offsets are BYTE-exact (the old
  utf8-length offset reset to 0 on accented prompts and re-drained the
  whole history on every restart); drains run through a structured
  concurrency lane and clear/delete join it before wiping; boot reopens
  the log's still-open windows (a stop landing on the server's NEXT life
  completes the turn) and arms the watcher at startup. The panel stamps
  its sid (`turn://list?sid=`, `diff://turn/…?sid=`) so its view always
  follows its OWN task.
  **A turn's files are ZCode's own (0.10.10, `app-store.mjs` + `turn-files.mjs`)**:
  when the app knows the session, the turn's file list is the session's
  workspace checkpoints inside the prompt→stop window — the very list the
  app's end-of-turn summary shows (its `aggregateWorkspaceCheckpoints`
  ported, including the jsdiff-9 patch applier an Edit checkpoint needs
  because it stores no after-content), aggregated first-before →
  final-after per file. The edge reads the app's sqlite session store and
  tool-result artifacts read-only; a store it cannot read answers an honest
  null and the capture model below stays in charge (bot lines, the rig).
  The FSEvents tap + git capture therefore still runs ONLY for sessions the
  app does not know: commits and dirty files no longer inflate a turn that
  wrote nothing, and `suggest_workspace` follows the turn's written files.
  **A turn includes its subagents (0.21.0).** A subagent is an AGENT the turn
  spawned, not a turn of its own: the app links its session to the parent
  (`session.parent_id`), so the turn's file list also reads the checkpoints of
  every descendant whose `time_created` falls in the window — recursively, and
  including the writes that land after the parent answered (background agents
  keep working by design; the bot-mirror phase 6 wrote 16 files in
  `.worktrees/zcode-bot-kotlin-p6` that no turn listed, report 06/12). Parent
  and children merge in write order, so first-before → final-after stays true
  even when two sessions touch one path. Spawned outside the window → not the
  turn's; a resumed child keeps its original spawn time (the unit is the
  agent the turn spawned).
  **The turn is the turnId, whole (0.24.0).** ZCode keeps the same turn
  running when the user steers mid-answer — soft ("⏳ Soft steer") or hard
  ("⚡ Cut and continue") — and every message and checkpoint it produces still
  carries the opening message's `turnId`. So a steer is NOT a boundary: the
  record's prompt is the opener, its reply is the last assistant answer (under
  the steer when there was one), and its files are everything the turn wrote.
  0.23.2 had cut the turn per real user message and the pre-steer files
  disappeared from the live view; this reverts it (turn-split.mjs is gone).
  The span is the turn's own MESSAGES — opener time → last message time, with
  the checkpoints as a floor/ceiling — not its first checkpoint. That is what
  attributes a spawned agent correctly: `spawnedSessions` reads the descendants
  of the session whose root spawn time falls inside the span, and an agent
  spawned between the prompt and the parent's first write now belongs to the
  turn instead of falling outside the checkpoint window. The turn's own
  checkpoints inside the span are still the parent's half of the file list
  (`appTurnFiles`), merged in write order with the agents' rows (read whole —
  a background agent keeps writing after the parent answered). A turn with NO
  checkpoint of its own is listed when a checkpointed descendant sits under it
  and its spawn time is inside the span (the delegation-only turn, e.g. a
  background wake-up that only spawned agents).
  **Every conversation lists only its own turns (0.27.0).** The Turns tab is
  the calling session's history: `listTurns` reads it through
  `sessionTurnsAsync(sid)` — the tap's records for that sid plus
  `appTurnRecords({sid})`, merged and folded — so another task's turn is never
  listed, opened, deleted or merged from here (the tool answers `unknown_turn`
  for a foreign id). Each row still carries its session title as the task
  label, which is now the same task by construction. The identity-less global
  read (`appTurnRecordsAll`, every top-level session) remains only for the
  CLI, the tests and the e2e rig, where there is no conversation to scope to.
  The per-session cache is keyed by that session's checkpoint and message
  aggregates, so a running turn re-reads one session instead of 140k messages.
  **The owner owns the boundary (0.25.0).** A Diff Ask turn is a CHAIN of
  atomic app turns, not one turnId. From `joinFromMs` (the first run of this
  version, persisted in `turn-decisions.json`), an unanswered boundary
  CONTINUES: the next prompt's record joins the open turn (span, files, final
  answer) and the turn ends only when the owner says so. The row asks "same
  turn or new?" at every new start: the question targets the newest boundary —
  after the chain's last member while the prompt is live, the last internal
  boundary once the successor landed — and is answered by `merge_turns`, a
  DECISION keyed by the predecessor's app turnId. A fixed **＋ New turn**
  button (`start_new_turn`) records a CUT at the press instant instead: every
  turn that already started stays in the previous chain (a running turn's
  record is atomic and stays whole), the next prompt opens a new one. Decisions
  and cuts are compared by `atMs` — the later action wins the boundary — and
  the pure `turn-continuations.mjs` fold applies both to the MERGED list. The
  epoch is what keeps the upgrade honest: boundaries whose next turn predates
  it stay split, so old history is never rewritten. A running turn of the
  panel's own session is the LIVE row, excluded BEFORE the fold (folding it
  first made the old post-fold filter drop the whole chain). The tap record
  keeps its own id/prompt/reply but adopts the app's `cancelled`, `taskTitle`
  and `appTurnId`; the app turnId is what the fold links, so both
  representations answer identically.
  **The question is contextual, not a list row (0.26.1).** The list view is
  not where the owner watches a turn — the Turns tab opens on a turn diff, so
  a question that lived only under a list row was invisible when the next
  prompt arrived. `turn://status` answers the panel's OWN session from one
  per-session read (tap + `appTurnRecords({sid})`, not the all-sessions
  `appTurnRecordsAll`, ~5–10 ms cached) with `{ask, newTurnAt}`: the pending
  `same or new?` question (the turn id, the new start's time, whether it is
  still running) and a manual cut whose first prompt has not landed. The panel
  reads it on boot, after an answer/cut and on every turn event, and paints a
  persistent banner ABOVE `#root` — outside every render — so the question's
  two buttons and the cut's "New turn started at HH:MM — the next prompt
  begins here" are visible from every view; the turns list's per-row
  question is gone.
  **The live view is the open chain (0.27.1).** `latest` denotes the open
  turn, and the open turn is the running prompt PLUS every ended record the
  boundary laws join it to: `liveChain` folds the session's records with the
  live prompt as its newest, zero-width member — the same pure core, the same
  K1–K7 laws — and the view's window, opener and label come from that chain's
  root. Before this, the live branch used the lane's own window: writing the
  next prompt made every file the turn had written disappear from the screen
  until the prompt landed and folded back (the reported bug). Answering "new"
  or pressing the button cuts the prompt out, and the chain is the prompt
  alone — only an explicit boundary starts the view at the new prompt. The
  inbox also notifies the panel when a prompt OPENS (not only when a window
  finalizes), so the "same or new?" banner appears the instant the question
  exists; and a record that starts with the live prompt is the live row's own
  app row, never a zero-width member of the chain it is still asking about.
- `log://commits`, `diff://commit/<hash>` — commit browser (pages of 10 +
  search by hash/title).
- `diff://turn/<id>?light=1`, `diff://file/<id>?path=<key>` (0.11.0) — the
  panel's turn view is LAZY. The light read carries the file list, statuses
  and counts (KBs, even for a 1.5 MB turn) with `light: true` and a
  `deferred` flag per file; each file's before/after rides its own read when
  the user expands it (or hovers it: prefetch). The server keeps the parsed
  entries of the last few turns (LRU 6, 30 s TTL) so a per-file read is a
  find + ONE file's content, never a turn rebuild. The internal `_src`
  (which carries the app item — the old payload shipped before/after TWICE)
  never rides the wire. Store reads are incremental too: parsed records are
  cached per file by (mtime, size), so a new turn re-reads ONE file instead
  of the whole store (~2 s → ~50 ms on the live 8.7k-record store).

**The turn list is the APP's, not only the tap's (0.19.0).** The hook tap
(UserPromptSubmit/Stop) only records turns that FIRED the prompt hook — the
fork deliberately skips it for background-task notifications, subagent
responses and other model-only inputs (`skipUserPromptSubmitHooks`), so those
turns were invisible: report 04/12, the qwen_index task's last turn missing
while its checkpoints kept landing. `app-turn` derivation reads the app's own
store: the session's workspace checkpoints grouped by `turnId` ARE the turns
(prompt = the text of the message the checkpoint points at, window = first→last
checkpoint), so a turn is listed however it started. Tap turns keep their ids
and prompts; a derived turn is added only when its window overlaps none of
them. Deleting a turn is a WINDOW tombstone scoped to its session
(`deleted-turns.json`), so both representations disappear and neither can
resurrect the other.

**Reactivity**: `resources/subscribe` → `fs.watch` (worktree + `.git`,
600 ms debounce) → it only notifies if the **git signature** changed (status
+ numstat + HEAD + upstream + mtime:size of the changed files). The panel
re-reads the resource when it receives `resources/updated`. The workspace
payload cache VERIFIES the same signature on every read (0.22.1): macOS
fs.watch loses events, and a cache keyed only on the watcher's dirty flag
served the pre-edit payload — checked box, no delta, even a forced ⟳ reading
the lie — until an unrelated event moved. Two spawns per read buy the
guarantee that a cache hit is the tree's current truth.

**The live turn has its own event (0.22.2)**: the app artifacts root
(`~/.zcode/cli/artifacts`, one JSON per workspace checkpoint) is watched
recursively, debounced 250 ms, and every artifact write notifies the
subscribers. The workspace watcher cannot be that event: a checkpoint's
content is the app's, not the tree's, and even for a workspace write the
checkpoint can land AFTER the fs event — the first re-read then saw the old
turn, so the reviewed box stayed checked and the Δ chip never appeared until
a manual ⟳. This is what makes the turn view (and the Δ) reactive by itself,
for files outside the workspace too.

**Tools**: `get_diff` (opens the panel), `list_commits`,
`get_commit_diff`, `list_turns`/`get_turn_diff`, `delete_turn`/`clear_turns`,
`set_workspace` (switch repo: re-validates, re-arms the watchers),
`suggest_workspace` (0.10.0: the repo with the most changes in the last turn
— the default of the "Work per repository" tab), `list_git_projects` (📁
picker) and **`write_file`** — the only write door, with a conflict policy:

```
write_file(path, content, base)
  base = sha1 of the file when you read it
  ├─ matches → writes
  └─ differs (the agent touched the disk meanwhile) → DOES NOT OVERWRITE:
     shelve ~/.zcode/diff-ask/shelved/<ws>/<file>.{mine,patch} → "the agent wins"
```

Every panel write (reverts, ✏️ editing, discards) goes through here. The
policy is deliberate: the agent never loses work to a human edit in the
panel, and the human never loses theirs (it stays in the shelve).

**Reviewed marks (0.20.0)** are server-owned and content-addressed
(`review-store.mjs`). Every payload file carries `reviewed`, computed by
comparing the content THAT view shows with the bounded signature set of the
file's absolute path: `content:<sha1>` for text (a no-op save changes mtime,
not the mark), `stat:<mtime>:<size>` for binary/too-big files, `missing` for
deletions (never equal to the empty file). Stored in
`~/.zcode/diff-ask/reviewed.json`, bounded (5,000 paths × 8 signatures) so
browsing old turns cannot steal the current mark. A light turn resolves
content ONLY for paths that already carry a mark — a fresh checklist costs
zero reads and unreviewed files stay deferred. The panel's click calls
`review_file(path, reviewed, view, turn|commit)`, which re-resolves the SAME
view and stores the same signature — one definition, two callers.

**What changed since you reviewed (0.22.0)** rides the same store. The mark
also keeps the reviewed TEXT — the latest review only, in
`~/.zcode/diff-ask/reviewed-snapshots/` (one snapshot per path, ≤300 KB —
everything the panel can show, 256 MB total, oldest evicted first; the mark
never depends on it). The payload
adds `reviewStale` when a baseline exists and the current content matches none
of the reviewed signatures. The panel then shows an amber header chip and,
above the main diff, a mini-diff of reviewed→current built by
`hydrateSinceReview` from `diff://review?abs=` — in its OWN
`<diffs-container>` outside `.file-body`, because the panel's layers (anchors,
brush, editor) assume one container inside the body. The main diff is vs
HEAD; the delta is a second baseline, so it gets its own block, its own
red/green and no overlay. Re-reviewing moves the baseline to the current text
(the block disappears); unmarking forgets it.

**The delta reads as a delta (0.26.0).** The block answers ONE question, so it
shows the changed hunks only: the inner file header is off (the section's own
header already names the file) and the "N unmodified lines" separators are gone
(`hunkSeparators: "simple"`), while the block's own header names it and carries
the exact `+N −M` hunk counts. A neutral bar then marks where the main diff
starts — **Full diff · All changes vs HEAD**, or "The whole turn"/"The whole
commit" — and says it repeats the Δ above. The reader gets "what changed since
last review" first and "the whole file against its base" second, instead of two
look-alike diffs stacked with no boundary.

**The delta cannot silently disappear (0.22.1).** Two holes closed. (1) The
light turn payload now carries `contentRev` per deferred file — the app's
write count (`w:`), a commit blob's hash (`c:`), or a dirty/outside file's
disk stat (`stat:`) — and the panel keys its per-file
content cache AND its section-reuse decision on it: a same-count rewrite whose
counts and note did not move used to keep serving the pre-change text, so the
delta compared reviewed === current and rendered nothing. (2) A working-view
file the payload budget left without `after` still gets its current text from
the server (`reviewAfter`, resolved only for stale marked paths) — the chip
used to vanish because the panel had nothing to diff. `deltaCurrentText` is
the panel's single answer for the new side (payload text first, `reviewAfter`
second).

**The baseline covers every file the panel can show (0.23.4, 1M in 0.23.5).**
The snapshot cap was 200k chars while a TURN entry's checkpoint text has no
reader cap (the working view's reader stops at `CONTENT_LIMIT`, 300k bytes): a
reviewed big file (the panel's own `main.js`, 238k) stored the mark with NO
baseline, so the checkbox cleared on the next change and the delta could never
appear — the reported "sometimes the change view is missing", deterministic
per file size. The cap is now 1M chars (the 256 MB total budget is the real
bound; a working-view baseline past 300k can never find its current side, so
it only competes for space), and a mark found WITHOUT a baseline is backfilled
on the next payload that sees its content reviewed (the mark names that exact
text, so it IS the reviewed text; one write per path, riding the same read
budget). That also repairs marks made before 0.22.0 existed (54 of the live
store's 131 paths at the time of the fix). The panel's kept-entry path
re-runs `hydrateSinceReview` on every reconcile, so a delta that could not
mount (a failed baseline read, text that landed later) retries instead of
staying absent until the section is rebuilt, and the delta's own `FileDiff`
carries `tokenizeMaxLength` like the main diff — a 1M-char pair renders
plain past the cap instead of entering pierre's whole-delta tokenizer.

## 4. The panel (`ui/src/main.js`) — the layer map

```
<section class="file">                       (panel light DOM)
  <div class="file-head">  [↩][＋][✏️][?][↩↩]  chev · path · counts
  <div class="file-body">
    <diffs-container>  ← pierre's shadow DOM: [data-line] rows, gutter,
    │                    syntax tokens, its own theme
    └── (ours, via shadowRoot): injected styles (.da-extra, ::selection)
    <div class="wc-layer">     ← ABSOLUTE overlay: per-word boxes (red/green)
    <div class="frag-layer">   ← ABSOLUTE overlay: painted stripes
    <div class="anchor-layer"> ← 💬 chips of anchored questions
```

**The decoration model**: pierre owns the diff DOM. The panel decorates ON TOP
with absolute layers positioned by measuring `Range.getClientRects()` of the
shadow's rows. It almost never writes pierre's DOM — the only exception is
`hlColorize` (§7) which replaces a row's content with colored tokens.
Everything else (boxes, stripes, space dots) lives in overlays.

**Overlays and the code scroll (0.23.1)**: Pierre's rows scroll horizontally
inside the shadow-DOM `[data-code]` (`overflow: scroll`; the panel sets no
overflow option), while `wc-layer` / `frag-layer` are light-DOM boxes anchored
to `.file-body`. The layers therefore paint in the scroller's CONTENT space
(`overlayBaseRect`: the body rect shifted by `scrollLeft`/`scrollTop`) and
`syncOverlayScroll` translates each layer by the same offset on every `scroll`
event — a word box and its word share one trajectory at any scroll position.

**Loading (0.11.0)**: navigation paints a skeleton shell within a frame
(`paintPendingView`: modebar + shimmer file sections) and the clicked
row/tab spins; the top `#loadbar` runs while ANY bridge read/tool call is in
flight. Turn views render headers from the light payload; a file body shows
shimmer rows until its content lands, and a failed fetch leaves an honest
note + Retry. Caches: view payloads per URI (switch-back renders the
cached headers first — stale-while-revalidate, then the signature
short-circuit skips the rebuild when nothing changed) and file contents per
turn+path+`contentRev` (0.22.1: the payload's content identity — write count,
blob commit or disk stat — so a live turn that gets another write, or a dirty
file edited with the same line counts, fetches fresh content instead of a
stale diff).
Hover prefetches (one turn read, at most two file reads). Whole-FILE
highlighting is skipped above 200 KB per side or 1,200 lines: content and diff
stay complete, and since 0.23.0 the entry paints from its visible ROWS instead
(§7).

**Big files & highlighting (0.11.1)**: expanding a 3.5k-line file used to
block the main thread ~800 ms INSIDE `FileDiff.render` — pierre's own
tokenizer ran on the whole diff (profile: `findNextMatchSync` + the TS
grammar's regexes). Fixes: (1) the FileDiff is constructed with
`tokenizeMaxLength = HL_MAX_LINES` — the lib's `isDiffMassive` threshold
makes it render plain and never start the tokenizer; (2) the highlight
engine is booted EAGERLY by the panel (vendor import) and announces itself
with a `da-hl-ready` event; (3) `hlColorize` is OUR single coloring path —
deferred to idle, memoized per content+theme, with a fast path that skips
tokenization when no row still needs the theme, and no caching of a failed
(token-less) pass. Expanding a big file is now ~160 ms wall-clock end to
end (measured), the diff itself ~10 ms. While a file's content is being
fetched, its header shows a spinner (`setEntryBusy`) and the body shows
skeleton rows.

**Language badges (0.12.x, `lang-icons.js` + `src/icons`)**: a file header
carries TWO chips — the status chip (green/yellow/red: what changed) and the
language badge (what kind of file). The language id comes from the lib's own
extension catalogue (`getFiletypeFromFileName`, hundreds of extensions) with a
few name overrides (`.env`, `package.json`, `.gitignore`). `styleForLang` is
pure and answers the VENDORED official mark (a 50-icon subset of devicon +
simple-icons, `src/icons/`, generated into `lang-svgs.generated.js` by
`npm run icons`); languages without a mark keep their brand-colored monogram
(PB), unknown ids keep their own extension (`.bf` → `BF`), no extension gets
`FILE` — no header is ever anonymous. Generated ids inside each SVG are
prefixed per icon (`da-kotlin-…`): inline SVGs share one document, so
duplicated gradient ids would leak between icons. The view header adds a
recount (`langCounts`) using the same marks with file counts, full breakdown
in the title. Sources and licenses: `src/icons/NOTICE.md`.

**Name-first headers + contrast (0.13.0)**: the header reads
`[chevron][status chip][language mark] NAME  directory…  📋  +N −M` — the file
name is bold and primary, the directory is muted at its right (both truncate
independently; the tooltip keeps the full path, and a rename shows
`old → new` as the name). On dark themes the generator's traits keep every
mark visible: a mark that paints NOTHING (`mono`, e.g. devicon markdown) gets
`fill="currentColor"` injected so it inherits the text color, and a mark whose
BRIGHTEST paint is still dark (`dark`, e.g. YAML's dark red, Gradle's #02303a)
gets `filter: brightness(1.6) saturate(1.05)`. The traits are computed once by
`npm run icons` (paint colors only — never metadata like `color="#000"`),
not at runtime.

**📋 copy the full path (0.18.0)**: the button sits inside the path group, right
after the directory, so the header reads name · path · copy. It copies the
file's REAL absolute path, which is the SERVER's answer (`absPathOf` in
server.mjs: `_src.abs` when the entry knows it — turns, outside-git, app
checkpoints — else workspace + the relative path) shipped per file as
`absPath`; the panel's own `absPathOf` (lib.js) covers older payloads and
refuses to invent anything for a `~/` path, because a wrong path on the
clipboard is worse than no button. Copying tries
`navigator.clipboard.writeText` first and falls back to the textarea +
`execCommand` path a sandboxed iframe still honours; the ✓ appears only when
the write resolved, and a click never collapses the file (the header's own
handler ignores buttons).

Every decoration pass (`markChangedWords`) is:
1. **Pre-gate** (ALWAYS runs): pair the same change's dels↔adds, reset the
   state of old builds.
2. Sampling of real colors (§8) → CSS custom properties.
3. **Signature gate** (`_wcSig`): if nothing changed (same rows/height/
   lengths), do not recompute rects — the layout did not change.
4. Recompute the boxes: `changedWordRanges` per pair → `wordRanges` splits
   each range into WORDS → one box per word, clean spaces between them.

## 5. The surgical brush — complete pipeline (the heart)

### 5.1 Gestures → selection

Native gestures define the semantics (decision: do not invent modes):

| Gesture | Selects | How it is detected |
|---|---|---|
| double-click | one word | `click.detail === 2` + a walk of Unicode word boundaries |
| triple-click | the whole line | `detail >= 3` (the native click knows the real count) |
| drag | exact char range | geometric path (below) |
| vertical drag | whole lines | Δy ≥ 14px and Δx < 8px |

**Geometric hit-testing**: `caretRangeFromPoint` RETARGETS to the shadow host
(useless), and `String(selection)` lies with Chromium's newlines. Instead:
`shadowRoot.elementFromPoint` does pierce the shadow, and the character offset
is resolved by **binary search over internal Range rects** (`offsetAtX`) — the
shadow's rects are real geometry even though the Selection does not expose
them. A gesture is represented as `dragPath`
`{x0,y0,x1,y1,at,live,detail}`: `at` = the gesture id (dedupe), `live` = the
last activity (human multi-line drags take >1.2 s; the geometric path must not
die mid-gesture). Repeated words in the row: the occurrence is chosen by
GEOMETRY (the rect closest to the release point), never by `indexOf`.

### 5.2 Selection → frags

A frag is **always character offsets against the FILE's line**:

```js
{ side: "new"|"old", line: <file line>, offA, offB }   // [a,b)
```

- Painting on the **green** row → `new` frag (offsets over the disk line).
- Painting on the **red** row → `old` frag (offsets over the OLD line).
- **Coexistence by chars**: painting a word does NOT unpaint neighboring
  painted ones unless they overlap characters with the new one (two words of
  the same row coexist; repainting exactly the same = unpainting on purpose).
- **One gesture = one paint**: the same gesture fires several
  `selectionchange` events (release → settle) and the first paint after
  release wins (lock by `dragPath.at`).

### 5.3 Frags → new file (`revertFrags` in lib.js)

It walks the hunks through their `hunkContent` (change/context blocks) keeping
the old↔new alignment. Per line:

- **New line with paintings (green side)** → `surgeryLine(after, before,
  sels)`: deletes exactly the painted chars that fall on ADDED tokens (LCS
  word-diff), with space rules so no double spaces or glued words are left.
  If the painting covers **the whole change** of the line
  (`coversFullChange`: the whole line or all the added ranges) → the line goes
  back to the ORIGINAL directly (the "I want this line as it was" shortcut).
- **Painted old line (red side, pair)** → `restoreOldWords(after, before,
  sels)`: it walks the pair by change REGIONS at the token level:
  - the whole containing old word painted → **swap**: the region goes back to
    the old text (painting the whole red = the original line);
  - some words painted → they come back and the replacement STAYS
    ("the quick brown fox"→"the slow fox" with "quick" → "the quick slow fox");
  - half a word → not restored (double-click paints whole words).
- **Old line WITHOUT a pair** (deleted whole) → comes back as is (there is no
  place to splice a lone word into).
- Red and green of the same pair both painted → red wins.

The result is the file's new lines → `write_file` with `base` → a conflict
impossible to override (§3) → the panel self-refreshes (do not wait for the
watcher: macOS fs.watch swallows events — a hard lesson).

**A conflict is retried once, from the fresh file (0.18.0).** The disk can move
between the panel's read and the write (a late refresh after the previous
revert, the agent writing): the server answers `conflict` and, before 0.18.0,
the user's ↩ ended in a shelve with the disk unchanged (the e2e caught it twice
on the surgical path). A revert is now a RECIPE (entry → content): on conflict
the panel forces a refresh, re-runs the recipe on the refreshed entry and writes
once more. For painted fragments the recipe also re-verifies its anchors
(`fragsAnchored`: the painted text must still sit at the same offsets) —
refreshed lines that moved are refused with a chip instead of splicing the
wrong characters. A second conflict still shelves: the agent wins.

### 5.4 Execution

- No mode: floating ＋/↩ popup next to the selection (single paint).
- **Brush mode** `?`/`↩↩`: accumulates N paints WITHOUT popups, and the
  toolbar button (second click) or **Enter** runs EVERYTHING in one write.

## 6. Live editing (✏️)

pierre's `Editor` hooked to the `FileDiff`: every keystroke re-diffs (the
editor keeps its own SPAN mirrors in the shadow, apart from the diff rows).
Autosave with a 900 ms debounce via `write_file`; native ⌘Z/⌘⇧Z; ↩ Discard
restores the content from before the ✏️. The reactive refresh stays paused
while you edit (an honest chip) and is applied on exit.

**The golden rule (0.9.9 lesson)**: in edit mode, NO panel layer touches the
file. The shadow's MutationObserver fires on every keystroke, and the
colorizer overwrote WHOLE rows with tokens from the OLD content
(`fileData.after` does not live-update) on top of the editor's live rows —
what you typed turned black/overwritten. Today `hlColorize` and the rAF loop
skip `entry.edit`, and the e2e watches it with `entry._hlRuns` (a run
counter).

## 7. Syntax highlighting

**A core of 12 grammars + the whole catalogue on demand (0.16.0).** The panel
ships 12 grammars in its HTML (json, yaml, python, ts, js, markdown, html,
css, bash, kotlin, haskell, nushell) — enough to paint the first screen without
a round trip and still fit the host's 4 MiB per-resource ceiling. Every OTHER
language of shiki's catalogue (242 ids, plus its aliases: `kts`, `yml`, `cmd`,
`tf`…) travels as DATA: `scripts/gen-grammars.mjs` writes one deflated JSON
artifact per language into `dist/grammars/` (+ `index.json` with the alias
table), and the server answers `grammar://<lang>` from it (`readGrammar`, LRU
of 24 decompressed artifacts). The panel asks when a file of that type appears
(`__DA_GRAMMAR_READER__` → `readServerResource`), the engine loads the
registrations and announces `da-hl-ready` — the SAME event the engine boot
uses, so a row paints exactly once more, never on a timer. An id the catalogue
does not have is memoized as unpaintable and the file stays plain.

Each artifact carries the language's own registration plus the helpers that are
not servable on their own (`html-derivative`, `vue-directives`…). Embedded
languages (`embeddedLangs`) the artifact does not ship are fetched depth-first
before the parent loads — the engine refuses a parent whose embedded language
is missing — except a grammar that embeds the world (`typst` declares 100+
fence grammars): it drops the tail and colors its own shell (DEP_MAX = 16).

WHICH grammar a file asks for is one pure answer (`lang-map.js`,
`langIdOf`): the table first (the build/config files the lib calls `text`:
`build.gradle` is Groovy, `build.gradle.kts` is Kotlin, `*.cabal` is Haskell,
`.zshrc`/`.profile` are shell, `Dockerfile.dev` is Docker, `.env.local` is
dotenv, `*.sq`/`*.sqm` are SQLDelight, `*.svg` is XML…), then the lib's own
catalogue (357 extensions). The badge and the colors read the SAME function, so
a header never says one type and paints as another.

Grammars the ENGINE lacks are written here: `diff-ask/grammars/*.tm.json` is a
TextMate registration (name + scopeName required, `aliases` become catalogue
aliases, `embeddedLangs` are fetched first) and the generator merges it into
the catalogue as one more artifact — SQLDelight (`.sq`/`.sqm`) is the first:
a thin layer that claims the `label:` statement name and `:arg` parameters and
embeds `source.sql` for everything else, so the whole SQL surface colors with
no second SQL grammar.

pierre's embedded renderer does not wire tokens in our context, so the PANEL
paints: `hlColorize` replaces the content of the WHOLE row (`r.innerHTML`) with
colored spans — a full replacement, not the first span: pierre's tokens live in
SEVERAL sibling spans and writing only the first left the rest = **duplicated
text** (a real 0.9.7 bug, invisible to the rig until the rig learned to assert
EXACT text). Idempotent per theme (`dataset.hl`), re-painted on hunk expansion;
in edit mode it does not run (§6).

**Past the caps, the rows are the source (0.23.0).** Two kinds of entry used to
stay plain while siblings of the SAME extension colored. (1) PATCH-ONLY: the
server caps whole-file content (`CONTENT_LIMIT` 300 KB per side, the shared
1.5 MB payload budget, `MAX_CONTENT_FILES` 250), so a big commit carries a
`-U10` patch and the entry renders with no `before`/`after` at all. (2) OVER THE
UI BUDGET: content is present but past `HL_MAX_CHARS`/`HL_MAX_LINES` — the
`main.js` case (236 KB, 5.4k lines). For both, `hlColorizeRows` tokenizes the
rows pierre drew: `hl-patch.js` groups them per hunk (a gap in pierre's unified
line index) and per SIDE (context belongs to both), so a multi-line
comment/string inside a hunk keeps its state; collapsed lines between hunks are
unknown, so each hunk is its own run. The work is bounded by what is on screen
(the same 1,200-row / 200 KB budget), not by the file — a 5k-line file with a
20-line diff tokenizes 20 lines. Files inside every budget keep the exact
whole-file path (`mode: "file"`; the row path remembers `mode: "rows"`).

## 8. Box colors — derived, never fixed

The word boxes' fill is computed PROGRAMMATICALLY from the diff row's REAL
color (sampled with `getComputedStyle`; pierre exposes colors in modern syntax
— `lab(...)` — so they are not parsed: they are left as custom properties and
the browser resolves them):

```css
/* panel.css — the live formula */
background: oklch(from var(--wc-green) min(l + 0.22, 0.75)
                               min(max(c * 1.25, 0.13), 0.24) h / 0.42);
```

Why like this: over a **black** background, an `opacity` only MIXES TOWARD
BLACK — it can never glow. And a fixed color washed the text out in some
theme. The formula keeps the real theme's hue (`h`), lifts lightness/chroma
with ceilings and floors (without a chroma floor, the sampled faint colors
come out almost gray), and the alpha lets 58 % of the text through. One box
**per word** (clean spaces between boxes) so a line with many changes stays
readable.

## 9. Anchored questions

Line hover → the gutter's ＋ (or the gutter's boxes for ranges, or the head's
＋ for the file) → composer → `app.sendMessage` as a USER message with
`- \`path:line\` (Diff Ask · diff, lines a-b · side):` + the lines quoted
verbatim. The header names the scope (mode/turn/commit). The skill
(`SKILL.md`) teaches the model to answer ABOUT those lines and to pin answers
with `# Code comments:` (the app's native cards). The panel's 💬 are the
anchored questions, collapsed over their line.

**A draft is frozen while it holds the keyboard.** The reactive refresh stands
down while a composer has focus (the same deferral the ✏️ editor uses): a live
write can neither rebuild the rows under the box nor move it. When the box
blurs or closes, one trailing render applies and each open draft is re-hung
against the SAME row text it was anchored to (line numbers shift when lines
above are inserted or deleted); an anchored draft returns to its `.file-body`,
never to the section's end. `refresh()` also drops an in-flight payload if a
composer takes focus while it is being read. `.file-body` is always
`position: relative` — the coordinate space of the composer and of every
overlay layer.

**The box is always whole.** The file card clips its own overflow (rounded
corners and the frozen head), and `.file-body` is the composer's containing
block, so a draft hung under the LAST rows of a file used to be cut by the
card's bottom edge: the head showed, the textarea did not. `reserveComposerRoom`
adds ONE in-flow spacer to the body, sized so the card's bottom plus its gap
falls inside the section; `composerRoomObserver` re-measures when the card grows
(the textarea's resize handle), and closing the draft releases the room. A live
refresh re-hangs the draft and reserves again against the fresh rows.

**The reader's line is a scroll anchor.** `renderAll()` captures the first row
visible at the top of `#root` (path + row text + screen offset) before the
rebuild, and after it scrolls by exactly the height the content above gained
or lost: an agent insertion/deletion above the viewport never moves the line
being read. The text match survives renumbering; the line number is the
fallback when the line itself changed.

---

## 10. Design decisions (the why, with the history)

1. **Surgical ALWAYS.** Painting deletes/restores exactly the painted chars.
   (0.9.1 tried "pure addition → delete the whole line": it reverted Damian's
   3 lines when he painted 3 words — immediate regression.)
2. **Classic two-row diff, GitHub style** (0.9.11, final spec). The path
   tried: one row per line with the red hidden (0.9.4) → the removals struck
   through INSIDE the green row (0.9.8) → both discarded: "the red line with
   the word in red, below the green one with the green one". The lesson:
   single-row models optimize pixels and lose readability.
3. **Native gestures rule** (double/triple/drag): the selection behaves like
   in an editor, which is where the user's hand lives.
4. **Offsets against the file, always** — and when we had to coexist with
   mixed DOM (the strike-through era), the space conversions live in single,
   tested utilities (`mergedOffToNew`, `newRangeToMergedSegs`). Today they
   remain as defense: with no strike-throughs, merged == new.
5. **Surgical red/green pairs on both sides** (0.9.14): painting a word of the
   red one restores it IN PLACE. Before: atomic pair (the painted red = the
   whole line back to the original). The atomic one survives as an edge case
   (painting everything = full swap) and for reds without a pair.
6. **Coexistence by chars, not by rows**: "painting the new unpainted the
   painted" was fixed by measuring CHARACTER overlap.
7. **The ✏️ editor is pierre's territory** (0.9.9): our own layers = render
   bugs over live rows. Total isolation.
8. **Sampled + derived colors** (0.9.10–0.9.15): parsing colors by hand failed
   twice (the `rgba?(` regex does not match `lab()`, and the canvas does not
   normalize them either). The relative oklch formula is short, correct in any
   future syntax, and adapts to the theme by itself.
9. **One box per word**: the word-diff returns merged ranges; with many
   changed words the continuous block was unreadable. The clean spaces
   between boxes restore legibility.
10. **The agent wins on write conflicts** + shelve: the least surprising
    policy for a human editing on top of an agent that is working.
11. **Reactive refresh + auto-refresh after writing**: macOS fs.watch loses
    events right after a write of our own (seen with 12 consecutive shelves);
    `writeReverted` refreshes itself.
12. **Pure lib.js, overlays, idempotence with a signature**: everything
    testable without a browser lives in lib; every decoration is an
    idempotent pass with a signature gate and its invariants BEFORE the gate
    (the invariants that ended up inside the gate were skipped on an identical
    content refresh — the paired red "duplicated itself").

## 11. Known limits

- The e2e can flake under system load (CDP timing) → retry.
- macOS `fs.watch`: the server's watcher may lose an event (mitigated:
  signature + post-write auto-refresh; the watcher test is the only known
  unit flaky one).
- Highlighting needs a grammar: a file whose language the catalogue lacks
  (Cabal, `.gitignore`, generic lock files, ProGuard's `.pro`) renders plain —
  its badge still names the type.
- A language embedded in another one but outside the panel's core set is
  fetched on demand (one round trip per type per session); a grammar that
  embeds more than 16 others drops that tail (typst) instead of pulling
  megabytes for one file.
- Reverting a red WITHOUT a pair is atomic by design (there is no place to
  splice a lone word into a line that does not exist).
- `apply-fixture-mods.mjs` resets `tests/diffs/` from HEAD: any manual changes
  you have there are lost when the e2e runs.
