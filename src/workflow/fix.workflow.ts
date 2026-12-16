import { createLLM } from "../llm.js";
import { diagnoseError, type FixProposal } from "../agents/diagnosis.agent.js";
import { validateProposal, resetWorkingTree, writeFile } from "../validation/regression.validator.js";
import { createBranchWithFix, parseGitHubUrl } from "../tools/git.tool.js";
import { investigateHistory } from "../services/history/investigate.js";
import { loadJiraCredentials } from "../services/jira/connection.service.js";
import { createPullRequest } from "../services/github-app.service.js";
import { recordIncident, recordSolution, isChromaAvailable } from "../services/chroma/knowledge.js";
import { activityScope, type ActivityScope } from "../services/activity.service.js";
import { logger } from "../lib/logger.js";
import type { AnalysisResult, Confidence, ValidationOutcome, ValidationStep } from "../types/index.js";

export interface AnalysisWorkflowOptions {
  repoDir: string;
  repoUrl: string;
  workspaceId: string;
  ownerUid?: string | null;
  jobId?: string;
  incidentId: string;
  errorReport: string;
  severity?: string;
  source?: string;
  push?: boolean;
  skipInstall?: boolean;
  installDeps?: boolean;
  installationId?: number;
  extraContext?: string;
  onProgress?: (message: string) => void;
  onActivity?: ActivityScope;
}

function slugify(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}

export function buildBranchName(proposal: FixProposal, baseBranch: string): string {
  return `fix/${slugify(baseBranch)}-${slugify(proposal.fixPlan || "production-error")}` || "fix/production-error";
}

async function safeChroma<T>(operation: () => Promise<T>, scope: ActivityScope, label: string): Promise<T | null> {
  try {
    return await operation();
  } catch (error) {
    scope.warn(`${label} failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

function summarizeValidationRun(label: string, run: ValidationOutcome["before"]): string {
  if (!run) return `${label}: not run`;

  const output = run.output ?? "";
  const statusMismatch = output.match(/\bexpected:\s*(\d{3})[\s\S]{0,500}?\bactual:\s*(\d{3})/i);
  const knownFailure = output.match(/\b(EADDRINUSE|ECONNREFUSED|ERR_MODULE_NOT_FOUND|ERR_ASSERTION|ETIMEDOUT)\b/);
  const details = statusMismatch
    ? `expected HTTP ${statusMismatch[1]}, received HTTP ${statusMismatch[2]}`
    : knownFailure
      ? `failure type ${knownFailure[1]}`
      : "no concise failure detail was available";

  return `${label}: ${run.passed ? "passed" : "failed"} (exit ${run.exitCode}); ${details}`;
}

export function buildValidationRepairContext(validation: ValidationOutcome): string {
  return [
    "The previous proposed fix did not pass automated validation. The checkout has been restored to its original state.",
    `Validation result: ${validation.reason}`,
    summarizeValidationRun("Regression test on unfixed code", validation.before),
    summarizeValidationRun("Regression test with proposed fix", validation.after),
    summarizeValidationRun("Full test suite", validation.full),
    "Re-read the relevant source and correct the test setup or proposed fix based on these results. The test must reach the intended application and reproduce the reported failure before the fix, then pass after it. Do not weaken assertions or assume that any failing test proves the regression was reproduced.",
  ].join("\n");
}

export async function analyzeAndFix(
  model: ReturnType<typeof createLLM>,
  options: AnalysisWorkflowOptions,
): Promise<AnalysisResult> {
  const scope = options.onActivity ?? activityScope({
    category: "analysis",
    workspaceId: options.workspaceId,
    ownerUid: options.ownerUid,
    jobId: options.jobId,
    incidentId: options.incidentId,
  });
  const report = (message: string): void => {
    options.onProgress?.(message);
    scope.step(message);
  };

  report("Agent is investigating the repository");

  // GitHub-first historical investigation. Any failure here is non-fatal: the
  // assembled context is optional supporting evidence for the diagnosis agent.
  let historicalContext = "";
  try {
    const parsed = parseGitHubUrl(options.repoUrl);
    const jiraConnection = options.ownerUid
      ? await loadJiraCredentials(options.ownerUid, options.workspaceId).catch(() => null)
      : null;
    const history = await investigateHistory({
      errorReport: options.errorReport,
      owner: parsed.owner,
      repo: parsed.repo,
      ...(options.installationId ? { installationId: options.installationId } : {}),
      ...(jiraConnection ? { jiraConnection } : {}),
      onProgress: report,
      onActivity: scope,
    });
    historicalContext = history.text;
  } catch (error) {
    scope.warn(`Historical context unavailable: ${error instanceof Error ? error.message : String(error)}`);
  }
  const diagnosisExtraContext = [options.extraContext, historicalContext]
    .filter((part): part is string => Boolean(part))
    .join("\n\n");

  const diagnosis = await diagnoseError(model, options.errorReport, {
    repoDir: options.repoDir,
    repoUrl: options.repoUrl,
    extraContext: diagnosisExtraContext,
  });

  let priorsUsed = diagnosis.priors.length;
  report(diagnosis.priorsAvailable ? `Consulted ${priorsUsed} similar past incidents` : "Knowledge base unavailable; investigating from code alone");

  const initialProposal = diagnosis.proposal;
  if (!initialProposal) {
    scope.error("The agent could not produce a diagnosis");
    return {
      status: "no_diagnosis",
      affectedFiles: [],
      incidentId: options.incidentId,
      priorsUsed,
      steps: [],
    };
  }
  let proposal: FixProposal = initialProposal;

  report(`Root cause identified: ${proposal.rootCause.slice(0, 180)}`);

  if (await isChromaAvailable().then((result) => result.available)) {
    await safeChroma(
      () => recordIncident({
        repoId: options.repoUrl,
        repoUrl: options.repoUrl,
        incidentId: options.incidentId,
        title: proposal.rootCause.slice(0, 140),
        errorMessage: options.errorReport,
        severity: options.severity ?? "UNKNOWN",
        source: options.source ?? "MANUAL",
        workspaceId: options.workspaceId,
      }),
      scope,
      "Recording incident in knowledge base",
    );
  }

  if (!proposal.fixable) {
    scope.warn("The defect is not fixable in this repository");
    return {
      status: "not_fixable",
      rootCause: proposal.rootCause,
      confidence: proposal.confidence as Confidence,
      fixPlan: proposal.fixPlan,
      affectedFiles: [],
      incidentId: options.incidentId,
      priorsUsed,
      steps: [],
    };
  }

  report("Validating the proposed fix with a regression test");
  let validation = await validateProposal(proposal, {
    repoDir: options.repoDir,
    skipInstall: options.skipInstall,
    onStep: report,
  });

  if (!validation.validated) {
    const firstValidation = validation;
    report("Validation failed; asking the agent to revise the proposal once");
    const repair = await diagnoseError(model, options.errorReport, {
      repoDir: options.repoDir,
      repoUrl: options.repoUrl,
      extraContext: [diagnosisExtraContext, buildValidationRepairContext(firstValidation)].filter(Boolean).join("\n\n"),
    });
    priorsUsed += repair.priors.length;

    if (!repair.proposal?.fixable) {
      const reason = repair.proposal
        ? "The revised diagnosis did not provide a fixable proposal."
        : "The agent could not produce a revised diagnosis.";
      scope.error(`Fix rejected after validation feedback: ${reason}`);
      return {
        status: "validation_failed",
        rootCause: proposal.rootCause,
        confidence: proposal.confidence as Confidence,
        fixPlan: proposal.fixPlan,
        affectedFiles: proposal.fileChanges.map((change) => change.path),
        regressionTest: {
          path: proposal.regressionTestPath,
          description: proposal.regressionTestDescription,
        },
        validation: firstValidation,
        incidentId: options.incidentId,
        priorsUsed,
        steps: firstValidation.steps,
      };
    }

    proposal = repair.proposal;
    report(`Revised root cause identified: ${proposal.rootCause.slice(0, 180)}`);
    report("Validating the revised proposal");
    validation = await validateProposal(proposal, {
      repoDir: options.repoDir,
      skipInstall: options.skipInstall,
      onStep: report,
    });
  }

  if (!validation.validated) {
    scope.error(`Fix rejected: ${validation.reason}`);
    return {
      status: "validation_failed",
      rootCause: proposal.rootCause,
      confidence: proposal.confidence as Confidence,
      fixPlan: proposal.fixPlan,
      affectedFiles: proposal.fileChanges.map((change) => change.path),
      regressionTest: {
        path: proposal.regressionTestPath,
        description: proposal.regressionTestDescription,
      },
      validation,
      incidentId: options.incidentId,
      priorsUsed,
      steps: validation.steps,
    };
  }

  report("Validation passed; applying the fix and creating a branch");
  await resetWorkingTree(options.repoDir);
  await writeFile(options.repoDir, proposal.regressionTestPath, proposal.regressionTestContent);
  for (const change of proposal.fileChanges) {
    await writeFile(options.repoDir, change.path, change.content);
  }

  const [owner, repo] = options.repoUrl
    .replace(/\.git$/, "")
    .split("github.com/")[1]
    ?.split("/") ?? [];
  const baseBranch = await import("../tools/git.tool.js").then((mod) => mod.currentBranch(options.repoDir));
  const branchName = buildBranchName(proposal, baseBranch);
  const commitMessage = [
    `fix: ${proposal.fixPlan.slice(0, 120)}`,
    "",
    `Root cause: ${proposal.rootCause.slice(0, 500)}`,
    `Regression test: ${proposal.regressionTestPath}`,
  ].join("\n");

  const committed = await createBranchWithFix({
    repoDir: options.repoDir,
    branchName,
    message: commitMessage,
    push: options.push,
    owner,
    repo,
    installationId: options.installationId,
  });
  report(`Created branch ${committed.branch} at ${committed.commit}`);

  let pr: { url: string; number: number } | undefined;
  if (options.push && options.installationId && owner && repo) {
    try {
      report("Opening a pull request through the GitHub App");
      pr = await createPullRequest({
        owner,
        repo,
        installationId: options.installationId,
        head: branchName,
        base: baseBranch,
        title: `fix: ${proposal.fixPlan.slice(0, 120)}`,
        body: [
          "## Root cause",
          proposal.rootCause,
          "",
          "## Proposed fix",
          proposal.fixPlan,
          "",
          "## Validation",
          validation.reason,
          "",
          `Regression test: \`${proposal.regressionTestPath}\``,
          "",
          "Automatically generated by Codewarden 2.",
        ].join("\n"),
      });
      scope.success(`Pull request #${pr.number} is ready`, { url: pr.url });
    } catch (error) {
      scope.error(`The branch was pushed but the pull request could not be created: ${String(error)}`);
      logger.warn("pull request creation failed", { error: String(error) });
    }
  } else if (options.push) {
    scope.info("Branch pushed with ambient git credentials; no GitHub App installation was linked");
  }

  await safeChroma(
    () => recordSolution({
      repoId: options.repoUrl,
      repoUrl: options.repoUrl,
      incidentId: options.incidentId,
      branch: committed.branch,
      regressionTestPath: proposal.regressionTestPath,
      summary: proposal.fixPlan,
      rootCause: proposal.rootCause,
      workspaceId: options.workspaceId,
    }),
    scope,
    "Recording solution in knowledge base",
  );

  scope.success(`Fix ready on ${committed.branch}`);
  return {
    status: "fixed",
    rootCause: proposal.rootCause,
    confidence: proposal.confidence as Confidence,
    fixPlan: proposal.fixPlan,
    affectedFiles: proposal.fileChanges.map((change) => change.path),
    regressionTest: {
      path: proposal.regressionTestPath,
      description: proposal.regressionTestDescription,
    },
    branch: committed.branch,
    commit: committed.commit,
    push: options.push,
    ...(pr ? { pr } : {}),
    validation,
    incidentId: options.incidentId,
    priorsUsed,
    steps: validation.steps as ValidationStep[],
  };
}
