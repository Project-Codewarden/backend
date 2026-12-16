import { createRequire } from "node:module";
import { Language, Parser, type Tree } from "web-tree-sitter";
import { languageForPath, type LanguageInfo } from "./languages.js";

const require = createRequire(import.meta.url);

let initPromise: Promise<void> | null = null;
const languageCache = new Map<string, Promise<Language | null>>();
const parserCache = new Map<string, Parser>();

/**
 * Initialise the tree-sitter WASM runtime exactly once.
 *
 * `Parser.init()` locates `tree-sitter.wasm` relative to the `web-tree-sitter`
 * package automatically; we only override it if that lookup fails.
 */
export function initAst(): Promise<void> {
  if (!initPromise) {
    initPromise = Parser.init().catch((error) => {
      initPromise = null;
      throw error;
    });
  }
  return initPromise;
}

function grammarWasmPath(grammar: string): string | null {
  try {
    return require.resolve(`tree-sitter-wasms/out/tree-sitter-${grammar}.wasm`);
  } catch {
    return null;
  }
}

async function loadLanguage(grammar: string): Promise<Language | null> {
  await initAst();
  let pending = languageCache.get(grammar);
  if (!pending) {
    pending = (async () => {
      const wasmPath = grammarWasmPath(grammar);
      if (!wasmPath) return null;
      try {
        return await Language.load(wasmPath);
      } catch {
        return null;
      }
    })();
    languageCache.set(grammar, pending);
  }
  return pending;
}

function getParser(grammar: string, language: Language): Parser {
  let parser = parserCache.get(grammar);
  if (!parser) {
    parser = new Parser();
    parser.setLanguage(language);
    parserCache.set(grammar, parser);
  }
  return parser;
}

export interface ParsedFile {
  tree: Tree;
  info: LanguageInfo;
  source: string;
}

/**
 * Parse a source file. Returns `null` when the extension is unsupported or the
 * grammar cannot be loaded. The caller must delete the returned tree via
 * {@link withParsedFile}; direct callers own `tree.delete()`.
 */
export async function parseFile(relativePath: string, source: string): Promise<ParsedFile | null> {
  const info = languageForPath(relativePath);
  if (!info) return null;
  const language = await loadLanguage(info.grammar);
  if (!language) return null;
  const tree = getParser(info.grammar, language).parse(source);
  if (!tree) return null;
  return { tree, info, source };
}

/** Parse a file, run `fn`, and always free the underlying WASM tree. */
export async function withParsedFile<T>(
  relativePath: string,
  source: string,
  fn: (parsed: ParsedFile) => T | Promise<T>,
): Promise<T | null> {
  const parsed = await parseFile(relativePath, source);
  if (!parsed) return null;
  try {
    return await fn(parsed);
  } finally {
    parsed.tree.delete();
  }
}
