import type { ErrorSignals } from "./types.js";

/**
 * Words that appear in almost every stack trace and therefore add no signal
 * when used as a GitHub search term.
 */
const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "have", "has", "was",
  "were", "been", "being", "will", "would", "could", "should", "cannot", "can",
  "not", "null", "undefined", "none", "true", "false", "error", "errors",
  "exception", "failed", "failure", "fatal", "stack", "trace", "message",
  "type", "code", "line", "file", "module", "function", "object", "value",
  "called", "call", "while", "when", "where", "which", "your", "you", "our",
  "are", "but", "into", "than", "then", "than", "there", "their", "them",
  "at", "in", "on", "of", "to", "is", "an", "as", "by", "be", "or", "it",
  "a", "an", "the", "uncaught", "unhandled", "internal", "unexpected",
  "reading", "property", "properties", "attempt", "attempted", "server",
  "request", "response", "node", "react", "provider", "process",
]);

const FILE_EXTENSIONS =
  "ts|tsx|js|jsx|mjs|cjs|py|go|java|rb|rs|php|cs|c|cc|cpp|h|hpp|kt|kts|swift";
const FILE_PATTERN = new RegExp(
  `([\\w./@\\\\-]+\\.(?:${FILE_EXTENSIONS}))(?::\\d+){0,2}`,
  "gi",
);
const FUNCTION_PATTERN = /\bat\s+(?:async\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*(?:\(|\s|$)/g;
const ERROR_TYPE_PATTERN = /\b([A-Z][A-Za-z0-9]*(?:Error|Exception|Fault|Failure))\b/g;
const CLASS_PATTERN = /\b([A-Z][A-Za-z0-9]{2,})\b/g;
const HTTP_ENDPOINT_PATTERN = /\b(?:GET|POST|PUT|PATCH|DELETE)\s+["'`]?(\/[^\s"'`)]+)/gi;
const API_ENDPOINT_PATTERN = /(?:^|[\s"'(])(\/(?:api|v[0-9]+|graphql)[\w/{}.:-]*)/gi;
const TOKEN_PATTERN = /[A-Za-z_][A-Za-z0-9_]{3,}/g;

function unique(values: string[], limit: number): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const key = value.toLowerCase();
    if (!value || seen.has(key)) continue;
    seen.add(key);
    result.push(value);
    if (result.length >= limit) break;
  }
  return result;
}

function normalizePath(value: string): string {
  return value
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/:\d+(?::\d+)?$/, "")
    .trim();
}

export function basename(filePath: string): string {
  const normalized = filePath.replace(/\\/g, "/");
  return normalized.split("/").pop() ?? normalized;
}

/**
 * Extract the searchable signals from a production error report. The function
 * never throws; unknown input simply yields empty collections.
 */
export function extractErrorSignals(errorReport: string): ErrorSignals {
  const raw = String(errorReport ?? "");
  const lines = raw.split("\n");
  const firstMeaningful = lines.find((line) => line.trim() !== "")?.trim() ?? "";

  const errorTypeMatch = /^([A-Z][A-Za-z0-9]*(?:Error|Exception|Fault|Failure))\b/.exec(firstMeaningful)
    ?? /\b([A-Z][A-Za-z0-9]*(?:Error|Exception|Fault|Failure))\b/.exec(raw);
  const errorType = errorTypeMatch?.[1] ?? null;

  const message = firstMeaningful
    .replace(/^([A-Z][A-Za-z0-9]*(?:Error|Exception|Fault|Failure)):\s*/, "")
    .slice(0, 500);

  const stackLines = lines.filter((line) =>
    /^\s+at\s|^\s*File\s+".*",\s+line\s+\d+|^\s*Caused by:|^\s*from\s+\S+\s+import/.test(line),
  );
  const stackTrace = stackLines.length > 0 ? stackLines.join("\n").slice(0, 4000) : null;

  const filePaths = unique(
    [...raw.matchAll(FILE_PATTERN)].map((match) => normalizePath(match[1] ?? "")).filter(Boolean),
    12,
  );
  const fileBasenames = unique(filePaths.map(basename), 12);

  const functionNames = unique(
    [...raw.matchAll(FUNCTION_PATTERN)]
      .map((match) => match[1] ?? "")
      .filter((name) => name && !STOPWORDS.has(name.toLowerCase()))
      .map((name) => name.replace(/^Object\./, ""))
      .filter((name) => !new RegExp(`\\.(?:${FILE_EXTENSIONS})$`, "i").test(name)),
    10,
  );

  const classNames = unique(
    [...raw.matchAll(CLASS_PATTERN)]
      .map((match) => match[1] ?? "")
      .filter((name) => name.length >= 3 && !STOPWORDS.has(name.toLowerCase())),
    10,
  );

  const endpoints = unique(
    [
      ...[...raw.matchAll(HTTP_ENDPOINT_PATTERN)].map((match) => match[1] ?? ""),
      ...[...raw.matchAll(API_ENDPOINT_PATTERN)].map((match) => match[1] ?? ""),
    ].filter(Boolean),
    8,
  );

  const modules = unique(
    filePaths
      .map((filePath) => filePath.split("/").slice(-2, -1)[0] ?? "")
      .filter((segment) => segment && !STOPWORDS.has(segment.toLowerCase())),
    8,
  );

  const keywords = unique(
    [...raw.matchAll(TOKEN_PATTERN)]
      .map((match) => match[0])
      .filter((token) => token.length >= 4 && !STOPWORDS.has(token.toLowerCase()) && !/^\d+$/.test(token)),
    16,
  );

  if (errorType) keywords.unshift(errorType);

  return {
    raw,
    errorType,
    message,
    stackTrace,
    filePaths,
    fileBasenames,
    functionNames,
    classNames,
    endpoints,
    modules,
    keywords: unique(keywords, 16),
  };
}

/** Distinctive tokens used for relevance scoring (longer, non-trivial words). */
export function distinctiveTokens(signals: ErrorSignals, limit = 8): string[] {
  return unique(
    signals.keywords.filter((token) => token.length >= 5 && !STOPWORDS.has(token.toLowerCase())),
    limit,
  );
}
