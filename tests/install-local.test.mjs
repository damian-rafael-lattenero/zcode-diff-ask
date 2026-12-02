// The local installer (0.17.1): the chain of docs/TESTING.md as a PLAN plus one
// executor. The plan is pure data — these tests pin it without touching the
// real plugin cache: versions come from plugin.json, the marketplace id from
// the registry, the cache path from both, and a stale panel stamp refuses to
// install.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  VERSION_RE,
  parseArgs,
  panelStamp,
  entryOf,
  patchRegistry,
  planInstall,
  applyAction,
  installLocal,
} from "../scripts/install-local.mjs";

const REGISTRY = {
  version: 1,
  plugins: [
    { id: "diff-ask@dev-x", name: "diff-ask", marketplace: "dev-x", version: "0.16.0", installPath: "/c/0.16.0", scope: "user" },
    { id: "other@official", name: "other", marketplace: "official", version: "1.0.0", installPath: "/o/1.0.0", scope: "user" },
  ],
};

test("parseArgs: defaults, flags, and no silent typos", () => {
  const d = parseArgs([], { version: "0.17.0", pluginsRoot: "/p" });
  assert.deepEqual([d.version, d.pluginsRoot, d.dryRun], ["0.17.0", "/p", false]);
  assert.equal(parseArgs(["--dry-run"], { version: "1.0.0" }).dryRun, true);
  assert.equal(parseArgs(["--version", "2.3.4"], {}).version, "2.3.4");
  assert.equal(parseArgs(["--plugins-root", "/elsewhere"], {}).pluginsRoot, "/elsewhere");
  assert.throws(() => parseArgs(["--nope"], {}), /unknown argument/);
});

test("VERSION_RE: accepts releases, rejects the accidental ones", () => {
  for (const v of ["0.17.0", "1.2.3", "1.2.3-beta.1", "1.2.3+build.5"]) assert.ok(VERSION_RE.test(v), v);
  for (const v of ["", "0.17", "v0.17.0", "latest", "0.17.0 "]) assert.ok(!VERSION_RE.test(v), JSON.stringify(v));
});

test("panelStamp: reads the build stamp the installer verifies", () => {
  assert.equal(panelStamp('<script>window.__DA_BUILD="0.17.0";</script>'), "0.17.0");
  assert.equal(panelStamp("<script>window.__DA_TEST__=1</script>"), null);
});

test("entryOf: the user-scope entry of THIS plugin, never someone else's", () => {
  assert.equal(entryOf(REGISTRY, "diff-ask").marketplace, "dev-x");
  assert.throws(() => entryOf(REGISTRY, "ghost"), /not installed/);
  const twice = { plugins: [...REGISTRY.plugins, { ...REGISTRY.plugins[0], id: "dup" }] };
  assert.throws(() => entryOf(twice, "diff-ask"), /registry entries/);
});

test("patchRegistry: only the target entry moves (version, path, stamp)", () => {
  const next = patchRegistry(REGISTRY, "diff-ask", {
    version: "0.17.0",
    installPath: "/c/0.17.0",
    updatedAt: "2026-12-01T00:00:00.000Z",
  });
  const diffAsk = next.plugins.find((p) => p.name === "diff-ask");
  assert.deepEqual(
    [diffAsk.version, diffAsk.installPath, diffAsk.updatedAt],
    ["0.17.0", "/c/0.17.0", "2026-12-01T00:00:00.000Z"],
  );
  assert.equal(diffAsk.id, "diff-ask@dev-x", "the app's own bookkeeping is untouched");
  assert.deepEqual(next.plugins.find((p) => p.name === "other"), REGISTRY.plugins[1], "other plugins are untouched");
  assert.throws(() => patchRegistry(REGISTRY, "ghost", {}), /not in the registry/);
});

test("planInstall: every path derived from the registry + name + version", () => {
  const entry = entryOf(REGISTRY, "diff-ask");
  const plan = planInstall({ repo: "/repo", pluginsRoot: "/p", entry, name: "diff-ask", version: "0.17.0", now: 0 });
  assert.deepEqual(plan.actions.map((a) => a.id), [
    "marketplace-copy", "marketplace-manifest", "cache-copy", "registry-backup", "registry-patch",
  ]);
  assert.equal(plan.cacheDir, path.join("/p", "cache", "dev-x", "diff-ask", "0.17.0"));
  const copy = plan.actions[0];
  assert.deepEqual([copy.from, copy.to], ["/repo/diff-ask", path.join("/p", "marketplaces", "dev-x", "diff-ask")]);
  assert.equal(plan.actions[2].to, plan.cacheDir);
  assert.equal(plan.actions[3].to, plan.registry + ".bak-1970-01-01T00-00-00");
  assert.equal(plan.actions[4].installPath, plan.cacheDir);
  // no md5-ish marketplace id is written down anywhere
  assert.ok(!JSON.stringify(plan).includes("5098ef5a"));
});

test("applyAction: the executor is the only writer (rsync args pinned)", () => {
  const calls = [];
  const written = new Map();
  const io = {
    execFileSync: (cmd, args) => calls.push([cmd, ...args]),
    fs: {
      mkdirSync: () => {},
      copyFileSync: (from, to) => calls.push(["cp", from, to]),
      readFileSync: () => JSON.stringify(REGISTRY),
      writeFileSync: (file, text) => written.set(file, text),
    },
  };
  applyAction({ kind: "copyTree", from: "/a", to: "/b" }, io);
  assert.deepEqual(calls.at(-1), ["rsync", "-a", "--delete", "--exclude", "node_modules", "/a/", "/b/"]);
  const patched = applyAction(
    { kind: "patchRegistry", file: "/reg.json", entry: "diff-ask", version: "0.17.0", installPath: "/c/0.17.0", updatedAt: "T" },
    io,
  );
  assert.equal(patched, "0.17.0 → /c/0.17.0");
  assert.equal(JSON.parse(written.get("/reg.json")).plugins.find((p) => p.name === "diff-ask").version, "0.17.0");
  assert.throws(() => applyAction({ kind: "explode" }, io), /unknown action/);
});

/** A throwaway repo + plugins root: the installer reads both. */
function fixture({ manifestVersion, stamp }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "da-install-"));
  const repo = path.join(root, "repo");
  fs.mkdirSync(path.join(repo, "diff-ask", ".zcode-plugin"), { recursive: true });
  fs.mkdirSync(path.join(repo, "diff-ask", "dist"), { recursive: true });
  fs.writeFileSync(
    path.join(repo, "diff-ask", ".zcode-plugin", "plugin.json"),
    JSON.stringify({ name: "diff-ask", version: manifestVersion }),
  );
  fs.writeFileSync(path.join(repo, "diff-ask", "dist", "panel.html"), `<script>window.__DA_BUILD="${stamp}";</script>`);
  fs.writeFileSync(path.join(repo, "marketplace.json"), JSON.stringify({ plugins: [{ name: "diff-ask", version: manifestVersion }] }));
  const pluginsRoot = path.join(root, "plugins");
  fs.mkdirSync(pluginsRoot, { recursive: true });
  fs.writeFileSync(path.join(pluginsRoot, "installed_plugins.json"), JSON.stringify(REGISTRY, null, 2));
  return { repo, pluginsRoot };
}

test("installLocal: a stale panel refuses to install (bump without build)", () => {
  const { repo, pluginsRoot } = fixture({ manifestVersion: "0.17.0", stamp: "0.16.0" });
  assert.throws(() => installLocal({ repo, pluginsRoot, dryRun: true }), /npm run build/);
});

test("installLocal: dry-run plans the real version and writes nothing", () => {
  const { repo, pluginsRoot } = fixture({ manifestVersion: "0.17.0", stamp: "0.17.0" });
  const before = fs.readFileSync(path.join(pluginsRoot, "installed_plugins.json"), "utf8");
  const { plan, applied } = installLocal({ repo, pluginsRoot, dryRun: true, now: 0 });
  assert.deepEqual(applied, []);
  assert.equal(plan.cacheDir, path.join(pluginsRoot, "cache", "dev-x", "diff-ask", "0.17.0"));
  assert.equal(fs.readFileSync(path.join(pluginsRoot, "installed_plugins.json"), "utf8"), before, "registry untouched");
  assert.equal(fs.existsSync(plan.cacheDir), false, "no cache dir created");
});

test("installLocal: --version overrides the release, an invalid one is refused", () => {
  const { repo, pluginsRoot } = fixture({ manifestVersion: "0.17.0", stamp: "0.17.0" });
  assert.throws(() => installLocal({ repo, pluginsRoot, version: "latest", dryRun: true }), /not a version/);
  // an override that differs from the panel stamp is a stale build, not a target
  assert.throws(() => installLocal({ repo, pluginsRoot, version: "0.18.0", dryRun: true }), /npm run build/);
});
