import { HttpError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { githubRequest, getRepoApiToken } from "../github-app.service.js";
import { basename, distinctiveTokens } from "./signals.js";
import type {
  ErrorSignals,
  GitHubPullRequestFile,
  RawCommitCandidate,
  RawHistoricalData,
  RawPullRequestCandidate,
} from "./types.js";

/** Minimal request contract so tests can inject a fake GitHub API. */
export type GitHubRequester = <T>(
  path: string,
  options?: { accept?: string },
) => Promise<T>;

export interface GithubHistoryOptions {
  owner: string;
  repo: string;
  installationId?: number;
  windowDays?: number;
  maxPullRequests?: number;
  maxCommits?: number;
  now?: () => Date;
}

export interface CreateGithubHistoryInput {
  owner: string;
  repo: string;
  installationId?: number;
  requester?: GitHubRequester;
}

interface SearchIssuesResponse {
  total_count: number;
  items: {
    number: number;
    title: string;
    body: string | null;
    html_url: string;
    state: string;
    score?: number;
    updated_at?: string;
    labels: { name?: string }[];
    user?: { login?: string } | null;
    pull_request?: unknown;
  }[];
}

interface SearchCommitsResponse {
  total_count: number;
  items: {
    sha: string;
    html_url: string;
    score?: number;
    commit: {
      message: string;
      author?: { name?: string; date?: string } | null;
    };
  }[];
}

interface PullRequestDetail {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state: string;
  merged: boolean;
  merged_at: string | null;
  updated_at: string | null;
  user?: { login?: string } | null;
  labels: { name?: string }[];
}

interface PullRequestCommit {
  sha: string;
  html_url: string;
  commit: { message: string; author?: { name?: string; date?: string } | null };
}

interface PullRequestReview {
  body: string | null;
  state: string;
  user?: { login?: string } | null;
  submitted_at?: string;
}

const SEARCH_PER_PAGE = 10;
const MAX_PAGES = 2;

function isoDaysAgo(days: number, now: Date): string {
  const date = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  return date.toISOString().slice(0, 10);
}

function withPaging(path: string, page: number, perPage: number): string {
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}per_page=${perPage}&page=${page}`;
}

function dedupeQueries(queries: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const query of queries) {
    const trimmed = query.replace(/\s+/g, " ").trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * Read-only GitHub history client. All calls are cached per instance so a
 * single investigation never repeats the same request.
 */
export class GithubHistoryService {
  private readonly cache = new Map<string, Promise<unknown>>();
  private readonly owner: string;
  private readonly repo: string;
  private readonly now: () => Date;

  constructor(
    private readonly requester: GitHubRequester,
    options: { owner: string; repo: string; now?: () => Date },
  ) {
    this.owner = options.owner;
    this.repo = options.repo;
    this.now = options.now ?? (() => new Date());
  }

  private repoQualifier(): string {
    return `repo:${this.owner}/${this.repo}`;
  }

  private cached<T>(path: string, accept?: string): Promise<T> {
    const key = `${accept ?? ""}:${path}`;
    const existing = this.cache.get(key);
    if (existing) return existing as Promise<T>;
    const promise = this.requester<T>(path, accept ? { accept } : undefined);
    this.cache.set(key, promise);
    return promise;
  }

  async searchPullRequests(query: string, perPage = SEARCH_PER_PAGE): Promise<SearchIssuesResponse["items"]> {
    const full = `${this.repoQualifier()} is:pr ${query}`.trim();
    const path = `/search/issues?q=${encodeURIComponent(full)}&per_page=${perPage}`;
    const response = await this.cached<SearchIssuesResponse>(path);
    return (response.items ?? []).filter((item) => Boolean(item.pull_request));
  }

  async searchCommits(query: string, perPage = SEARCH_PER_PAGE): Promise<SearchCommitsResponse["items"]> {
    const full = `${this.repoQualifier()} ${query}`.trim();
    const path = `/search/commits?q=${encodeURIComponent(full)}&per_page=${perPage}`;
    const response = await this.cached<SearchCommitsResponse>(path, "application/vnd.github+json");
    return response.items ?? [];
  }

  async getPullRequest(number: number): Promise<PullRequestDetail> {
    return this.cached<PullRequestDetail>(`/repos/${this.owner}/${this.repo}/pulls/${number}`);
  }

  async getPullRequestFiles(number: number): Promise<GitHubPullRequestFile[]> {
    const files: GitHubPullRequestFile[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const batch = await this.cached<GitHubPullRequestFile[]>(
        withPaging(`/repos/${this.owner}/${this.repo}/pulls/${number}/files`, page, 100),
      );
      files.push(...(batch ?? []));
      if (!batch || batch.length < 100) break;
    }
    return files;
  }

  async getPullRequestCommits(number: number): Promise<PullRequestCommit[]> {
    const commits: PullRequestCommit[] = [];
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const batch = await this.cached<PullRequestCommit[]>(
        withPaging(`/repos/${this.owner}/${this.repo}/pulls/${number}/commits`, page, 100),
      );
      commits.push(...(batch ?? []));
      if (!batch || batch.length < 100) break;
    }
    return commits;
  }

  async getPullRequestReviews(number: number): Promise<PullRequestReview[]> {
    return this.cached<PullRequestReview[]>(
      withPaging(`/repos/${this.owner}/${this.repo}/pulls/${number}/reviews`, 1, 100),
    );
  }

  /** Build the bounded list of search terms for this error. */
  buildQueries(signals: ErrorSignals): string[] {
    const queries: string[] = [];
    const tokens = distinctiveTokens(signals, 4);
    if (tokens.length > 0) queries.push(tokens.slice(0, 3).join(" "));
    if (signals.errorType) queries.push(signals.errorType);
    if (signals.functionNames[0]) queries.push(signals.functionNames[0]);
    if (signals.functionNames[1]) queries.push(signals.functionNames[1]);
    if (signals.fileBasenames[0]) queries.push(`"${basename(signals.fileBasenames[0])}"`);
    if (signals.fileBasenames[1]) queries.push(`"${basename(signals.fileBasenames[1])}"`);
    if (signals.endpoints[0]) queries.push(`"${signals.endpoints[0]}"`);
    if (queries.length === 0 && signals.message) {
      queries.push(signals.message.split(/\s+/).slice(0, 4).join(" "));
    }
    return dedupeQueries(queries).slice(0, 5);
  }

  /**
   * Search the repository for historical pull requests and commits related to
   * the current error and return the top candidates enriched with files,
   * commits and (when concentrated enough) review comments.
   */
  async collect(
    signals: ErrorSignals,
    options: { windowDays?: number; maxPullRequests?: number; maxCommits?: number } = {},
  ): Promise<RawHistoricalData> {
    const windowDays = options.windowDays ?? 365;
    const maxPullRequests = options.maxPullRequests ?? 5;
    const maxCommits = options.maxCommits ?? 5;
    const since = isoDaysAgo(windowDays, this.now());
    const queries = this.buildQueries(signals);

    if (queries.length === 0) {
      return { pullRequests: [], commits: [], queries: [] };
    }

    const prByNumber = new Map<number, SearchIssuesResponse["items"][number]>();
    const commitBySha = new Map<string, SearchCommitsResponse["items"][number]>();

    for (const query of queries) {
      const prQuery = `created:>=${since} ${query}`;
      const commitQuery = `committer-date:>=${since} ${query}`;
      const [issues, commits] = await Promise.all([
        this.searchPullRequests(prQuery).catch((error) => {
          logger.warn("github history: pull request search failed", {
            query,
            error: error instanceof Error ? error.message : String(error),
          });
          return [] as SearchIssuesResponse["items"];
        }),
        this.searchCommits(commitQuery).catch((error) => {
          logger.warn("github history: commit search failed", {
            query,
            error: error instanceof Error ? error.message : String(error),
          });
          return [] as SearchCommitsResponse["items"];
        }),
      ]);
      for (const item of issues) prByNumber.set(item.number, item);
      for (const item of commits) commitBySha.set(item.sha, item);
    }

    const rankedPullRequests = [...prByNumber.values()]
      .sort((left, right) => (right.score ?? 0) - (left.score ?? 0))
      .slice(0, maxPullRequests);

    const pullRequests: RawPullRequestCandidate[] = [];
    for (const item of rankedPullRequests) {
      const enriched = await this.enrichPullRequest(item).catch((error) => {
        logger.warn("github history: could not enrich pull request", {
          number: item.number,
          error: error instanceof Error ? error.message : String(error),
        });
        return null;
      });
      if (enriched) pullRequests.push(enriched);
    }

    const commits: RawCommitCandidate[] = [...commitBySha.values()]
      .sort((left, right) => (right.score ?? 0) - (left.score ?? 0))
      .slice(0, maxCommits)
      .map((item) => ({
        sha: item.sha,
        message: truncate(item.commit?.message ?? "", 1500),
        url: item.html_url,
        author: item.commit?.author?.name ?? null,
        committedAt: item.commit?.author?.date ?? null,
        searchScore: item.score ?? 0,
      }));

    return { pullRequests, commits, queries };
  }

  private async enrichPullRequest(item: SearchIssuesResponse["items"][number]): Promise<RawPullRequestCandidate> {
    const [detail, files, commits, reviews] = await Promise.all([
      this.getPullRequest(item.number).catch(() => null),
      this.getPullRequestFiles(item.number).catch(() => [] as GitHubPullRequestFile[]),
      this.getPullRequestCommits(item.number).catch(() => [] as PullRequestCommit[]),
      this.getPullRequestReviews(item.number).catch(() => [] as PullRequestReview[]),
    ]);

    const labels = (detail?.labels ?? item.labels ?? [])
      .map((label) => label?.name ?? "")
      .filter(Boolean);

    return {
      number: item.number,
      title: detail?.title ?? item.title,
      body: truncate(detail?.body ?? item.body ?? "", 2000),
      url: detail?.html_url ?? item.html_url,
      state: detail?.state ?? item.state,
      merged: Boolean(detail?.merged ?? detail?.merged_at),
      mergedAt: detail?.merged_at ?? null,
      updatedAt: detail?.updated_at ?? item.updated_at ?? null,
      author: detail?.user?.login ?? item.user?.login ?? null,
      labels,
      files: (files ?? []).slice(0, 30).map((file) => ({
        filename: file.filename,
        status: file.status,
        additions: file.additions ?? 0,
        deletions: file.deletions ?? 0,
        ...(file.patch ? { patch: truncate(file.patch, 1500) } : {}),
      })),
      commitMessages: (commits ?? [])
        .slice(0, 15)
        .map((commit) => truncate(commit.commit?.message ?? "", 500))
        .filter(Boolean),
      reviewComments: (reviews ?? [])
        .slice(0, 5)
        .map((review) => truncate(review.body ?? "", 400))
        .filter(Boolean),
      searchScore: item.score ?? 0,
    };
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryable(error: unknown): boolean {
  if (!(error instanceof HttpError)) return false;
  if (error.status === 429 || error.status >= 500) return true;
  return error.status === 403 && /rate limit/i.test(error.message);
}

/**
 * Wrap the shared GitHub request helper with a small, bounded retry policy so
 * transient GitHub failures never abort the investigation.
 */
export function createGitHubRequester(token?: string): GitHubRequester {
  return async <T>(path: string, options?: { accept?: string }): Promise<T> => {
    let lastError: unknown;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        return await githubRequest<T>(path, {
          ...(token ? { token } : {}),
          ...(options?.accept ? { accept: options.accept } : {}),
        });
      } catch (error) {
        lastError = error;
        if (!isRetryable(error) || attempt === 3) throw error;
        await sleep(500 * attempt * attempt);
      }
    }
    throw lastError;
  };
}

export async function createGithubHistoryService(
  input: CreateGithubHistoryInput,
): Promise<GithubHistoryService> {
  const requester =
    input.requester ??
    createGitHubRequester(await getRepoApiToken(input.owner, input.repo, input.installationId));
  return new GithubHistoryService(requester, { owner: input.owner, repo: input.repo });
}
