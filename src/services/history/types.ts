/**
 * Types shared by the historical GitHub investigation pipeline.
 *
 * The pipeline is intentionally read-only: it turns an error report into a
 * small, bounded bundle of engineering context (past pull requests, commits
 * and optional Jira tickets) that is handed to the existing diagnosis agent as
 * supporting evidence.
 */

/** Signals extracted from a raw production error report. */
export interface ErrorSignals {
  raw: string;
  errorType: string | null;
  message: string;
  stackTrace: string | null;
  filePaths: string[];
  fileBasenames: string[];
  functionNames: string[];
  classNames: string[];
  endpoints: string[];
  modules: string[];
  keywords: string[];
}

export interface GitHubPullRequestFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

/** A pull request candidate enriched with files, commits and reviews. */
export interface RawPullRequestCandidate {
  number: number;
  title: string;
  body: string;
  url: string;
  state: string;
  merged: boolean;
  mergedAt: string | null;
  updatedAt: string | null;
  author: string | null;
  labels: string[];
  files: GitHubPullRequestFile[];
  commitMessages: string[];
  reviewComments: string[];
  searchScore: number;
}

/** A commit candidate discovered through the GitHub commit search API. */
export interface RawCommitCandidate {
  sha: string;
  message: string;
  url: string;
  author: string | null;
  committedAt: string | null;
  searchScore: number;
}

export interface RawHistoricalData {
  pullRequests: RawPullRequestCandidate[];
  commits: RawCommitCandidate[];
  queries: string[];
}

export interface HistoricalPullRequestMatch {
  number: number;
  title: string;
  url: string;
  author: string | null;
  mergedAt: string | null;
  score: number;
  relevance: "high" | "medium" | "low";
  reason: string;
  isBugFix: boolean;
  description: string;
  changedFiles: string[];
  patchExcerpts: { path: string; patch: string }[];
  commitMessages: string[];
  reviewComments: string[];
  jiraReferences: string[];
}

export interface HistoricalCommitMatch {
  sha: string;
  message: string;
  url: string;
  author: string | null;
  committedAt: string | null;
  score: number;
  relevance: "high" | "medium" | "low";
  reason: string;
  isBugFix: boolean;
  jiraReferences: string[];
}

export interface HistoricalEvidence {
  available: boolean;
  reason?: string;
  pullRequests: HistoricalPullRequestMatch[];
  commits: HistoricalCommitMatch[];
  queries: string[];
}

export interface JiraTicketContext {
  key: string;
  url: string;
  summary: string;
  description: string;
  issueType: string;
  status: string;
  acceptanceCriteria: string | null;
  comments: string[];
  linkedIssues: string[];
}

export interface JiraRetrievalResult {
  configured: boolean;
  tickets: JiraTicketContext[];
  errors: { key: string; reason: string }[];
}

/** The final bundle attached to the diagnosis prompt. */
export interface HistoricalContext {
  enabled: boolean;
  errorSignals: ErrorSignals;
  github: HistoricalEvidence;
  jiraReferences: string[];
  jira: JiraRetrievalResult;
  /** Prompt-ready text. Empty when nothing was found or the feature is off. */
  text: string;
}
