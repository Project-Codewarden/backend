export type SymbolKind =
  | "function"
  | "method"
  | "constructor"
  | "class"
  | "interface"
  | "type"
  | "enum"
  | "variable"
  | "constant"
  | "property"
  | "namespace"
  | "unknown";

export interface AstSymbol {
  name: string;
  kind: SymbolKind;
  path: string;
  /** 1-based, inclusive. */
  startLine: number;
  /** 1-based, inclusive. */
  endLine: number;
  signature: string;
  exported: boolean;
  parent?: string;
}

export interface AstImport {
  source: string;
  line: number;
}

export interface FileOutline {
  path: string;
  language: string;
  supported: boolean;
  symbols: AstSymbol[];
  imports: AstImport[];
}

export interface SymbolMatch extends AstSymbol {}

export interface ReferenceMatch {
  name: string;
  path: string;
  line: number;
  column: number;
  context: string;
  isDefinition: boolean;
}

export interface AstChunk {
  path: string;
  /** 1-based, inclusive. */
  startLine: number;
  /** 1-based, inclusive. */
  endLine: number;
  language: string;
  document: string;
  symbol?: string;
  symbolKind?: SymbolKind;
}
