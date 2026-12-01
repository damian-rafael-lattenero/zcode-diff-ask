// Backend REAL de highlighting con SUBCONJUNTO de lenguajes (0.7.0).
//
// El problema original: @pierre/diffs arrastra shiki con el catálogo
// COMPLETO de lenguajes + el motor oniguruma en WASM (~14 MB) y el host
// limita el panel a 4 MiB — de ahí el stub plano de 0.1.x.
// La combinación que lo hace posible:
//   · shiki/engine/javascript — motor de regex 100% JS, CERO wasm
//   · 12 gramáticas (json/yaml/python/ts/js/md/html/css/bash/kotlin/
//     haskell/nushell — nu desde 0.9.19, pedido Damian)
//   · createCssVariablesTheme — los tokens toman color de las VARIABLES CSS
//     del tema del panel: light/dark sale gratis
// Los lenguajes fuera del subconjunto renderizan plano (el fallback de
// siempre). Los imports son por RUTA RELATIVA a node_modules: el build
// stubbea los bare specifiers de shiki (el catálogo dinámico de pierre
// sigue apuntando a un stub vacío) y así esbuild sólo empaqueta esto.

import { createHighlighterCore, createCssVariablesTheme } from "../../../node_modules/shiki/dist/core.mjs";
import { createJavaScriptRegexEngine } from "../../../node_modules/shiki/dist/engine-javascript.mjs";
import json from "../../../node_modules/shiki/dist/langs/json.mjs";
import yaml from "../../../node_modules/shiki/dist/langs/yaml.mjs";
import python from "../../../node_modules/shiki/dist/langs/python.mjs";
import typescript from "../../../node_modules/shiki/dist/langs/typescript.mjs";
import javascript from "../../../node_modules/shiki/dist/langs/javascript.mjs";
import markdown from "../../../node_modules/shiki/dist/langs/markdown.mjs";
import html from "../../../node_modules/shiki/dist/langs/html.mjs";
import css from "../../../node_modules/shiki/dist/langs/css.mjs";
import bash from "../../../node_modules/shiki/dist/langs/bash.mjs";
import kotlin from "../../../node_modules/shiki/dist/langs/kotlin.mjs";
import haskell from "../../../node_modules/shiki/dist/langs/haskell.mjs";
import nu from "../../../node_modules/shiki/dist/langs/nu.mjs";

import { DiffsHighlighter } from "../../../node_modules/@pierre/diffs/dist/highlighter/DiffsHighlighter.js";
import { createDiffsThemeResolver } from "../../../node_modules/@pierre/diffs/dist/highlighter/themes/themeResolver.js";
import { ShikiEditorTokenizer } from "../../../node_modules/@pierre/diffs/dist/highlighter/shiki-editor.js";
import { ShikiStreamTokenizer } from "../../../node_modules/@pierre/diffs/dist/highlighter/shiki-stream.js";

// La gramática de nushell registra DOS ids ("nushell" y "nu"): pierre mapea
// .nu → "nushell", así que el panel pide por ese — ambos cargan igual.
const SUBSET = { json, yaml, python, typescript, javascript, markdown, html, css, bash, kotlin, haskell, nu };

// Núcleo SINGLETON arrancado al importar el módulo: las dos clases lo
// comparten. Mientras inicializa (unos ms), hasLoadedLanguages es false y
// el panel pinta plano — cuando aterriza, la librería re-tokeniza.
let coreReady = false;
const CORE = createHighlighterCore({
  themes: [],
  langs: Object.values(SUBSET),
  engine: createJavaScriptRegexEngine(),
}).then((raw) => {
  coreReady = true;
  // ---- Lazy catalogue (0.16.0) — "color every file type" without bundling it.
  // The 12 grammars above are the CORE the panel always carries; any other
  // language (tsx, jsx, toml, groovy, c, rust… the whole shiki catalogue, 242
  // ids and their aliases) is fetched ON DEMAND as JSON registrations through
  // the host bridge the panel installs as __DA_GRAMMAR_READER__ (the MCP
  // server answers grammar://<id>). A load repaints through the same
  // da-hl-ready event the engine boot uses — one notification path.
  //
  // embeddedLangs: a grammar declares the languages it embeds (vue → html/css/
  // js/ts/json). Those ride in the artifact only when they are not servable on
  // their own; the rest are fetched here, depth-first, BEFORE the parent loads
  // (the engine refuses a parent whose embedded language is missing). A
  // language that embeds the world (typst declares 100+ fence grammars) drops
  // its embedded tail instead: its own syntax colors, the islands stay plain.
  const DEP_MAX = 16;
  const loading = new Set();
  const missing = new Set();
  // id → resolvers waiting for that load to settle (ready(), below): a wait is
  // bound to the event, never to a guessed duration.
  const waiters = new Map();

  const settle = (id, ok) => {
    for (const resolve of waiters.get(id) ?? []) resolve(ok);
    waiters.delete(id);
  };

  const announce = () => {
    try {
      globalThis.dispatchEvent(new CustomEvent("da-hl-ready"));
    } catch { /* no window (node tests): the global is enough */ }
  };

  async function loadFromHost(rawCore, id, seen) {
    const read = globalThis.__DA_GRAMMAR_READER__;
    if (!read) throw new Error("no grammar reader");
    const text = await read(id);
    const regs = [].concat(JSON.parse(String(text)));
    const batch = new Set(regs.map((r) => r?.name));
    const deps = new Set();
    for (const r of regs) {
      for (const d of r?.embeddedLangs ?? r?.embeddedLanguages ?? []) {
        if (d && !batch.has(d) && !seen.has(d) && !rawCore.getLoadedLanguages().includes(d)) deps.add(d);
      }
    }
    if (deps.size > DEP_MAX) {
      for (const r of regs) {
        if (r) {
          delete r.embeddedLangs;
          delete r.embeddedLanguages;
        }
      }
    } else {
      for (const d of deps) {
        seen.add(d);
        await loadFromHost(rawCore, d, seen);
      }
    }
    await rawCore.loadLanguage(regs);
  }

  /** Fire-and-forget: kick the load once; success repaints, failure is
   *  memoized so a plain file never re-asks the server every render pass. */
  function requestLang(id) {
    if (!id || loading.has(id) || missing.has(id) || !globalThis.__DA_GRAMMAR_READER__) return;
    loading.add(id);
    loadFromHost(raw, id, new Set([id]))
      .then(
        () => {
          announce();
          settle(id, true);
        },
        () => {
          missing.add(id);
          settle(id, false);
        },
      )
      .finally(() => loading.delete(id));
  }

  // API pública para el panel: el renderer de pierre no cablea tokens en
  // nuestro contexto embebido — el panel pinta las filas él mismo con esto.
  globalThis.__DA_HL_READY = {
    langs: () => raw.getLoadedLanguages(),
    has: (l) => raw.getLoadedLanguages().includes(l),
    // true = tokens ready NOW; false = the catalogue is being asked for it
    // (the load announces itself and the rows repaint then).
    want: (l) => {
      if (raw.getLoadedLanguages().includes(l)) return true;
      requestLang(l);
      return false;
    },
    // When will this language be paintable? Resolves on the load itself
    // (true = loaded, false = the catalogue does not have it) — the waits a
    // test or a prefetch needs, bound to the event instead of a timer.
    ready: (l) => {
      if (raw.getLoadedLanguages().includes(l)) return Promise.resolve(true);
      if (missing.has(l)) return Promise.resolve(false);
      if (!globalThis.__DA_GRAMMAR_READER__) return Promise.resolve(false);
      const p = new Promise((resolve) => {
        waiters.set(l, [...(waiters.get(l) ?? []), resolve]);
      });
      requestLang(l);
      return p;
    },
    // themeName: "pierre-dark" | "pierre-light" — los tokens traen .color
    lines: (code, lang, themeName) => {
      try {
        raw.setTheme({ name: themeName, ...raw.getTheme(themeName) });
      } catch { /* el tema ya está seteado */ }
      try {
        return raw.codeToTokens(String(code), { lang, theme: themeName }).tokens;
      } catch {
        return null;
      }
    },
  };
  // Reactive announcement (0.11.1): files already on screen when the engine
  // was still initializing get their colors then — no timer, no poll.
  announce();
  return raw;
});
// The core as a promise (0.16.0): a caller that must WAIT (a test, a prefetch)
// awaits the event itself rather than guessing a duration.
globalThis.__DA_HL_CORE__ = CORE;

const PLAIN = (code) => ({
  tokens: String(code).split("\n").map((l) => (l === "" ? [] : [{ content: l, offset: 0 }])),
});
// Stream tokenizer plano (lang fuera del subset): una token por línea, sin
// color. Interfaz DiffsStreamTokenizer: enqueue async → {stable, unstable,
// recall}, close → {stable}, clear/clone/dispose.
const PLAIN_STREAM_TOKENIZER = () => {
  let buf = "";
  let base = 0; // offset absoluto de buf dentro del stream
  return {
    async enqueue(chunk) {
      buf += String(chunk);
      const stable = [];
      let idx;
      while ((idx = buf.indexOf("\n")) !== -1) {
        const line = buf.slice(0, idx);
        if (line) stable.push({ content: line, offset: base });
        base += idx + 1;
        buf = buf.slice(idx + 1);
      }
      return { stable, unstable: [], recall: 0 };
    },
    close() {
      const stable = buf ? [{ content: buf, offset: base }] : [];
      buf = "";
      base += stable[0]?.content.length ?? 0;
      return { stable };
    },
    clear() {
      buf = "";
    },
    clone() {
      return PLAIN_STREAM_TOKENIZER();
    },
    dispose() {},
  };
};

const PLAIN_EDITOR_TOKENIZER = () => ({
  tokenize: () => new Map(),
  prebuildStateStack() {},
  getStringCommentRegexpRangesInLine: () => null,
  setTheme() {},
  stopBackgroundTokenize() {},
  pauseBackgroundTokenize() {},
  resumeBackgroundTokenize() {},
  dispose() {},
});

class SubsetShikiHighlighter extends DiffsHighlighter {
  loadedThemes = new Map();

  static async create(name) {
    const raw = await CORE;
    return new SubsetShikiHighlighter(name, raw);
  }

  constructor(name, raw) {
    super(name, createDiffsThemeResolver(name));
    this.raw = raw;
  }

  getTheme(themeName) {
    this.assertNotDisposed();
    const loaded = this.loadedThemes.get(themeName);
    const theme = this.themeResolver.getResolvedTheme(themeName) ?? loaded;
    if (theme == null) throw new Error(`Theme "${themeName}" has not been resolved`);
    if (loaded !== theme) {
      const textmate =
        theme.textmate ?? (theme.cssVariables != null ? createCssVariablesTheme(theme.cssVariables) : void 0);
      if (textmate == null) throw new Error(`Theme "${themeName}" does not support Shiki`);
      this.raw?.setTheme({ ...textmate, name: themeName });
      this.loadedThemes.set(themeName, theme);
    }
    return theme;
  }

  codeToTokens(code, options) {
    if (!this.raw) return PLAIN(code);
    try {
      return this.raw.codeToTokens(code, this.resolveOptions(options));
    } catch {
      // lang fuera del subset (p.ej. .sql/.sqlite): tokens planos. JAMÁS
      // propagar — el pipeline de pierre renderiza CON esto y un throw
      // tumbaba el render entero del panel (bug 0.8.0 con data.sql).
      return PLAIN(code);
    }
  }

  // RAW SEGURO (0.8.3): el editor/stream de pierre reciben EL CORE como
  // highlighter (new ShikiEditorTokenizer(this.raw, ...)) y su idioma NO viene
  // en options — se construye adentro (#textDocument.languageId). Ningún guard
  // de llaves puede verlo; con este Proxy, getLanguage de un lang fuera del
  // subset devuelve una GRAMÁTICA VACÍA (0 tokens, estado intacto) en vez de
  // lanzar — ✏️ sobre .toml/.rs/.go/.c/.xml reventaba async (#prebuildStateStack,
  // debounce 500ms) con REJECT/ONERROR.
  safeRaw() {
    if (this.__safeRaw) return this.__safeRaw;
    const core = this.raw;
    const noopGrammar = {
      // interfaz textmate de shiki: tokenizeLine2(line, state) → {tokens, ruleStack}
      tokenizeLine2(_line, state) {
        return { tokens: [], ruleStack: state ?? [] };
      },
      tokenize(line, state) {
        return { tokens: [], endState: state ?? [] };
      },
    };
    this.__safeRaw = new Proxy(core, {
      get(t, prop) {
        if (prop === "getLanguage") {
          return (name) => {
            try {
              if (t.getLoadedLanguages().includes(name)) return t.getLanguage(name);
            } catch {}
            return noopGrammar;
          };
        }
        if (prop === "loadLanguage" || prop === "loadLanguageSync") {
          return (...args) => {
            try {
              return t[prop]?.(...args);
            } catch {
              return undefined;
            }
          };
        }
        const v = Reflect.get(t, prop, t);
        return typeof v === "function" ? v.bind(t) : v;
      },
    });
    return this.__safeRaw;
  }

  createEditorTokenizer(options) {
    if (!this.raw) return PLAIN_EDITOR_TOKENIZER();
    return new ShikiEditorTokenizer(this.safeRaw(), options, this);
  }

  createStreamTokenizer(options) {
    if (!this.raw) return PLAIN_STREAM_TOKENIZER();
    try {
      return new ShikiStreamTokenizer(this.safeRaw(), this.resolveOptions(options));
    } catch {
      return PLAIN_STREAM_TOKENIZER();
    }
  }

  // El subconjunto viene cargado de fábrica. loadLanguages ADEMÁS espera el
  // núcleo: getSharedHighlighter no resuelve hasta que el subset está listo.
  async loadLanguages(_languages) {
    this.assertNotDisposed();
    if (!this.raw) await CORE.then((raw) => (this.raw = raw));
  }
  hasLoadedLanguages(languages) {
    if (this.disposed || !this.raw) return false;
    const loaded = this.raw.getLoadedLanguages();
    return languages.every((lang) => loaded.includes(lang));
  }
  attachLanguages(_languages) {
    this.assertNotDisposed();
  }

  resolveOptions({ theme, themes, ...options }) {
    this.assertNotDisposed();
    if (theme != null) {
      this.getTheme(theme);
      return { ...options, theme };
    }
    if (themes == null) throw new Error("A theme or themes option is required");
    for (const name of Object.values(themes)) this.getTheme(name);
    return { ...options, themes };
  }

  releaseResources() {
    this.loadedThemes.clear();
    this.raw?.dispose?.();
  }
}

// Fachada del slot "highlights": el worker manager de pierre PREFIERE este
// backend, así que también tiene que ser el subset real. Se construye SIN
// await (new HighlightsHighlighter()) — el núcleo se engancha cuando llega;
// hasta entonces pinta plano (hasLoadedLanguages false).
class SubsetHighlightsHighlighter extends SubsetShikiHighlighter {
  constructor() {
    super("highlights", null);
    CORE.then((raw) => {
      if (!this.disposed) this.raw = raw;
    });
  }
}

export const ShikiHighlighter = SubsetShikiHighlighter;
export const HighlightsHighlighter = SubsetHighlightsHighlighter;
