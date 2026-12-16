import { historyConfig, isJiraConfigured } from "../../config/env.js";
import { logger } from "../../lib/logger.js";
import type { ActivityScope } from "../activity.service.js";
import { assembleHistoricalContext } from "./context-assembler.js";
import {
  createGithubHistoryService,
  type GithubHistoryService,
} from "./github-history.service.js";
import { JiraReferenceExtractor } from "./jira-references.js";
import { matchHistory } from "./matcher.js";
import { extractErrorSignals } from "./signals.js";
import { createJiraContextService } from "../jira/jira.service.js";
import type {
  ErrorSignals,
  HistoricalContext,
  HistoricalEvidence,
  JiraRetrievalResult,
  RawHistoricalData,
} from "./types.js";

export interface GitHubHistoryLike {
  collect(
    signals: ErrorSignals,
    options?: { windowDays?: number; maxPullRequests?: number; maxCommits?: number },
  ): Promise<RawHistoricalData>;
}

export interface JiraContextLike {
  getTickets(keys: string[]): Promise<JiraRetrievalResult>;
}

export interface JiraReferenceExtractorLike {
  extract(texts: Array<string | null | undefined>): string[];
}

export interface HistoricalInvestigationDeps {
  github?: GitHubHistoryLike | GithubHistoryService;
  jira?: JiraContextLike;
  extractor?: JiraReferenceExtractorLike;
}

export interface WorkspaceJiraCredentials {
  refreshToken: string;
  cloudId: string;
  siteUrl: string;
}

export interface HistoricalInvestigationOptions {
  errorReport: string;
  owner: string;
  repo: string;
  branch?: string;
  installationId?: number;
  /** Decrypted Jira credentials from the workspace connection, when present. */
  jiraConnection?: WorkspaceJiraCredentials;
  enabled?: boolean;
  windowDays?: number;
  maxPullRequests?: number;
  maxCommits?: number;
  minScore?: number;
  now?: () => Date;
  onProgress?: (message: string) => void;
  onActivity?: ActivityScope;
  deps?: HistoricalInvestigationDeps;
}

function emptyEvidence(reason: string): HistoricalEvidence {
  return { available: false, reason, pullRequests: [], commits: [], queries: [] };
}

function emptyJira(configured: boolean): JiraRetrievalResult {
  return { configured, tickets: [], errors: [] };
}

/**
 * Run the GitHub-first historical investigation, then conditionally fetch Jira
 * context only for references found in genuinely relevant historical changes.
 *
 * The function never throws: any GitHub or Jira failure degrades gracefully so
 * the existing diagnosis workflow can continue.
 */
export async function investigateHistory(
  options: HistoricalInvestigationOptions,
): Promise<HistoricalContext> {
  const signals = extractErrorSignals(options.errorReport);
  const enabled = options.enabled ?? historyConfig.enabled;
  const now = options.now ?? (() => new Date());
  const windowDays = options.windowDays ?? historyConfig.windowDays;
  const maxPullRequests = options.maxPullRequests ?? historyConfig.maxPullRequests;
  const maxCommits = options.maxCommits ?? historyConfig.maxCommits;
  const minScore = options.minScore ?? historyConfig.minScore;
  const report = options.onProgress ?? (() => undefined);
  const scope = options.onActivity;

  const finish = (
    github: HistoricalEvidence,
    jiraReferences: string[],
    jira: JiraRetrievalResult,
  ): HistoricalContext =>
    assembleHistoricalContext({
      errorReport: options.errorReport,
      signals,
      github,
      jiraReferences,
      jira,
      ...(options.branch
        ? { repository: { owner: options.owner, repo: options.repo, branch: options.branch } }
        : { repository: { owner: options.owner, repo: options.repo } }),
      enabled,
    });

  if (!enabled) {
    return finish(emptyEvidence("historical investigation is disabled"), [], emptyJira(false));
  }

  let github: HistoricalEvidence;
  report("Searching GitHub history for similar past incidents");
  scope?.step("Searching GitHub history for similar past incidents");
  try {
    const service =
      options.deps?.github ??
      (await createGithubHistoryService({
        owner: options.owner,
        repo: options.repo,
        ...(options.installationId ? { installationId: options.installationId } : {}),
      }));
    const raw = await service.collect(signals, { windowDays, maxPullRequests, maxCommits });
    github = matchHistory(signals, raw, { minScore, maxPullRequests, maxCommits });

    const found = github.pullRequests.length + github.commits.length;
    if (found > 0) {
      report(
        `Found ${github.pullRequests.length} related historical pull request(s) and ${github.commits.length} commit(s)`,
      );
      scope?.info(
        `GitHub history: ${github.pullRequests.length} related pull request(s), ${github.commits.length} related commit(s)`,
        {
          pullRequests: github.pullRequests.map((pr) => pr.number),
          commits: github.commits.map((commit) => commit.sha.slice(0, 10)),
        },
      );
    } else {
      report("No related historical GitHub activity found");
      scope?.info("GitHub history: no related historical activity found");
    }
    logger.info("github history investigated", {
      owner: options.owner,
      repo: options.repo,
      queries: github.queries.length,
      pullRequests: github.pullRequests.length,
      commits: github.commits.length,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    github = emptyEvidence(reason);
    report("GitHub history investigation failed; continuing with the current code");
    scope?.warn(`GitHub history unavailable: ${reason}`);
    logger.warn("github history investigation failed", {
      owner: options.owner,
      repo: options.repo,
      error: reason.slice(0, 500),
    });
  }

  const extractor =
    options.deps?.extractor ??
    new JiraReferenceExtractor({ pattern: historyConfig.jiraReferencePattern });

  for (const pullRequest of github.pullRequests) {
    pullRequest.jiraReferences = extractor.extract([
      pullRequest.title,
      pullRequest.description,
      ...pullRequest.commitMessages,
      ...pullRequest.reviewComments,
    ]);
  }
  for (const commit of github.commits) {
    commit.jiraReferences = extractor.extract([commit.message]);
  }

  const jiraReferences = extractor.extract([
    ...github.pullRequests.flatMap((pullRequest) => [
      pullRequest.title,
      pullRequest.description,
      ...pullRequest.commitMessages,
      ...pullRequest.reviewComments,
    ]),
    ...github.commits.map((commit) => commit.message),
  ]);

  const jiraConfigured = Boolean(options.jiraConnection) || isJiraConfigured();
  let jira = emptyJira(jiraConfigured);
  if (jiraReferences.length === 0) {
    // Jira is intentionally never queried when no relevant reference exists.
    logger.info("jira skipped: no relevant references", {
      owner: options.owner,
      repo: options.repo,
    });
  } else {
    report(`Found Jira reference(s) ${jiraReferences.join(", ")}; retrieving ticket context`);
    scope?.step(`Retrieving Jira context for ${jiraReferences.join(", ")}`);
    try {
      const service =
        options.deps?.jira ??
        (options.jiraConnection
          ? createJiraContextService({
              baseUrl: options.jiraConnection.siteUrl,
              cloudId: options.jiraConnection.cloudId,
              refreshToken: options.jiraConnection.refreshToken,
              accessToken: undefined,
              apiToken: undefined,
            })
          : createJiraContextService());
      jira = await service.getTickets(jiraReferences);
      if (jira.tickets.length > 0) {
        report(`Retrieved Jira context for ${jira.tickets.map((ticket) => ticket.key).join(", ")}`);
        scope?.info(`Jira context retrieved for ${jira.tickets.map((ticket) => ticket.key).join(", ")}`);
      } else {
        report("Jira context could not be retrieved; continuing without it");
        scope?.warn("Jira context unavailable; continuing without it");
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      jira = {
        configured: jiraConfigured,
        tickets: [],
        errors: jiraReferences.map((key) => ({ key, reason })),
      };
      report("Jira lookup failed; continuing without Jira context");
      scope?.warn(`Jira lookup failed: ${reason}`);
      logger.warn("jira lookup failed", {
        owner: options.owner,
        repo: options.repo,
        error: reason.slice(0, 500),
      });
    }
  }

  return finish(github, jiraReferences, jira);
}
