// lang-map.js — the PURE answer "which grammar colors this file?" (0.16.0).
//
// Denotation: langOfPath(path) is the id the syntax engine is asked for — a
// shiki language id or alias ("typescript", "kts", "docker", "xml"…); "" means
// "no grammar" and the file renders plain (its badge still names the type).
// Two catalogues already answer most of this: @pierre/diffs maps 357
// extensions to file types, shiki's grammar manifest holds the 242 ids. This
// table closes what both miss — the build and config files a real diff shows
// every day: Gradle scripts, Cabal projects, Electron/Node manifests, dotfiles.
//
// The law of the table: an entry WINS over the lib's answer, so only rows that
// add a grammar the lib does not name belong here. tests/lang-map.test.mjs
// proves every target id exists in dist/grammars/index.json — a typo here
// would silently mean "no colors".

/** Lowercase extension of a path ("a/b/File.TS" → "ts"), or "" for none. */
export function extOf(path) {
  const base = String(path ?? "").split("/").pop() ?? "";
  if (!base) return "";
  if (base.startsWith(".") && !base.slice(1).includes(".")) return base.slice(1).toLowerCase(); // .gitignore
  const i = base.lastIndexOf(".");
  return i <= 0 ? "" : base.slice(i + 1).toLowerCase();
}

/** Exact file name (lowercase) → grammar id. Names that ARE their language. */
export const LANG_BY_NAME = {
  // Kotlin / Java / Gradle: the Groovy DSL is Groovy, the Kotlin DSL is Kotlin
  // (the lib names *.kts itself, so only the Groovy side needs saying here).
  "build.gradle": "groovy",
  "settings.gradle": "groovy",
  "init.gradle": "groovy",
  gradlew: "shellscript",
  // Haskell builds: no Cabal grammar exists in the engine — the Haskell
  // grammar renders its comments, strings, identifiers and versions faithfully.
  "cabal.project": "haskell",
  // Node / Electron / package managers.
  ".npmrc": "ini",
  ".yarnrc": "ini",
  ".editorconfig": "ini",
  "cargo.lock": "toml",
  pipfile: "toml",
  "poetry.lock": "toml",
  ".gitconfig": "ini",
  ".gitmodules": "ini",
  // Task runners.
  justfile: "just",
  ".justfile": "just",
  gnumakefile: "make",
  // Shell dotfiles: the lib calls every one of them "text".
  ".bashrc": "shellscript",
  ".bash_profile": "shellscript",
  ".bash_login": "shellscript",
  ".bash_logout": "shellscript",
  ".bash_aliases": "shellscript",
  ".profile": "shellscript",
  ".zshrc": "shellscript",
  ".zshenv": "shellscript",
  ".zprofile": "shellscript",
  ".zlogin": "shellscript",
  ".zlogout": "shellscript",
  ".vimrc": "viml",
  ".gvimrc": "viml",
  // Ruby tooling (these are Ruby DSLs; the lib has no idea).
  podfile: "ruby",
  fastfile: "ruby",
  brewfile: "ruby",
  vagrantfile: "ruby",
  guardfile: "ruby",
  capfile: "ruby",
  // Build files whose extension already names the language but the lib misses.
  "rebar.config": "erlang",
  "info.plist": "xml",
};

/** First extension of the name → grammar id. Only rows the lib leaves unnamed
 *  ("text") or names wrongly. */
export const LANG_BY_EXT = {
  // JVM / Android.
  gradle: "groovy",
  sbt: "scala",
  // SQLDelight (Android/Kotlin): its own thin grammar over SQL.
  sq: "sqldelight",
  sqm: "sqldelight",
  // Haskell.
  cabal: "haskell",
  hsc: "haskell",
  "hs-boot": "haskell",
  // C family and friends.
  hxx: "cpp",
  inl: "cpp",
  ipp: "cpp",
  cu: "cpp",
  cuh: "cpp",
  ino: "cpp",
  am: "make",
  // Scripting / shells.
  heex: "html",
  eex: "html",
  leex: "html",
  rockspec: "lua",
  // Markup / templates.
  njk: "jinja",
  blade: "blade",
  ejs: "html",
  xhtml: "xml",
  xsl: "xml",
  xslt: "xml",
  xsd: "xml",
  dtd: "xml",
  rng: "xml",
  plist: "xml",
  resx: "xml",
  csproj: "xml",
  vbproj: "xml",
  fsproj: "xml",
  props: "xml",
  targets: "xml",
  nuspec: "xml",
  svg: "xml",
  // Docs.
  mkd: "markdown",
  rmd: "markdown",
  qmd: "markdown",
  org: "org",
  latex: "latex",
  sty: "latex",
  cls: "latex",
  dtx: "latex",
  ins: "latex",
  // Data / config.
  ndjson: "jsonl",
  geojson: "json",
  webmanifest: "json",
  avsc: "json",
  ipynb: "json",
  sarif: "json",
  har: "json",
  prefs: "ini",
  kdl: "kdl",
  ron: "ron",
  pkl: "pkl",
  hurl: "hurl",
  nomad: "hcl",
  tftpl: "terraform",
  // System / desktop.
  mount: "systemd",
  // GPU / assembly / bytecode.
  fxh: "hlsl",
  wast: "wasm",
  nasm: "asm",
  // Modern languages the lib leaves unnamed.
  hm: "haskell",
  haxe: "haxe",
};

/** File names that start with a known stem but carry a suffix (Dockerfile.dev). */
const NAME_PREFIXES = [
  ["dockerfile", "docker"],
  ["containerfile", "docker"],
  [".env", "dotenv"],
];

/**
 * Grammar id for a path: exact name, then name stem, then extension; "" when
 * nothing here knows it (the caller falls back to the lib's catalogue, which
 * covers every extension it CAN name).
 * @param {string} path
 * @returns {string}
 */
export function langOfPath(path) {
  const base = String(path ?? "").split("/").pop() ?? "";
  if (!base) return "";
  const lower = base.toLowerCase();
  const byName = LANG_BY_NAME[lower];
  if (byName) return byName;
  for (const [stem, lang] of NAME_PREFIXES) if (lower.startsWith(stem)) return lang;
  return LANG_BY_EXT[extOf(lower)] ?? "";
}

/** Ids that name "no grammar" — the engine has nothing to paint for them. */
const PLAIN_IDS = new Set(["", "text", "plaintext", "plain", "binary", "ansi"]);

/**
 * The one answer the panel uses, badge and colors alike: this table first, the
 * lib's catalogue second (it names every extension it can name).
 * @param {string} path
 * @param {string} [libLang] the lib's own answer for the same path
 * @returns {string}
 */
export function langIdOf(path, libLang = "") {
  return langOfPath(path) || String(libLang ?? "") || "";
}

/**
 * Can this id be colored? Used as the render gate: an id outside this set is
 * asked of the catalogue once (unknown ones are memoized as plain).
 * @param {string} id
 * @returns {boolean}
 */
export function isColorable(id) {
  return !PLAIN_IDS.has(String(id ?? "").toLowerCase());
}
