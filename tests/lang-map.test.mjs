// The language map (0.16.0): the PURE answer "which grammar colors this file?"
// Two laws are proved here:
//   1. every id the table names is servable — it exists in the built catalogue
//      (dist/grammars/index.json), so a typo can never mean "no colors";
//   2. the table is LOAD-BEARING — a row that agrees with the lib's own
//      catalogue is noise and fails the build, because the map only exists to
//      close the gaps the lib cannot name.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getFiletypeFromFileName } from "@pierre/diffs";
import { LANG_BY_NAME, LANG_BY_EXT, langOfPath, langIdOf, isColorable, extOf } from "../diff-ask/ui/src/lang-map.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const index = JSON.parse(
  fs.readFileSync(path.join(HERE, "..", "diff-ask", "dist", "grammars", "index.json"), "utf8"),
);
/** The panel's answer for a path: the table, then the lib — the exact
 *  composition main.js runs. */
const idOf = (p) => langIdOf(p, getFiletypeFromFileName(p));
/** The id the engine would register: a canonical id or an alias to one. */
const canon = (id) => (index.langs[id] ? id : index.aliases[id]);

test("the catalogue is built and complete", () => {
  assert.ok(Object.keys(index.langs).length >= 200, "every shiki language has an artifact");
  assert.ok(Object.keys(index.aliases).length >= 50, "aliases (kts, yml, cmd…) resolve");
  for (const id of ["typescript", "tsx", "jsx", "kotlin", "haskell", "docker", "xml", "toml"]) {
    assert.ok(index.langs[id], `${id} has an artifact`);
  }
});

test("langOfPath: the Kotlin/Gradle project the owner asked for", () => {
  assert.equal(langOfPath("build.gradle"), "groovy", "the Groovy DSL is Groovy");
  assert.equal(langOfPath("settings.gradle"), "groovy");
  assert.equal(langOfPath("init.gradle"), "groovy");
  assert.equal(idOf("app/build.gradle.kts"), "kts", "the Kotlin DSL is Kotlin");
  assert.equal(langOfPath("gradlew"), "shellscript");
  assert.equal(idOf("src/main/kotlin/Main.kt"), "kotlin", "the lib names .kt");
});

test("langOfPath: SQLDelight — the .sq / .sqm files the lib calls text", () => {
  assert.equal(langOfPath("app/src/main/sqldelight/schema.sq"), "sqldelight");
  assert.equal(langOfPath("queries.sq"), "sqldelight");
  assert.equal(langOfPath("migrations/1.sqm"), "sqldelight");
  assert.equal(langOfPath("init.sql"), "", "the lib names .sql");
});

test("langOfPath: Haskell and Cabal", () => {
  assert.equal(langOfPath("my-app.cabal"), "haskell");
  assert.equal(langOfPath("cabal.project"), "haskell");
  assert.equal(langOfPath("src/Util.hsc"), "haskell");
  assert.equal(langOfPath("src/Lib.hs-boot"), "haskell");
  assert.equal(langOfPath("Main.hs"), "", "the lib names .hs");
});

test("langOfPath: Electron / Node / package managers", () => {
  assert.equal(langOfPath(".npmrc"), "ini");
  assert.equal(langOfPath(".editorconfig"), "ini");
  assert.equal(langOfPath("pnpm-lock.yaml"), "", "the lib names .yaml");
  assert.equal(langOfPath("Cargo.lock"), "toml");
  assert.equal(langOfPath("Pipfile"), "toml");
  assert.equal(langOfPath("poetry.lock"), "toml");
  assert.equal(langOfPath("electron-builder.yml"), "", "the lib names .yml");
  assert.equal(langOfPath("main.js"), "", "the lib names .js");
});

test("langOfPath: shell dotfiles the lib calls text", () => {
  for (const name of [".zshrc", ".zshenv", ".zprofile", ".bashrc", ".bash_profile", ".profile"]) {
    assert.equal(langOfPath(name), "shellscript", `${name} is shell`);
  }
  assert.equal(langOfPath("scripts/build.sh"), "", "the lib names .sh");
});

test("langOfPath: config, containers and docs", () => {
  assert.equal(langOfPath("Dockerfile.dev"), "docker", "a Dockerfile with a suffix");
  assert.equal(langOfPath("Containerfile"), "docker");
  assert.equal(langOfPath(".env.local"), "dotenv");
  assert.equal(langOfPath("config/.env.example"), "dotenv");
  assert.equal(langOfPath("Justfile"), "just");
  assert.equal(langOfPath("CODEOWNERS"), "", "the lib names CODEOWNERS");
  assert.equal(langOfPath("photo.svg"), "xml", "SVG is XML to the engine");
  assert.equal(langOfPath("notebook.ipynb"), "json");
  assert.equal(langOfPath("service.service"), "", "the lib names .service");
  assert.equal(langOfPath("Podfile"), "ruby");
  assert.equal(langOfPath("README.md"), "", "the lib names .md");
});

test("langOfPath: nothing edible → empty string (the caller falls back to the lib)", () => {
  assert.equal(langOfPath(""), "");
  assert.equal(langOfPath(undefined), "");
  assert.equal(langOfPath("Makefile"), "", "the lib names Makefile");
  assert.equal(langOfPath("LICENSE"), "");
});

test("every id the table names is servable by the built catalogue", () => {
  const targets = new Set([...Object.values(LANG_BY_NAME), ...Object.values(LANG_BY_EXT)]);
  assert.ok(targets.size >= 25, "the table covers the build/config surface");
  const missing = [...targets].filter((id) => !canon(id));
  assert.deepEqual(missing, [], `no artifact for: ${missing.join(", ")}`);
});

test("the table is load-bearing: every row differs from the lib's own answer", () => {
  const redundant = [];
  for (const [name, id] of Object.entries(LANG_BY_NAME)) {
    const lib = getFiletypeFromFileName(name);
    if (lib && canon(lib) === canon(id)) redundant.push(`name ${name}: lib already says ${lib}`);
  }
  for (const [ext, id] of Object.entries(LANG_BY_EXT)) {
    const lib = getFiletypeFromFileName(`x.${ext}`);
    if (lib && canon(lib) === canon(id)) redundant.push(`ext .${ext}: lib already says ${lib}`);
  }
  assert.deepEqual(redundant, [], `rows to prune:\n${redundant.join("\n")}`);
});

test("isColorable: ids that name no grammar are never asked of the engine", () => {
  for (const id of ["", "text", "plaintext", "plain", "binary", "ansi", "TEXT"]) {
    assert.equal(isColorable(id), false, `${JSON.stringify(id)} is plain`);
  }
  for (const id of ["typescript", "kts", "docker", "xml", "prolog", "textile"]) {
    assert.equal(isColorable(id), true, `${id} is worth asking`);
  }
});

test("extOf is shared with the badge module (one definition)", () => {
  assert.equal(extOf("a/b/c.gradle.kts"), "kts");
});
