import { basename, distinctiveTokens } from "./signals.js";
import type {
  ErrorSignals,
  HistoricalCommitMatch,
  HistoricalEvidence,
  HistoricalPullRequestMatch,
  RawCommitCandidate,
  RawHistoricalData,
  RawPullRequestCandidate,
} from "./types.js";

const BUGFIX_PATTERN = /\b(fix|fixes|fixed|bug|bugs|hotfix|patch|regression|resolve|resolves|resolved|issue)\b/i;

export interface MatcherOptions {
  minScore?: number;
  maxPullRequests?: number;
  maxCommits?: number;
}

interface ScoreResult {
  score: number;
  strong: boolean;
  reasons: string[];
  isBugFix: boolean;
}

function lowerWords(values: string[]): string[] {
  return values.map((value) => value.toLowerCase()).filter(Boolean);
}

function countMatches(haystack: string, needles: string[]): number {
  let count = 0;
  for (const needle of needles) {
    if (needle && haystack.includes(needle)) count += 1;
  }
  return count;
}

function relevanceFor(score: number): HistoricalPullRequestMatch["relevance"] {
  if (score >= 8) return "high";
  if (score >= 5) return "medium";
  return "low";
}

/**
 * Score a pull request against the current error. A candidate is only "strong"
 * when it shares a concrete signal with the error (file, function, or error
 * type plus a distinctive token) so a shared generic keyword is never enough.
 */
export function scorePullRequest(candidate: RawPullRequestCandidate, signals: ErrorSignals): ScoreResult {
  const reasons: string[] = [];
  let score = 0;
  let strong = false;

  const text = lowerWords([
    candidate.title,
    candidate.body,
    ...candidate.commitMessages,
    ...candidate.reviewComments,
  ]).join("\n");
  const patchText = lowerWords(candidate.files.map((file) => file.patch ?? "")).join("\n");

  const errorType = signals.errorType?.toLowerCase() ?? "";
  const tokens = lowerWords(distinctiveTokens(signals, 8));
  const functionNames = lowerWords(signals.functionNames);
  const signalFiles = new Set([
    ...lowerWords(signals.filePaths),
    ...lowerWords(signals.fileBasenames),
  ]);

  const errorTypeHit = Boolean(errorType) && text.includes(errorType);
  if (errorTypeHit) {
    score += 2;
    reasons.push(`mentions the error type ${signals.errorType}`);
  }

  const tokenHits = countMatches(text, tokens);
  if (tokenHits > 0) {
    score += Math.min(3, tokenHits);
    reasons.push(`shares ${tokenHits} distinctive error keyword${tokenHits === 1 ? "" : "s"}`);
    if (errorTypeHit && tokenHits >= 1) strong = true;
  }

  const matchedFiles: string[] = [];
  for (const file of candidate.files) {
    const candidatePath = file.filename.toLowerCase();
    const candidateBase = basename(candidatePath);
    if (signalFiles.has(candidatePath) || signalFiles.has(candidateBase)) {
      matchedFiles.push(file.filename);
    }
  }
  if (matchedFiles.length > 0) {
    score += Math.min(8, matchedFiles.length * 4);
    strong = true;
    reasons.push(`touches previously affected file(s): ${matchedFiles.slice(0, 3).join(", ")}`);
  }

  const functionHits = functionNames.filter(
    (name) => name && (text.includes(name.toLowerCase()) || patchText.includes(name.toLowerCase())),
  );
  if (functionHits.length > 0) {
    score += Math.min(6, functionHits.length * 3);
    strong = true;
    reasons.push(`references related function(s): ${functionHits.slice(0, 3).join(", ")}`);
  }

  if (errorType && patchText.includes(errorType)) {
    score += 1;
    reasons.push("historical patch touches code using the same error type");
  }

  const patchTokenHits = countMatches(patchText, tokens);
  if (patchTokenHits > 0) {
    score += Math.min(2, patchTokenHits);
    reasons.push("historical patch contains matching error keywords");
  }

  const isBugFix = BUGFIX_PATTERN.test([candidate.title, candidate.body, ...candidate.commitMessages].join("\n"));
  if (isBugFix) {
    score += 1;
    reasons.push("appears to be a bug fix");
  }

  if (candidate.labels.some((label) => /^(bug|regression|hotfix|fix)$/i.test(label))) {
    score += 1;
    reasons.push("labelled as a bug fix");
  }

  if (candidate.merged) score += 0.5;

  if (candidate.updatedAt) {
    const ageDays = (Date.now() - Date.parse(candidate.updatedAt)) / (24 * 60 * 60 * 1000);
    if (Number.isFinite(ageDays)) {
      if (ageDays <= 90) score += 1;
      else if (ageDays <= 365) score += 0.5;
    }
  }

  return { score, strong, reasons, isBugFix };
}

export function scoreCommit(candidate: RawCommitCandidate, signals: ErrorSignals): ScoreResult {
  const reasons: string[] = [];
  let score = 0;
  let strong = false;

  const text = candidate.message.toLowerCase();
  const errorType = signals.errorType?.toLowerCase() ?? "";
  const tokens = lowerWords(distinctiveTokens(signals, 8));
  const functionNames = lowerWords(signals.functionNames);
  const files = lowerWords([
    ...signals.filePaths,
    ...signals.fileBasenames,
  ]);

  const errorTypeHit = Boolean(errorType) && text.includes(errorType);
  if (errorTypeHit) {
    score += 2;
    reasons.push(`mentions the error type ${signals.errorType}`);
  }

  const tokenHits = countMatches(text, tokens);
  if (tokenHits > 0) {
    score += Math.min(3, tokenHits);
    reasons.push(`shares ${tokenHits} distinctive error keyword${tokenHits === 1 ? "" : "s"}`);
    if (errorTypeHit) strong = true;
  }

  const fileHits = files.filter((file) => file && text.includes(file));
  if (fileHits.length > 0) {
    score += Math.min(6, fileHits.length * 4);
    strong = true;
    reasons.push(`mentions affected file(s): ${fileHits.slice(0, 3).join(", ")}`);
  }

  const functionHits = functionNames.filter((name) => name && text.includes(name.toLowerCase()));
  if (functionHits.length > 0) {
    score += Math.min(6, functionHits.length * 3);
    strong = true;
    reasons.push(`mentions related function(s): ${functionHits.slice(0, 3).join(", ")}`);
  }

  const isBugFix = BUGFIX_PATTERN.test(candidate.message);
  if (isBugFix) {
    score += 1;
    reasons.push("message describes a fix");
  }

  if (candidate.committedAt) {
    const ageDays = (Date.now() - Date.parse(candidate.committedAt)) / (24 * 60 * 60 * 1000);
    if (Number.isFinite(ageDays)) {
      if (ageDays <= 90) score += 1;
      else if (ageDays <= 365) score += 0.5;
    }
  }

  return { score, strong, reasons, isBugFix };
}

function patchExcerpts(candidate: RawPullRequestCandidate): { path: string; patch: string }[] {
  return candidate.files
    .filter((file) => Boolean(file.patch))
    .slice(0, 5)
    .map((file) => ({ path: file.filename, patch: file.patch ?? "" }));
}

/**
 * Rank the raw history and keep only genuinely related candidates.
 */
export function matchHistory(
  signals: ErrorSignals,
  raw: RawHistoricalData,
  options: MatcherOptions = {},
): HistoricalEvidence {
  const minScore = options.minScore ?? 3;
  const maxPullRequests = options.maxPullRequests ?? 5;
  const maxCommits = options.maxCommits ?? 5;

  const pullRequests: HistoricalPullRequestMatch[] = [];
  for (const candidate of raw.pullRequests) {
    const scored = scorePullRequest(candidate, signals);
    if (!scored.strong || scored.score < minScore) continue;
    pullRequests.push({
      number: candidate.number,
      title: candidate.title,
      url: candidate.url,
      author: candidate.author,
      mergedAt: candidate.mergedAt,
      score: Math.round(scored.score * 100) / 100,
      relevance: relevanceFor(scored.score),
      reason: scored.reasons.join("; ") || "related historical change",
      isBugFix: scored.isBugFix,
      description: candidate.body,
      changedFiles: candidate.files.map((file) => file.filename),
      patchExcerpts: patchExcerpts(candidate),
      commitMessages: candidate.commitMessages,
      reviewComments: candidate.reviewComments,
      jiraReferences: [],
    });
  }

  const commits: HistoricalCommitMatch[] = [];
  for (const candidate of raw.commits) {
    const scored = scoreCommit(candidate, signals);
    if (!scored.strong || scored.score < minScore) continue;
    commits.push({
      sha: candidate.sha,
      message: candidate.message,
      url: candidate.url,
      author: candidate.author,
      committedAt: candidate.committedAt,
      score: Math.round(scored.score * 100) / 100,
      relevance: relevanceFor(scored.score),
      reason: scored.reasons.join("; ") || "related historical change",
      isBugFix: scored.isBugFix,
      jiraReferences: [],
    });
  }

  pullRequests.sort((left, right) => right.score - left.score);
  commits.sort((left, right) => right.score - left.score);

  return {
    available: true,
    pullRequests: pullRequests.slice(0, maxPullRequests),
    commits: commits.slice(0, maxCommits),
    queries: raw.queries,
  };
}
