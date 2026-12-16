/**
 * Extract Jira issue keys from relevant historical GitHub content.
 *
 * The extractor only runs over content from pull requests and commits that the
 * relevance matcher already accepted, so an unrelated PR can never trigger a
 * Jira lookup.
 */

export const DEFAULT_JIRA_PATTERN = "[A-Z][A-Z0-9]+-\\d+";

const DEFAULT_IGNORED_KEYS = new Set([
  "UTF-8", "UTF-16", "UTF-32",
  "ISO-8859-1", "ISO-8859-15",
  "SHA-1", "SHA-256", "SHA-512",
  "MD-5", "HTTP-1", "HTTP-2", "HTTP-3",
  "IPV-4", "IPV-6", "AES-128", "AES-256",
]);

export interface JiraReferenceExtractorOptions {
  pattern?: string;
  ignoredKeys?: Iterable<string>;
}

export class JiraReferenceExtractor {
  private readonly pattern: string;
  private readonly ignored: Set<string>;

  constructor(options: JiraReferenceExtractorOptions = {}) {
    this.pattern = sanitizePattern(options.pattern);
    this.ignored = new Set(
      [...DEFAULT_IGNORED_KEYS, ...((options.ignoredKeys ? [...options.ignoredKeys] : []))].map((key) =>
        key.toUpperCase(),
      ),
    );
  }

  /** Extract unique, normalised Jira issue keys from the supplied texts. */
  extract(texts: Array<string | null | undefined>): string[] {
    const regex = new RegExp(this.pattern, "g");
    const seen = new Set<string>();
    const result: string[] = [];

    for (const text of texts) {
      if (!text) continue;
      for (const match of String(text).matchAll(regex)) {
        const key = (match[0] ?? "").toUpperCase();
        if (!key || seen.has(key) || this.ignored.has(key)) continue;
        seen.add(key);
        result.push(key);
      }
    }
    return result;
  }
}

function sanitizePattern(pattern?: string): string {
  const candidate = (pattern ?? "").trim();
  if (!candidate) return DEFAULT_JIRA_PATTERN;
  try {
    // Validate once; an invalid configured pattern must not break extraction.
    new RegExp(candidate, "g");
    return candidate;
  } catch {
    return DEFAULT_JIRA_PATTERN;
  }
}
