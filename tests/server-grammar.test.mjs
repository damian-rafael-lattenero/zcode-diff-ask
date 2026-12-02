// The grammar catalogue door (0.16.0): the server answers `grammar://<id>`
// with the TextMate registrations of a language, resolved through the aliases
// the engine maps (kts → kotlin, yml → yaml). The panel colors on demand, so
// this door must be exact: an id it invents is a file that never gets colors.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { readGrammar } from "../diff-ask/server/server.mjs";

const GRAMMARS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "diff-ask", "dist", "grammars");
const INDEX = JSON.parse(fs.readFileSync(path.join(GRAMMARS, "index.json"), "utf8"));
const servable = (id) => Boolean(INDEX.langs[id] || INDEX.aliases[id]);

test("readGrammar: a canonical id returns registrations the engine can load", () => {
  const regs = JSON.parse(readGrammar("kotlin"));
  assert.ok(Array.isArray(regs) && regs.length >= 1, "an array of registrations");
  assert.ok(regs.some((r) => r?.name === "kotlin"), "the language's own registration rides");
  assert.ok(regs.every((r) => typeof r?.scopeName === "string"), "every registration has a scope");
});

test("readGrammar: aliases resolve to the same artifact (kts, yml, cmd, tf)", () => {
  assert.equal(readGrammar("kts"), readGrammar("kotlin"));
  assert.equal(readGrammar("yml"), readGrammar("yaml"));
  assert.equal(readGrammar("cmd"), readGrammar("bat"));
  assert.equal(readGrammar("tf"), readGrammar("terraform"));
  assert.equal(readGrammar("yml"), readGrammar("YML"), "ids are case-insensitive");
});

test("readGrammar: the languages a diff opens every day are all served", () => {
  for (const id of [
    "typescript", "tsx", "jsx", "javascript", "json", "jsonc", "yaml", "toml", "markdown",
    "html", "css", "scss", "less", "python", "kotlin", "haskell", "shellscript", "fish",
    "powershell", "docker", "xml", "sql", "go", "rust", "java", "c", "cpp", "csharp",
    "ruby", "php", "swift", "dart", "lua", "r", "perl", "elixir", "erlang", "clojure",
    "scala", "zig", "nim", "terraform", "hcl", "nix", "groovy", "make", "cmake", "diff",
    "ini", "dotenv", "csv", "graphql", "proto", "prisma", "vue", "svelte", "astro", "nushell",
    // the local grammars (diff-ask/grammars/*.tm.json)
    "sqldelight",
  ]) {
    assert.ok(readGrammar(id), `${id} has an artifact`);
  }
});

test("readGrammar: a local grammar rides the catalogue with its aliases", () => {
  const regs = JSON.parse(readGrammar("sqldelight"));
  assert.equal(regs.length, 1);
  assert.equal(regs[0].name, "sqldelight");
  assert.equal(regs[0].scopeName, "source.sqldelight");
  assert.deepEqual(regs[0].embeddedLangs, ["sql"], "the SQL layer is fetched first");
  assert.equal(readGrammar("sq"), readGrammar("sqldelight"), "alias sq");
  assert.equal(readGrammar("sqm"), readGrammar("sqldelight"), "alias sqm");
});

test("readGrammar: unknown ids answer null — the panel renders plain", () => {
  assert.equal(readGrammar("text"), null);
  assert.equal(readGrammar("not-a-language"), null);
  assert.equal(readGrammar(""), null);
});

test("readGrammar: a wiki-weight language stays lean (embedded tail trimmed)", () => {
  // typst declares 100+ fence grammars; the artifact carries its own
  // registration only, so opening one .typ file is not a megabyte download.
  const regs = JSON.parse(readGrammar("typst"));
  assert.ok(regs.length <= 8, `typst artifact carries ${regs.length} registrations`);
  assert.ok(regs.some((r) => r?.name === "typst"));
});

test("the catalogue honours the loader's contract for EVERY language", () => {
  // The engine refuses a parent whose embedded language is missing, so every
  // dep the panel would fetch must be servable by this same door. A grammar
  // embedding more than DEP_MAX (16) lands here as "trimmed instead" — the
  // panel drops its tail, so its deps never need fetching.
  const trimmed = [];
  const broken = [];
  for (const id of Object.keys(INDEX.langs)) {
    const regs = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(GRAMMARS, `${id}.json.gz`))));
    const batch = new Set(regs.map((r) => r?.name));
    const deps = new Set();
    for (const r of regs) for (const d of r?.embeddedLangs ?? r?.embeddedLanguages ?? []) if (d && !batch.has(d)) deps.add(d);
    if (deps.size > 16) trimmed.push(id);
    else for (const d of deps) if (!servable(d)) broken.push(`${id} needs ${d}`);
  }
  assert.deepEqual(broken, [], `unservable deps:\n${broken.join("\n")}`);
  assert.ok(trimmed.length <= 5, `only the world-embedding grammars are trimmed (${trimmed.join(", ")})`);
});
