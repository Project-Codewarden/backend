import fs from "node:fs/promises";
import path from "node:path";
import { resolveInside } from "../../lib/paths.js";
import { languageForPath } from "./languages.js";
import { withParsedFile } from "./parser.js";
import { extractOutline, findIdentifierOccurrences } from "./extract.js";
import type { AstSymbol, FileOutline, ReferenceMatch, SymbolMatch } from "./types.js";

const IGNORED_DIRS = new Set([
  "node_modules", "dist", "build", "coverage", ".git", ".next", ".cache",
  "venv", ".venv", "__pycache__", "target", ".idea", ".vscode", "vendor",
]);

const MAX_FILE_BYTES = 400_000;
const MAX_REPO_FILES = 300;
const MAX_DEPTH = 6;
const CACHE_LIMIT = 500;

interface CacheEntry {
  mtimeMs: number;
  size: number;
  outline: FileOutline;
}

const outlineCache = new Map<string, CacheEntry>();

function normalizeRelative(value: string): string {
  return value.split(path.sep).join("/");
}

interface WalkOptions {
  maxFiles?: number;
  maxDepth?: number;
}

async function walkSourceFiles(repoDir: string, options: WalkOptions = {}): Promise<string[]> {
  const maxFiles = options.maxFiles ?? MAX_REPO_FILES;
  const maxDepth = options.maxDepth ?? MAX_DEPTH;
  const files: string[] = [];

  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || files.length >= maxFiles) return;
    let entries: import("node:fs").Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (files.length >= maxFiles) return;
      if (entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name)) await visit(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !languageForPath(entry.name)) continue;
      files.push(normalizeRelative(path.relative(repoDir, full)));
    }
  };

  await visit(repoDir, 0);
  return files.sort();
}

function emptyOutline(relativePath: string, language: string, supported: boolean): FileOutline {
  return { path: relativePath, language, supported, symbols: [], imports: [] };
}

/**
 * Parse one file and return its structural outline. Results are cached by
 * absolute path + mtime + size so repeated agent calls stay cheap.
 */
export async function outlineFile(repoDir: string, relativePath: string): Promise<FileOutline> {
  const relative = normalizeRelative(relativePath);
  const info = languageForPath(relative);
  if (!info) return emptyOutline(relative, "unknown", false);

  let absolute: string;
  try {
    absolute = resolveInside(repoDir, relative);
  } catch {
    return emptyOutline(relative, info.language, false);
  }

  let stat: import("node:fs").Stats;
  try {
    stat = await fs.stat(absolute);
  } catch {
    return emptyOutline(relative, info.language, false);
  }
  if (stat.size > MAX_FILE_BYTES) return emptyOutline(relative, info.language, false);

  const cached = outlineCache.get(absolute);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.outline;
  }

  const source = await fs.readFile(absolute, "utf8").catch(() => null);
  if (source === null) return emptyOutline(relative, info.language, false);

  const outline =
    (await withParsedFile(relative, source, ({ tree, info: parsedInfo }) => {
      const { symbols, imports } = extractOutline(tree, parsedInfo, relative);
      const result: FileOutline = {
        path: relative,
        language: parsedInfo.language,
        supported: true,
        symbols,
        imports,
      };
      return result;
    })) ?? emptyOutline(relative, info.language, false);

  outlineCache.set(absolute, { mtimeMs: stat.mtimeMs, size: stat.size, outline });
  if (outlineCache.size > CACHE_LIMIT) {
    const oldest = outlineCache.keys().next().value;
    if (oldest) outlineCache.delete(oldest);
  }
  return outline;
}

function matchRank(symbol: AstSymbol, query: string): number | null {
  const qualified = symbol.parent ? `${symbol.parent}.${symbol.name}` : "";
  if (symbol.name === query) return 0;
  if (qualified && qualified === query) return 1;
  const lower = query.toLowerCase();
  if (symbol.name.toLowerCase() === lower) return 2;
  if (qualified && qualified.toLowerCase() === lower) return 3;
  return null;
}

export interface SearchOptions {
  maxFiles?: number;
  maxResults?: number;
}

export async function findSymbolMatches(
  repoDir: string,
  query: string,
  options: SearchOptions = {},
): Promise<SymbolMatch[]> {
  const maxResults = options.maxResults ?? 60;
  const files = await walkSourceFiles(repoDir, { maxFiles: options.maxFiles });
  const ranked: { match: SymbolMatch; rank: number }[] = [];

  for (const relative of files) {
    if (ranked.length >= maxResults) break;
    const outline = await outlineFile(repoDir, relative);
    if (!outline.supported) continue;
    for (const symbol of outline.symbols) {
      const rank = matchRank(symbol, query);
      if (rank === null) continue;
      ranked.push({ match: { ...symbol }, rank });
      if (ranked.length >= maxResults) break;
    }
  }

  ranked.sort((left, right) => left.rank - right.rank || left.match.path.localeCompare(right.match.path));
  return ranked.map((entry) => entry.match);
}

export async function findSymbolReferences(
  repoDir: string,
  name: string,
  options: SearchOptions = {},
): Promise<ReferenceMatch[]> {
  const maxResults = options.maxResults ?? 80;
  const files = await walkSourceFiles(repoDir, { maxFiles: options.maxFiles });
  const results: ReferenceMatch[] = [];

  for (const relative of files) {
    if (results.length >= maxResults) break;
    const info = languageForPath(relative);
    if (!info) continue;

    let absolute: string;
    try {
      absolute = resolveInside(repoDir, relative);
    } catch {
      continue;
    }

    let source: string;
    try {
      const stat = await fs.stat(absolute);
      if (stat.size > MAX_FILE_BYTES) continue;
      source = await fs.readFile(absolute, "utf8");
    } catch {
      continue;
    }

    const occurrences = await withParsedFile(relative, source, ({ tree, info: parsedInfo }) =>
      findIdentifierOccurrences(tree, parsedInfo, name),
    );
    if (!occurrences) continue;

    const lines = source.split("\n");
    for (const occurrence of occurrences) {
      results.push({
        name,
        path: relative,
        line: occurrence.line,
        column: occurrence.column,
        isDefinition: occurrence.isDefinition,
        context: (lines[occurrence.line - 1] ?? "").trim().slice(0, 240),
      });
      if (results.length >= maxResults) break;
    }
  }

  return results;
}

export async function readSymbolSource(
  repoDir: string,
  relativePath: string,
  name: string,
): Promise<string> {
  const relative = normalizeRelative(relativePath);
  const outline = await outlineFile(repoDir, relative);
  if (!outline.supported) {
    return `No AST parser is available for ${relative}. Use read_repo_file instead.`;
  }

  const ranked = outline.symbols
    .map((symbol) => ({ symbol, rank: matchRank(symbol, name) }))
    .filter((entry): entry is { symbol: AstSymbol; rank: number } => entry.rank !== null)
    .sort((left, right) => left.rank - right.rank || left.symbol.startLine - right.symbol.startLine);

  if (ranked.length === 0) {
    const available = outline.symbols
      .slice(0, 40)
      .map((symbol) => `${symbol.kind} ${symbol.parent ? `${symbol.parent}.` : ""}${symbol.name} (L${symbol.startLine}-L${symbol.endLine})`);
    return [
      `Symbol "${name}" was not found in ${relative}.`,
      available.length ? `Available symbols:\n${available.join("\n")}` : "This file has no declarations.",
    ].join("\n");
  }

  const symbol = ranked[0].symbol;
  let absolute: string;
  try {
    absolute = resolveInside(repoDir, relative);
  } catch {
    return `Invalid path: ${relative}`;
  }

  const source = await fs.readFile(absolute, "utf8");
  const lines = source.split("\n");
  const start = Math.max(0, symbol.startLine - 1);
  const end = Math.min(lines.length, symbol.endLine);
  const body = lines
    .slice(start, end)
    .map((line, index) => `${String(start + index + 1).padStart(4)} | ${line}`)
    .join("\n");

  return `${symbol.kind} ${symbol.parent ? `${symbol.parent}.` : ""}${symbol.name} (${relative}:${symbol.startLine}-${symbol.endLine})\n${body}`;
}

export function formatFileOutline(outline: FileOutline): string {
  if (!outline.supported) {
    return `${outline.path}: no AST parser available (${outline.language}).`;
  }

  const lines = [`${outline.path} [${outline.language}]`];
  if (outline.imports.length > 0) {
    const sources = outline.imports.slice(0, 12).map((item) => item.source);
    lines.push(`  imports: ${sources.join(", ")}${outline.imports.length > 12 ? ", …" : ""}`);
  }
  if (outline.symbols.length === 0) {
    lines.push("  (no declarations found)");
    return lines.join("\n");
  }
  for (const symbol of outline.symbols) {
    const parent = symbol.parent ? `${symbol.parent}.` : "";
    const exported = symbol.exported ? "export " : "";
    lines.push(
      `  L${symbol.startLine}-L${symbol.endLine} ${exported}${symbol.kind} ${parent}${symbol.name} :: ${symbol.signature}`,
    );
  }
  return lines.join("\n");
}

export function formatRepoOutline(outlines: FileOutline[], maxChars = 16_000): string {
  const lines: string[] = [];
  let used = 0;
  let truncated = false;
  let parsed = 0;

  for (const outline of outlines) {
    if (!outline.supported) continue;
    if (outline.symbols.length === 0 && outline.imports.length === 0) continue;
    parsed += 1;
    for (const line of formatFileOutline(outline).split("\n")) {
      if (used + line.length + 1 > maxChars) {
        truncated = true;
        break;
      }
      lines.push(line);
      used += line.length + 1;
    }
    if (truncated) break;
  }

  const header = `Repository outline (${parsed} file${parsed === 1 ? "" : "s"} with declarations):`;
  if (truncated) lines.push("… (outline truncated; use file_outline or search_repo for more)");
  return [header, ...lines].join("\n");
}

export async function outlineRepo(
  repoDir: string,
  options: SearchOptions & { maxChars?: number } = {},
): Promise<string> {
  const files = await walkSourceFiles(repoDir, { maxFiles: options.maxFiles ?? 200 });
  const outlines: FileOutline[] = [];
  for (const relative of files) {
    outlines.push(await outlineFile(repoDir, relative));
  }
  return formatRepoOutline(outlines, options.maxChars);
}

export function formatSymbolMatches(matches: SymbolMatch[]): string {
  if (matches.length === 0) return "No matching symbols found.";
  return matches
    .map((match) => {
      const parent = match.parent ? `${match.parent}.` : "";
      return `${match.path}:${match.startLine}-${match.endLine} ${match.kind} ${parent}${match.name}\n  ${match.signature}`;
    })
    .join("\n");
}

export function formatReferences(references: ReferenceMatch[]): string {
  if (references.length === 0) return "No references found.";
  return references
    .map(
      (reference) =>
        `${reference.path}:${reference.line}:${reference.column}${reference.isDefinition ? " [definition]" : ""} ${reference.context}`,
    )
    .join("\n");
}
