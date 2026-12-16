import path from "node:path";
import type { SymbolKind } from "./types.js";

export interface LanguageInfo {
  /** Name of the prebuilt tree-sitter grammar wasm (without the `tree-sitter-` prefix). */
  grammar: string;
  /** Human-readable language name. */
  language: string;
  extensions: string[];
  /** Maps tree-sitter node types to the kind of symbol they declare. */
  definitions: Record<string, SymbolKind>;
  /** Node types that represent an import/include statement. */
  imports: string[];
  /** True when the language delimits blocks with `{ ... }` rather than indentation. */
  braceBlocks: boolean;
  /** When set, node types matching this heuristic are treated as declarations. */
  genericFallback: boolean;
}

/** Identifier-like node types used when searching for symbol definitions and references. */
export const IDENTIFIER_TYPES = new Set([
  "identifier",
  "type_identifier",
  "field_identifier",
  "property_identifier",
  "shorthand_property_identifier",
  "shorthand_property_identifier_pattern",
  "private_property_identifier",
  "simple_identifier",
  "namespace_identifier",
  "statement_identifier",
  "constant",
  "variable_name",
  "name",
  "package_identifier",
]);

const JS_DEFINITIONS: Record<string, SymbolKind> = {
  function_declaration: "function",
  generator_function_declaration: "function",
  function_signature: "function",
  class_declaration: "class",
  abstract_class_declaration: "class",
  class: "class",
  interface_declaration: "interface",
  type_alias_declaration: "type",
  enum_declaration: "enum",
  method_definition: "method",
  method_signature: "method",
  abstract_method_signature: "method",
  property_signature: "property",
  public_field_definition: "property",
  variable_declarator: "variable",
  namespace_declaration: "namespace",
  module: "namespace",
  internal_module: "namespace",
};

const LANGUAGES: LanguageInfo[] = [
  {
    grammar: "javascript",
    language: "JavaScript",
    extensions: [".js", ".mjs", ".cjs", ".jsx"],
    definitions: JS_DEFINITIONS,
    imports: ["import_statement"],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "typescript",
    language: "TypeScript",
    extensions: [".ts", ".mts", ".cts"],
    definitions: JS_DEFINITIONS,
    imports: ["import_statement"],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "tsx",
    language: "TSX",
    extensions: [".tsx"],
    definitions: JS_DEFINITIONS,
    imports: ["import_statement"],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "python",
    language: "Python",
    extensions: [".py", ".pyi"],
    definitions: {
      function_definition: "function",
      class_definition: "class",
    },
    imports: ["import_statement", "import_from_statement"],
    braceBlocks: false,
    genericFallback: false,
  },
  {
    grammar: "go",
    language: "Go",
    extensions: [".go"],
    definitions: {
      function_declaration: "function",
      method_declaration: "method",
      type_spec: "type",
      var_spec: "variable",
      const_spec: "constant",
    },
    imports: ["import_spec"],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "java",
    language: "Java",
    extensions: [".java"],
    definitions: {
      class_declaration: "class",
      interface_declaration: "interface",
      enum_declaration: "enum",
      record_declaration: "class",
      annotation_type_declaration: "interface",
      method_declaration: "method",
      constructor_declaration: "constructor",
      compact_constructor_declaration: "constructor",
    },
    imports: ["import_declaration"],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "ruby",
    language: "Ruby",
    extensions: [".rb", ".rake", ".gemspec"],
    definitions: {
      method: "method",
      singleton_method: "method",
      class: "class",
      module: "namespace",
    },
    imports: [],
    braceBlocks: false,
    genericFallback: false,
  },
  {
    grammar: "rust",
    language: "Rust",
    extensions: [".rs"],
    definitions: {
      function_item: "function",
      struct_item: "class",
      enum_item: "enum",
      trait_item: "interface",
      impl_item: "class",
      type_item: "type",
      const_item: "constant",
      static_item: "variable",
      mod_item: "namespace",
      union_item: "class",
      macro_definition: "function",
    },
    imports: ["use_declaration"],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "c_sharp",
    language: "C#",
    extensions: [".cs"],
    definitions: {
      class_declaration: "class",
      interface_declaration: "interface",
      struct_declaration: "class",
      enum_declaration: "enum",
      record_declaration: "class",
      method_declaration: "method",
      constructor_declaration: "constructor",
      property_declaration: "property",
      namespace_declaration: "namespace",
      delegate_declaration: "type",
      event_declaration: "property",
    },
    imports: ["using_directive"],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "cpp",
    language: "C++",
    extensions: [".cpp", ".cc", ".cxx", ".hpp", ".hh", ".hxx", ".c++", ".h++"],
    definitions: {
      function_definition: "function",
      class_specifier: "class",
      struct_specifier: "class",
      union_specifier: "class",
      enum_specifier: "enum",
      namespace_definition: "namespace",
      type_definition: "type",
      alias_declaration: "type",
    },
    imports: ["preproc_include"],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "c",
    language: "C",
    extensions: [".c", ".h"],
    definitions: {
      function_definition: "function",
      struct_specifier: "class",
      union_specifier: "class",
      enum_specifier: "enum",
      type_definition: "type",
    },
    imports: ["preproc_include"],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "php",
    language: "PHP",
    extensions: [".php"],
    definitions: {
      function_definition: "function",
      method_declaration: "method",
      class_declaration: "class",
      interface_declaration: "interface",
      trait_declaration: "class",
      enum_declaration: "enum",
      namespace_definition: "namespace",
      const_declaration: "constant",
    },
    imports: ["namespace_use_declaration"],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "kotlin",
    language: "Kotlin",
    extensions: [".kt", ".kts"],
    definitions: {
      function_declaration: "function",
      class_declaration: "class",
      object_declaration: "class",
      property_declaration: "property",
      type_alias: "type",
    },
    imports: ["import_header"],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "swift",
    language: "Swift",
    extensions: [".swift"],
    definitions: {
      function_declaration: "function",
      class_declaration: "class",
      struct_declaration: "class",
      enum_declaration: "enum",
      protocol_declaration: "interface",
      extension_declaration: "class",
      typealias_declaration: "type",
    },
    imports: ["import_declaration"],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "scala",
    language: "Scala",
    extensions: [".scala", ".sc"],
    definitions: {
      function_definition: "function",
      class_definition: "class",
      object_definition: "class",
      trait_definition: "interface",
      type_definition: "type",
    },
    imports: ["import_declaration"],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "bash",
    language: "Bash",
    extensions: [".sh", ".bash"],
    definitions: {
      function_definition: "function",
    },
    imports: [],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "lua",
    language: "Lua",
    extensions: [".lua"],
    definitions: {
      function_declaration: "function",
      function_definition: "function",
      local_function_definition_statement: "function",
    },
    imports: [],
    braceBlocks: false,
    genericFallback: false,
  },
  {
    grammar: "dart",
    language: "Dart",
    extensions: [".dart"],
    definitions: {
      class_definition: "class",
      mixin_definition: "class",
      enum_declaration: "enum",
      extension_declaration: "class",
      function_signature: "function",
      method_signature: "method",
      constructor_signature: "constructor",
      getter_signature: "method",
      setter_signature: "method",
    },
    imports: ["import_or_export"],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "zig",
    language: "Zig",
    extensions: [".zig"],
    definitions: {
      function_declaration: "function",
      test_declaration: "function",
    },
    imports: ["builtin_function"],
    braceBlocks: true,
    genericFallback: true,
  },
  {
    grammar: "solidity",
    language: "Solidity",
    extensions: [".sol"],
    definitions: {
      contract_declaration: "class",
      interface_declaration: "interface",
      library_declaration: "class",
      function_definition: "function",
      constructor_definition: "constructor",
      struct_declaration: "class",
      enum_declaration: "enum",
      event_definition: "property",
      modifier_definition: "function",
    },
    imports: ["import_directive"],
    braceBlocks: true,
    genericFallback: true,
  },
  {
    grammar: "elixir",
    language: "Elixir",
    extensions: [".ex", ".exs"],
    definitions: {},
    imports: [],
    braceBlocks: false,
    genericFallback: true,
  },
  {
    grammar: "vue",
    language: "Vue",
    extensions: [".vue"],
    definitions: {},
    imports: [],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "json",
    language: "JSON",
    extensions: [".json"],
    definitions: {},
    imports: [],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "css",
    language: "CSS",
    extensions: [".css"],
    definitions: {},
    imports: [],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "html",
    language: "HTML",
    extensions: [".html", ".htm"],
    definitions: {},
    imports: [],
    braceBlocks: true,
    genericFallback: false,
  },
  {
    grammar: "toml",
    language: "TOML",
    extensions: [".toml"],
    definitions: {},
    imports: [],
    braceBlocks: false,
    genericFallback: false,
  },
];

const BY_EXTENSION = new Map<string, LanguageInfo>();
for (const info of LANGUAGES) {
  for (const extension of info.extensions) BY_EXTENSION.set(extension, info);
}

export function languageForPath(filePath: string): LanguageInfo | null {
  return BY_EXTENSION.get(path.extname(filePath).toLowerCase()) ?? null;
}

export function grammarNameForPath(filePath: string): string | null {
  return languageForPath(filePath)?.grammar ?? null;
}

/**
 * Best-effort kind classification for grammars without an explicit definition
 * map. Only used when `LanguageInfo.genericFallback` is enabled.
 */
export function genericKindForNodeType(nodeType: string): SymbolKind | null {
  if (!/(declaration|definition|item|specifier)$/.test(nodeType)) return null;
  if (/(function|method|operator|procedure|modifier|event)/.test(nodeType)) return "function";
  if (/(interface|trait|protocol)/.test(nodeType)) return "interface";
  if (/(enum)/.test(nodeType)) return "enum";
  if (/(module|namespace)/.test(nodeType)) return "namespace";
  if (/(class|struct|contract|object|library|mixin)/.test(nodeType)) return "class";
  if (/(type|alias)/.test(nodeType)) return "type";
  if (/(const)/.test(nodeType)) return "constant";
  if (/(var|field|property|param)/.test(nodeType)) return "variable";
  return null;
}
