import type { Node, Tree } from "web-tree-sitter";
import { IDENTIFIER_TYPES, genericKindForNodeType, type LanguageInfo } from "./languages.js";
import type { AstImport, AstSymbol, SymbolKind } from "./types.js";

const MAX_SYMBOLS = 400;
const MAX_NAME_LENGTH = 160;
const MAX_SIGNATURE_LENGTH = 200;
const MAX_IMPORTS = 120;

const IMPORT_CHILD_TYPES = new Set([
  "string",
  "string_literal",
  "interpreted_string_literal",
  "raw_string_literal",
  "system_lib_string",
  "dotted_name",
  "scoped_identifier",
  "qualified_name",
  "alias_qualified_name",
  "identifier",
  "module_name",
  "namespace_identifier",
  "namespace_use_clause",
  "use_list",
  "import_spec",
]);

const EXPORT_MODIFIERS = new Set(["export", "public", "open"]);

function isWrapperType(type: string): boolean {
  return /(declarator|declaration|definition|specifier|item|clause|signature)$/.test(type);
}

/** Find the node that holds a declaration's name, tolerating wrapper nodes. */
function findNameNode(node: Node, depth = 0): Node | null {
  if (IDENTIFIER_TYPES.has(node.type) && node.text.trim()) return node;
  const named = node.childForFieldName("name");
  if (named && named.text.trim()) return named;
  if (depth > 4) return null;

  for (const field of ["declarator", "type", "pattern", "key", "function", "method", "definition", "value", "class", "struct", "trait"]) {
    const child = node.childForFieldName(field);
    if (child) {
      const found = findNameNode(child, depth + 1);
      if (found) return found;
    }
  }

  for (const child of node.namedChildren) {
    if (child && IDENTIFIER_TYPES.has(child.type) && child.text.trim()) return child;
  }

  for (const child of node.namedChildren) {
    if (child && isWrapperType(child.type)) {
      const found = findNameNode(child, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

function isPlausibleName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > MAX_NAME_LENGTH) return false;
  if (trimmed.includes("\n")) return false;
  if (/^["'`]/.test(trimmed)) return false;
  // Reject destructuring patterns and other non-identifier node text.
  if (/[\s{}[\]()=,;]/.test(trimmed)) return false;
  return true;
}

function signatureOf(node: Node, info: LanguageInfo): string {
  const text = node.text;
  let head = text.split("\n")[0] ?? text;

  if (info.braceBlocks) {
    const braceIndex = text.indexOf("{");
    if (braceIndex >= 0) {
      const beforeBrace = text.slice(0, braceIndex);
      if (beforeBrace.split("\n").length <= 3) head = beforeBrace;
    }
  }

  const collapsed = head.replace(/\s+/g, " ").trim();
  return collapsed.length > MAX_SIGNATURE_LENGTH
    ? `${collapsed.slice(0, MAX_SIGNATURE_LENGTH - 1)}…`
    : collapsed;
}

function isExported(node: Node): boolean {
  let current: Node | null = node;
  for (let depth = 0; depth < 4 && current; depth += 1) {
    if (current.type === "export_statement" || current.type === "export_declaration") return true;
    for (const child of current.children) {
      if (child && EXPORT_MODIFIERS.has(child.type)) return true;
    }
    current = current.parent;
  }
  return false;
}

function endLineFor(node: Node): number {
  let end = node.endPosition.row;
  const next = node.nextSibling;
  if (next && /_body$/.test(next.type) && next.startPosition.row === node.endPosition.row + 1) {
    end = next.endPosition.row;
  }
  return end + 1;
}

function refineKind(
  node: Node,
  base: SymbolKind,
  enclosing: AstSymbol | null,
): SymbolKind {
  if (base === "function" && enclosing && (enclosing.kind === "class" || enclosing.kind === "interface")) {
    return "method";
  }

  if (base === "variable") {
    const value = node.childForFieldName("value");
    if (
      value &&
      ["arrow_function", "function_expression", "function", "generator_function", "function_definition"].includes(
        value.type,
      )
    ) {
      return "function";
    }
    const declaration = node.parent;
    for (const child of declaration?.children ?? []) {
      if (child?.type === "const") return "constant";
      if (child?.type === "let" || child?.type === "var") break;
    }
  }

  if (node.type === "type_spec") {
    for (const child of node.namedChildren) {
      if (!child) continue;
      if (child.type === "struct_type") return "class";
      if (child.type === "interface_type") return "interface";
    }
  }

  return base;
}

function shouldIncludeSymbol(kind: SymbolKind, enclosing: AstSymbol | null): boolean {
  if (kind === "variable" || kind === "constant") return enclosing === null;
  if (kind === "function" || kind === "method") {
    return !enclosing || enclosing.kind !== "function";
  }
  return true;
}

function baseKindFor(node: Node, info: LanguageInfo): SymbolKind | null {
  const explicit = info.definitions[node.type];
  if (explicit) return explicit;
  if (info.genericFallback) return genericKindForNodeType(node.type);
  return null;
}

function cleanImport(text: string): string | null {
  let value = text.trim().split("\n")[0]?.trim() ?? "";
  if (!value) return null;
  value = value
    .replace(/^(import|from|use|using|include|require|#include|source)\s+/i, "")
    .replace(/^["'`<]/, "")
    .replace(/["'`>];?$/, "")
    .replace(/;$/, "")
    .trim();
  return value ? value.slice(0, 200) : null;
}

function importSource(node: Node): string | null {
  for (const field of ["source", "path", "module_name", "name"]) {
    const child = node.childForFieldName(field);
    if (child) {
      const cleaned = cleanImport(child.text);
      if (cleaned) return cleaned;
    }
  }
  for (const child of node.namedChildren) {
    if (child && IMPORT_CHILD_TYPES.has(child.type)) {
      const cleaned = cleanImport(child.text);
      if (cleaned) return cleaned;
    }
  }
  return cleanImport(node.text);
}

function dedupeImports(imports: AstImport[]): AstImport[] {
  const seen = new Set<string>();
  const output: AstImport[] = [];
  for (const item of imports) {
    const key = `${item.line}:${item.source}`;
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(item);
    if (output.length >= MAX_IMPORTS) break;
  }
  return output;
}

export interface ExtractedOutline {
  symbols: AstSymbol[];
  imports: AstImport[];
}

export function extractOutline(
  tree: Tree,
  info: LanguageInfo,
  relativePath: string,
): ExtractedOutline {
  const symbols: AstSymbol[] = [];
  const imports: AstImport[] = [];

  const visit = (node: Node, enclosing: AstSymbol | null): void => {
    if (symbols.length >= MAX_SYMBOLS) return;

    const base = baseKindFor(node, info);
    let nextEnclosing = enclosing;

    if (base) {
      const nameNode = findNameNode(node);
      const name = nameNode?.text.trim() ?? "";
      if (isPlausibleName(name)) {
        const kind = refineKind(node, base, enclosing);
        if (shouldIncludeSymbol(kind, enclosing)) {
          const symbol: AstSymbol = {
            name,
            kind,
            path: relativePath,
            startLine: node.startPosition.row + 1,
            endLine: endLineFor(node),
            signature: signatureOf(node, info),
            exported: isExported(node),
            ...(enclosing ? { parent: enclosing.name } : {}),
          };
          symbols.push(symbol);
          nextEnclosing = symbol;
        }
      }
    }

    if (info.imports.includes(node.type)) {
      const source = importSource(node);
      if (source) imports.push({ source, line: node.startPosition.row + 1 });
    }

    for (const child of node.namedChildren) {
      if (child) visit(child, nextEnclosing);
    }
  };

  visit(tree.rootNode, null);
  return { symbols, imports: dedupeImports(imports) };
}

export interface IdentifierOccurrence {
  line: number;
  column: number;
  isDefinition: boolean;
}

function isDefinitionName(node: Node, info: LanguageInfo): boolean {
  let current: Node | null = node;
  for (let depth = 0; depth < 3 && current; depth += 1) {
    const parent: Node | null = current.parent;
    if (!parent) break;
    const base = info.definitions[parent.type] ?? (info.genericFallback ? genericKindForNodeType(parent.type) : null);
    if (base) {
      const nameNode = findNameNode(parent);
      if (
        nameNode &&
        (nameNode.id === node.id ||
          (nameNode.startIndex <= node.startIndex && nameNode.endIndex >= node.endIndex))
      ) {
        return true;
      }
    }
    current = parent;
  }
  return false;
}

export function findIdentifierOccurrences(
  tree: Tree,
  info: LanguageInfo,
  name: string,
): IdentifierOccurrence[] {
  const occurrences: IdentifierOccurrence[] = [];
  const visit = (node: Node): void => {
    if (IDENTIFIER_TYPES.has(node.type) && node.text === name) {
      occurrences.push({
        line: node.startPosition.row + 1,
        column: node.startPosition.column + 1,
        isDefinition: isDefinitionName(node, info),
      });
    }
    for (const child of node.namedChildren) {
      if (child) visit(child);
    }
  };
  visit(tree.rootNode);
  return occurrences;
}
