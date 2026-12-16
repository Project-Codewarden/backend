import type { Node } from "web-tree-sitter";
import { languageForPath } from "./languages.js";
import { withParsedFile } from "./parser.js";
import { extractOutline } from "./extract.js";
import type { AstChunk, AstSymbol, SymbolKind } from "./types.js";

const TARGET_CHUNK_LINES = 80;
const MAX_CHUNK_LINES = 160;
const MAX_SYMBOLS_IN_HEADER = 8;

function buildChunk(
  relativePath: string,
  language: string,
  startLine: number,
  endLine: number,
  lines: string[],
  symbols: AstSymbol[],
): AstChunk {
  const within = symbols.filter(
    (symbol) => symbol.startLine >= startLine && symbol.startLine <= endLine,
  );
  const headerSymbols = within
    .slice(0, MAX_SYMBOLS_IN_HEADER)
    .map((symbol) => `${symbol.kind} ${symbol.parent ? `${symbol.parent}.` : ""}${symbol.name}`);
  const symbolLine = headerSymbols.length > 0 ? `\nSymbols: ${headerSymbols.join(", ")}` : "";
  const body = lines.slice(startLine - 1, endLine).join("\n");
  const document = `File: ${relativePath} [${language}] (lines ${startLine}-${endLine})${symbolLine}\n${body}`;
  const single: AstSymbol | undefined = within.length === 1 ? within[0] : undefined;

  return {
    path: relativePath,
    startLine,
    endLine,
    language,
    document,
    ...(single ? { symbol: single.name, symbolKind: single.kind as SymbolKind } : {}),
  };
}

/**
 * Split a source file into declaration-aligned chunks using its syntax tree.
 *
 * Returns `null` when the file has no supported grammar or cannot be parsed, so
 * callers can fall back to plain line-based chunking.
 */
export async function chunkSourceFile(
  relativePath: string,
  content: string,
): Promise<AstChunk[] | null> {
  const info = languageForPath(relativePath);
  if (!info) return null;

  return withParsedFile(relativePath, content, ({ tree, info: parsedInfo }) => {
    const topLevel = tree.rootNode.namedChildren.filter(
      (node): node is Node => node !== null && node.isNamed,
    );
    if (topLevel.length === 0) return null;

    const lines = content.split("\n");
    const { symbols } = extractOutline(tree, parsedInfo, relativePath);
    const chunks: AstChunk[] = [];

    let groupStart = topLevel[0].startPosition.row + 1;
    let groupEnd = Math.max(groupStart, topLevel[0].endPosition.row + 1);

    const flush = (): void => {
      if (groupEnd < groupStart) return;
      if (groupEnd - groupStart + 1 <= MAX_CHUNK_LINES) {
        chunks.push(buildChunk(relativePath, parsedInfo.language, groupStart, groupEnd, lines, symbols));
        return;
      }
      for (let start = groupStart; start <= groupEnd; start += MAX_CHUNK_LINES) {
        const end = Math.min(start + MAX_CHUNK_LINES - 1, groupEnd);
        chunks.push(buildChunk(relativePath, parsedInfo.language, start, end, lines, symbols));
      }
    };

    for (let index = 1; index < topLevel.length; index += 1) {
      const node = topLevel[index];
      const start = node.startPosition.row + 1;
      const end = Math.max(start, node.endPosition.row + 1);

      if (end - groupStart + 1 > TARGET_CHUNK_LINES) {
        flush();
        groupStart = start;
        groupEnd = end;
        continue;
      }
      groupEnd = Math.max(groupEnd, end);
    }
    flush();

    return chunks;
  });
}
