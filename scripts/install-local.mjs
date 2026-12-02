// Install the built plugin into the local ZCode plugin cache — the whole
// chain of docs/TESTING.md, deriving everything instead of hardcoding it.
//
// Denotation: installLocal({repo, pluginsRoot, version?}) is a PLAN — a list of
// named file actions — plus an executor that applies it. The plan is pure data
// (tested without touching the disk); the executor is the only edge.
//
// What it derives, never assumes:
//   · the VERSION from diff-ask/.zcode-plugin/plugin.json (the release bump is
//     the source of truth; --version overrides it for a one-off),
//   · the MARKETPLACE id from the registry entry that carries this plugin's
//     name (so `dev-zcode-diff-ask-5098ef5a`-style hashes never appear here),
//   · the CACHE path from that marketplace + plugin name + version.
// It refuses to install a bundle whose panel.html stamp is not the version it
// is about to publish (the classic "bumped plugin.json, forgot npm run build").
//
// Run: npm run install:local            (version from plugin.json)
//      npm run install:local -- --dry-run
//      npm run install:local -- --version 0.17.0
// Then restart ZCode: the panel and the MCP server are spawned from the cache
// at startup, so nothing short of a restart serves the new bundle.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..");

/** "1.2.3" / "1.2.3-beta.1" — the version shape plugin.json must carry. */
export const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/** Options from argv, defaults from the environment. Pure. */
export function parseArgs(argv, defaults = {}) {
  const opts = {
    version: defaults.version ?? "",
    pluginsRoot: defaults.pluginsRoot ?? path.join(os.homedir(), ".zcode", "cli", "plugins"),
    dryRun: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run") opts.dryRun = true;
    else if (a === "--version") opts.version = String(argv[++i] ?? "");
    else if (a === "--plugins-root") opts.pluginsRoot = String(argv[++i] ?? "");
    else throw new Error(`unknown argument: ${a}`);
  }
  return opts;
}

/** The version the repo is releasing (plugin.json), and the panel stamp. */
export function readRelease(repo) {
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, "diff-ask", ".zcode-plugin", "plugin.json"), "utf8"));
  const stamp = panelStamp(fs.readFileSync(path.join(repo, "diff-ask", "dist", "panel.html"), "utf8"));
  return { name: manifest.name, version: manifest.version, stamp };
}

/** `window.__DA_BUILD="0.17.0"` inside the built panel, or null. */
export function panelStamp(html) {
  return html.match(/__DA_BUILD="([^"]+)"/)?.[1] ?? null;
}

/**
 * The registry entry for one plugin, from the installed registry. Prefers the
 * `user` scope; throws when the plugin is not installed at all (nothing to
 * update) or when two entries compete (ambiguous is worse than absent).
 */
export function entryOf(registry, name) {
  const matches = (registry.plugins ?? []).filter((p) => p.name === name);
  if (matches.length === 0) throw new Error(`plugin "${name}" is not installed — add it once from the marketplace UI`);
  const user = matches.filter((p) => p.scope === "user");
  const pool = user.length ? user : matches;
  if (pool.length > 1) throw new Error(`plugin "${name}" has ${pool.length} registry entries — resolve them by hand`);
  return pool[0];
}

/** The registry object with ONE entry pointed at the new version. Pure. */
export function patchRegistry(registry, entryName, { version, installPath, updatedAt }) {
  const entry = (registry.plugins ?? []).find((p) => p.name === entryName);
  if (!entry) throw new Error(`plugin "${entryName}" is not in the registry`);
  return {
    ...registry,
    plugins: registry.plugins.map((p) =>
      p === entry ? { ...p, version, installPath, updatedAt } : p,
    ),
  };
}

/**
 * The install as data: ordered actions, each {id, kind, ...}. Nothing here
 * touches the disk — the executor does, and the test asserts the plan.
 */
export function planInstall({ repo, pluginsRoot, entry, name, version, now }) {
  const marketplaceDir = path.join(pluginsRoot, "marketplaces", entry.marketplace);
  const cacheDir = path.join(pluginsRoot, "cache", entry.marketplace, name, version);
  const registry = path.join(pluginsRoot, "installed_plugins.json");
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return {
    marketplaceDir,
    cacheDir,
    registry,
    actions: [
      // 1) the marketplace copy the app installs from
      { id: "marketplace-copy", kind: "copyTree", from: path.join(repo, name), to: path.join(marketplaceDir, name) },
      { id: "marketplace-manifest", kind: "copyFile", from: path.join(repo, "marketplace.json"), to: path.join(marketplaceDir, "marketplace.json") },
      // 2) the per-version cache that IS served
      { id: "cache-copy", kind: "copyTree", from: path.join(repo, name), to: cacheDir },
      // 3) the registry, always with a fresh backup
      { id: "registry-backup", kind: "copyFile", from: registry, to: `${registry}.bak-${stamp}` },
      { id: "registry-patch", kind: "patchRegistry", file: registry, entry: name, version, installPath: cacheDir, updatedAt: new Date(now).toISOString() },
    ],
  };
}

/** Apply one action. The only place that writes. */
export function applyAction(action, io = { fs, execFileSync }) {
  switch (action.kind) {
    case "copyTree":
      io.fs.mkdirSync(action.to, { recursive: true });
      io.execFileSync("rsync", ["-a", "--delete", "--exclude", "node_modules", `${action.from}/`, `${action.to}/`], { stdio: "pipe" });
      return action.to;
    case "copyFile":
      io.fs.copyFileSync(action.from, action.to);
      return action.to;
    case "patchRegistry": {
      const registry = JSON.parse(io.fs.readFileSync(action.file, "utf8"));
      const next = patchRegistry(registry, action.entry, action);
      io.fs.writeFileSync(action.file, `${JSON.stringify(next, null, 2)}\n`);
      return `${action.version} → ${action.installPath}`;
    }
    default:
      throw new Error(`unknown action: ${action.kind}`);
  }
}

/** Plan + verify + apply. Returns the applied action ids (or the plan, dry). */
export function installLocal({ repo = REPO, pluginsRoot, version, dryRun = false, now = Date.now(), io } = {}) {
  const release = readRelease(repo);
  const wanted = version || release.version;
  if (!VERSION_RE.test(wanted)) throw new Error(`not a version: "${wanted}"`);
  if (release.stamp !== wanted) {
    throw new Error(
      `diff-ask/dist/panel.html is stamped "${release.stamp}", plugin.json says "${wanted}" — run \`npm run build\` first`,
    );
  }
  const registryPath = path.join(pluginsRoot, "installed_plugins.json");
  const registry = JSON.parse(fs.readFileSync(registryPath, "utf8"));
  const entry = entryOf(registry, release.name);
  const plan = planInstall({ repo, pluginsRoot, entry, name: release.name, version: wanted, now });
  if (dryRun) return { plan, applied: [] };
  const applied = plan.actions.map((a) => ({ id: a.id, result: applyAction(a, io) }));
  return { plan, applied };
}

function main(argv) {
  const release = readRelease(REPO);
  const opts = parseArgs(argv, { version: release.version });
  try {
    const { plan, applied } = installLocal({ repo: REPO, pluginsRoot: opts.pluginsRoot, version: opts.version, dryRun: opts.dryRun });
    if (opts.dryRun) {
      console.log(`dry run — ${plan.actions.length} action(s), nothing written:`);
      for (const a of plan.actions) console.log(`  · ${a.id}${a.to ? ` → ${a.to}` : ""}`);
      return 0;
    }
    for (const step of applied) console.log(`ok  ${step.id}${typeof step.result === "string" ? `: ${step.result}` : ""}`);
    console.log(`\ninstalled ${opts.version} — restart ZCode to serve it (panel + MCP server come from the cache at startup).`);
    return 0;
  } catch (e) {
    console.error(`FAILED: ${e?.message ?? e}`);
    return 1;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exit(main(process.argv.slice(2)));
