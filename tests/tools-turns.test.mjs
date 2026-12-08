// Laws of `fleet turns` (0.15.4): the tool reads ONLY the app's own truth
// (turn_usage × session_entry × artifacts), so it answers even when every
// other surface is broken. Hermetic: a fake of the app's store, the real
// edge. One law per test.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAppStore, edited, written } from "./lib/app-store-fixture.mjs";

const { turnsSince } = await import("../diff-ask/tools/turns.mjs");

const mkScene = () => {
  const store = createAppStore(fs.mkdtempSync(path.join(os.tmpdir(), "da-turnstool-")));
  Object.assign(process.env, store.env);
  return store;
};

test("a turn's row: window, session title, files with status letters and the aggregate's counts", async () => {
  const store = mkScene();
  const sid = "sess_tt_main";
  store.know(sid);
  const T = Date.now();
  store.checkpoint(sid, T + 1_000, "Write", [written("/repo/src/new.ts", "export const n = 1;\n")]);
  store.checkpoint(sid, T + 2_000, "Edit", [edited("/repo/src/main.ts", "a\nb\nc\n", "a\nB\nc\n")]);
  store.turn(sid, T, T + 60_000, { title: "the 45-minute turn" });

  const turns = await turnsSince({ sinceMs: T - 1_000, untilMs: T + 120_000 });
  const t = turns.find((x) => x.sid === sid);
  assert.ok(t, `the turn window is found (${JSON.stringify(turns.map((x) => x.sid))})`);
  assert.equal(t.title, "the 45-minute turn");
  assert.equal(t.status, "completed");
  assert.equal(t.files.length, 2);
  const created = t.files.find((f) => f.path === "/repo/src/new.ts");
  const changed = t.files.find((f) => f.path === "/repo/src/main.ts");
  assert.deepEqual(
    { s: created.status, a: created.additions, d: created.deletions },
    { s: "A", a: 1, d: 0 },
  );
  assert.deepEqual(
    { s: changed.status, a: changed.additions, d: changed.deletions },
    { s: "M", a: 1, d: 1 },
  );
  assert.ok(created.writes >= 1 && changed.writes >= 1);
});

test("windows outside [since, until] never appear, and the session filter cuts by sid or title", async () => {
  const store = mkScene();
  const sid = "sess_tt_filter";
  const other = "sess_tt_other";
  store.know(sid);
  store.know(other);
  const T = Date.now();
  store.turn(sid, T, T + 30_000, { title: "the filter session" });
  store.turn(sid, T - 600_000, T - 570_000, { title: "the filter session" }); // same session → same title
  store.turn(other, T - 100_000, T - 90_000, { title: "a different session" });

  const inside = await turnsSince({ sinceMs: T - 1_000, untilMs: T + 120_000 });
  assert.equal(inside.filter((t) => t.sid === sid).length, 1, "only the in-window turn");
  assert.equal(inside.find((t) => t.sid === sid)?.title, "the filter session");

  const both = await turnsSince({ sinceMs: T - 700_000, untilMs: T + 120_000 });
  assert.equal(both.filter((t) => t.sid === sid).length, 2, "a wide window holds both");
  assert.ok(both.filter((t) => t.sid === sid).every((t) => t.title === "the filter session"),
    "both windows carry the SESSION's title (the app's shape)");
  const byTitle = await turnsSince({ sinceMs: T - 700_000, untilMs: T + 120_000, sessionFilter: "different session" });
  assert.equal(byTitle.filter((t) => t.sid === other).length, 1, "the filter by title finds only that session");
  const byNone = await turnsSince({ sinceMs: T - 700_000, untilMs: T + 120_000, sessionFilter: "no-such-thing" });
  assert.equal(byNone.filter((t) => t.sid === sid).length, 0, "a foreign filter finds none");
});

test("a window with no checkpoints reports zero files honestly — nothing is invented", async () => {
  const store = mkScene();
  const sid = "sess_tt_empty";
  store.know(sid);
  const T = Date.now();
  store.turn(sid, T, T + 30_000, { title: "a talk-only turn" });

  const turns = await turnsSince({ sinceMs: T - 1_000, untilMs: T + 120_000 });
  const t = turns.find((x) => x.sid === sid);
  assert.ok(t, "the window exists");
  assert.deepEqual(t.files, []);
});

test("a steered turn is reported as its segments, never one lumped row (0.23.2)", async () => {
  const store = mkScene();
  const sid = "sess_tt_steer";
  store.know(sid);
  const T = Date.now() - 300_000;
  const p = store.prompt(sid, T, "first prompt", { turnId: "turn_tt" });
  store.answer(sid, T + 500, p, "first answer");
  store.checkpoint(sid, T + 1_000, "Write", [written("/repo/a.ts", "a\n")], { messageId: p, turnId: "turn_tt" });
  const s = store.steer(sid, T + 30_000, "steer please", { turnId: "turn_tt" });
  store.answer(sid, T + 31_000, s, "second answer");
  store.checkpoint(sid, T + 31_500, "Write", [written("/repo/b.ts", "b\n")], { messageId: p, turnId: "turn_tt" });
  store.turn(sid, T, T + 60_000, { title: "steered", turnId: "turn_tt" });

  const turns = (await turnsSince({ sinceMs: T - 1_000, untilMs: T + 120_000 })).filter((t) => t.sid === sid);
  assert.equal(turns.length, 2, "one turn_usage row, two user messages, two rows");
  assert.deepEqual(turns.map((t) => t.prompt), ["first prompt", "steer please"]);
  assert.deepEqual(turns.map((t) => t.files.map((f) => f.path)), [["/repo/a.ts"], ["/repo/b.ts"]]);
});

test("a session the app does not know contributes no window (turn_usage is the only source)", async () => {
  const store = mkScene();
  const T = Date.now();
  // checkpoints without a turn_usage row: the tool must not invent a window
  store.checkpoint("sess_tt_ghost", T + 1_000, "Write", [written("/repo/ghost.ts", "x\n")]);

  const turns = await turnsSince({ sinceMs: T - 1_000, untilMs: T + 120_000 });
  assert.equal(turns.filter((t) => t.sid === "sess_tt_ghost").length, 0);
  assert.equal(store.artifacts.length > 0, true);
});
