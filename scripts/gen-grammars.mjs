// Regenerate diff-ask/dist/grammars from shiki's language manifest + the
// grammars this repo writes itself.
//
// Denotation: one grammar artifact per language the engine knows — the panel
// asks for a language by id and the MCP server answers with a deflated JSON
// array of TextMate registrations. This is what lets the panel color ALL of
// shiki's catalogue (242 languages) plus the LOCAL grammars below, while its
// single HTML resource stays under the host's 4 MiB ceiling: grammars travel
// as data, on demand, never bundled.
//
// Input:  node_modules/shiki (the same engine the panel runs — a JS-regex
//         TextMate tokenizer, no wasm).
//         diff-ask/grammars/*.tm.json — languages the engine LACKS (SQLDelight
//         today): one LanguageRegistration each, `name`/`scopeName` required,
//         `aliases` become index aliases. A local grammar with a shiki id
//         replaces that id (deliberate: the local one is the better one).
// Output: dist/grammars/<canonical>.json.gz   the registrations (embedded
//         languages included — shiki's dist bundles them per language)
//         dist/grammars/index.json            { shiki, langs: {id: bytes},
//                                               aliases: {alias: canonical} }
// `npm run grammars` after a shiki upgrade; deterministic (sorted keys, gzip
// with a zero mtime) so a no-op regeneration produces no diff.
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { bundledLanguages, bundledLanguagesInfo, bundledLanguagesAlias } from "shiki";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.join(HERE, "..");
const OUT = path.join(REPO, "diff-ask", "dist", "grammars");
const LOCAL = path.join(REPO, "diff-ask", "grammars");

/** The manifest as data: canonical ids, and alias → canonical (shiki exposes
 *  aliases as import functions, so identity of the function IS the link). */
function manifest() {
  const idOfImport = new Map();
  for (const info of bundledLanguagesInfo) idOfImport.set(bundledLanguages[info.id], info.id);
  const aliases = {};
  for (const alias of Object.keys(bundledLanguagesAlias).sort()) {
    const canon = idOfImport.get(bundledLanguagesAlias[alias]);
    if (canon) aliases[alias] = canon;
  }
  return { ids: bundledLanguagesInfo.map((x) => x.id).sort(), aliases };
}

/** Registrations of one language, normalized to an array (shiki's dist files
 *  export arrays; a hand-written grammar is a single object). */
function registrationsOf(mod) {
  const regs = mod?.default ?? mod;
  return Array.isArray(regs) ? regs : [regs];
}

/** The grammars this repo writes: one registration per `*.tm.json`. */
function localGrammars() {
  if (!fs.existsSync(LOCAL)) return [];
  return fs
    .readdirSync(LOCAL)
    .filter((f) => f.endsWith(".tm.json"))
    .sort()
    .map((f) => {
      const reg = JSON.parse(fs.readFileSync(path.join(LOCAL, f), "utf8"));
      if (!reg.name || !reg.scopeName) throw new Error(`${f}: a grammar needs name and scopeName`);
      return reg;
    });
}

const { ids: shikiIds, aliases } = manifest();
const locals = localGrammars();
const localIds = new Set(locals.map((r) => r.name));
const ids = [...new Set([...shikiIds, ...localIds])].sort();
const servable = new Set(ids);
for (const reg of locals) for (const alias of reg.aliases ?? []) aliases[alias.toLowerCase()] = reg.name;

/**
 * The registrations one artifact must carry. shiki's dist resolves a
 * language's embedded grammars by SPREADING them in, so `typst` arrives as 196
 * registrations and `ruby` as a 2.4 MB one — most of it languages the panel can
 * fetch on their own. Two rules, both structural:
 *   · the language's own registration always rides;
 *   · a registration that is NOT a servable id (html-derivative, vue-html,
 *     markdown-vue…) rides too — nothing else could ever load it, and dropping
 *     it would break the outer grammar.
 * Every other embedded language is left to the panel, which holds the core set
 * (json/yaml/html/css/js/ts/md/bash/kotlin/haskell/nushell) already loaded.
 */
function artifactRegistrations(id, mod) {
  return registrationsOf(mod).filter((r) => r?.name === id || !servable.has(r?.name));
}

/** The artifact of one id: the local grammar when we wrote it, else shiki's. */
async function artifactOf(id) {
  const local = locals.find((r) => r.name === id);
  if (local) return [local];
  return artifactRegistrations(id, await bundledLanguages[id]());
}

fs.mkdirSync(OUT, { recursive: true });
const langs = {};
let total = 0;
for (const id of ids) {
  const json = JSON.stringify(await artifactOf(id));
  const gz = zlib.gzipSync(Buffer.from(json, "utf8"), { level: 9 });
  fs.writeFileSync(path.join(OUT, `${id}.json.gz`), gz);
  langs[id] = gz.length;
  total += gz.length;
}

const version = JSON.parse(fs.readFileSync(path.join(REPO, "node_modules", "shiki", "package.json"), "utf8")).version;
const index = { shiki: version, langs, aliases };
fs.writeFileSync(path.join(OUT, "index.json"), `${JSON.stringify(index, null, 1)}\n`);

// A grammar removed upstream must not leave a stale artifact behind: the index
// is the contract, so anything on disk outside it is garbage.
const keep = new Set([...ids.map((id) => `${id}.json.gz`), "index.json"]);
for (const file of fs.readdirSync(OUT)) if (!keep.has(file)) fs.rmSync(path.join(OUT, file));

console.log(
  `dist/grammars — ${ids.length} languages (${shikiIds.length} shiki + ${locals.length} local), ` +
    `${Object.keys(aliases).length} aliases, ${(total / 1024).toFixed(0)} KiB on disk (shiki ${version})`,
);
