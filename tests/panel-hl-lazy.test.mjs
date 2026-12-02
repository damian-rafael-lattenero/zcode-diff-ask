// The panel's syntax engine (0.16.0): the 12 bundled grammars paint at once,
// and any other language is fetched through the catalogue door and painted
// when it lands. This drives the REAL engine (vendor/shiki-subset) against the
// REAL catalogue (server readGrammar) — the two ends of the panel's contract.
//
// The wait is bound to the load event (api.ready), never to a timer: a slow
// machine makes the test slower, not flakier.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ShikiHighlighter } from "../diff-ask/ui/vendor/shiki-subset.mjs";
import { readGrammar } from "../diff-ask/server/server.mjs";

const core = await globalThis.__DA_HL_CORE__;
// The panel's own theme path: pierre's resolver registers pierre-dark on the
// shared core — without it tokens have no colors to take (same in the panel).
const highlighter = await ShikiHighlighter.create("pierre-dark");
await highlighter.themeResolver.resolveTheme("pierre-dark");
highlighter.getTheme("pierre-dark");

test("the engine boots with its core subset loaded", async () => {
  await core;
  const api = globalThis.__DA_HL_READY;
  for (const id of ["json", "yaml", "typescript", "javascript", "markdown", "html", "css", "shellscript", "kotlin", "haskell", "python", "nushell"]) {
    assert.equal(api.has(id), true, `${id} is bundled`);
  }
  // Aliases ride with the grammar: a .sh file asks for "zsh" and is answered.
  assert.equal(api.has("bash"), true);
  assert.equal(api.has("zsh"), true);
  assert.equal(api.has("ts"), true);
});

test("a language outside the core is fetched, then paints", async () => {
  globalThis.__DA_GRAMMAR_READER__ = async (id) => readGrammar(id) ?? "";
  const api = globalThis.__DA_HL_READY;
  assert.equal(api.has("toml"), false, "not bundled");
  assert.equal(api.want("toml"), false, "the first ask only STARTS the load");
  assert.equal(await api.ready("toml"), true, "the load settles");
  assert.equal(api.has("toml"), true, "and the id is paintable");
  const lines = api.lines('name = "x"\nversion = "0.1.0"', "toml", "pierre-dark");
  assert.ok(lines && lines.length === 2, "tokens come back");
  assert.ok(lines.flat().some((t) => t.color), "and they carry color");
});

test("an alias of a fetched language paints too (yml → yaml, kts → kotlin)", async () => {
  globalThis.__DA_GRAMMAR_READER__ = async (id) => readGrammar(id) ?? "";
  const api = globalThis.__DA_HL_READY;
  // yaml is core: its aliases come with it.
  assert.equal(api.has("yml"), true);
  // kts is not an alias of the CORE kotlin load (the grammar's own aliases do
  // not include kts), so the catalogue answers it.
  assert.equal(await api.ready("kts"), true);
  assert.equal(api.has("kts"), true);
  const lines = api.lines("fun main() { }", "kts", "pierre-dark");
  assert.ok(lines.flat().some((t) => t.color), "kts tokens carry color");
});

test("a language the catalogue does not have is memoized as unpaintable", async () => {
  const asked = [];
  globalThis.__DA_GRAMMAR_READER__ = async (id) => {
    asked.push(id);
    return readGrammar(id) ?? "";
  };
  const api = globalThis.__DA_HL_READY;
  assert.equal(await api.ready("not-a-language"), false);
  assert.equal(await api.ready("not-a-language"), false, "the second wait is answered from the memo");
  assert.deepEqual(asked, ["not-a-language"], "one ask, not a retry loop");
});

test("a grammar that embeds the world still loads (embedded tail trimmed)", async () => {
  globalThis.__DA_GRAMMAR_READER__ = async (id) => readGrammar(id) ?? "";
  const api = globalThis.__DA_HL_READY;
  // typst declares 100+ fence grammars; DEP_MAX drops the tail instead of
  // fetching a megabyte for one file.
  assert.equal(await api.ready("typst"), true);
  const lines = api.lines("#let a = 1\n= Heading", "typst", "pierre-dark");
  assert.ok(lines.flat().some((t) => t.color), "the shell still colors");
});

test("vue pulls its embedded languages (html, css) through the catalogue", async () => {
  globalThis.__DA_GRAMMAR_READER__ = async (id) => readGrammar(id) ?? "";
  const api = globalThis.__DA_HL_READY;
  assert.equal(await api.ready("vue"), true);
  assert.equal(api.has("vue"), true);
  const lines = api.lines("<template><div>{{ a }}</div></template>", "vue", "pierre-dark");
  assert.ok(lines.flat().some((t) => t.color), "vue tokens carry color");
});

test("SQLDelight: a local grammar plus its embedded SQL layer paint a .sq file", async () => {
  globalThis.__DA_GRAMMAR_READER__ = async (id) => readGrammar(id) ?? "";
  const api = globalThis.__DA_HL_READY;
  // The artifact declares embeddedLangs: ["sql"] — the loader must fetch the
  // SQL grammar first (the engine refuses a parent whose embedded one is
  // missing), which also proves the depth-first dependency path.
  assert.equal(await api.ready("sqldelight"), true);
  assert.equal(api.has("sqldelight"), true);
  const lines = api.lines("insertPlayer:\nINSERT INTO player(id) VALUES (:id);", "sqldelight", "pierre-dark");
  const label = lines[0].find((t) => t.content === "insertPlayer");
  assert.ok(label?.color, "the statement label is a colored name");
  const param = lines[1].find((t) => t.content === "id" && t.color);
  assert.ok(param, "the named argument is colored");
  assert.ok(
    lines[1].some((t) => t.content.includes("INSERT") && t.color),
    "the SQL layer still colors keywords",
  );
});
