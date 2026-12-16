import { Router, type Request } from "express";
import { appBaseUrl } from "../../config/env.js";
import { HttpError } from "../../lib/errors.js";
import { logger } from "../../lib/logger.js";
import { signOAuthState, verifyOAuthState } from "../../lib/secrets.js";
import { getWorkspace, isFirebaseConfigured } from "../../services/firebase.service.js";
import { activity } from "../../services/activity.service.js";
import {
  buildJiraAuthorizeUrl,
  disconnectJira,
  exchangeJiraCode,
  getJiraStatus,
  jiraConnectionAvailable,
  jiraRedirectUri,
  jiraReturnTo,
  listAccessibleResources,
  persistJiraConnection,
  selectJiraSite,
} from "../../services/jira/connection.service.js";

export const jiraRouter = Router();

function ownerFrom(req: Request): string | null {
  const bodyOwner = req.body && typeof req.body === "object" ? (req.body as { ownerUid?: unknown }).ownerUid : null;
  const queryOwner = typeof req.query.ownerUid === "string" ? req.query.ownerUid : null;
  return req.user?.uid ?? (typeof bodyOwner === "string" ? bodyOwner : queryOwner);
}

function requestBase(req: Request): string {
  return `${req.protocol}://${req.get("host")}`;
}

function jiraErrorRedirect(workspaceId: string | undefined, reason: string): string {
  const workspace = workspaceId ? `&workspace=${encodeURIComponent(workspaceId)}` : "";
  return `${appBaseUrl()}/settings?jira=error${workspace}&reason=${encodeURIComponent(reason)}`;
}

async function requireWorkspace(ownerUid: string, workspaceId: string): Promise<void> {
  if (!isFirebaseConfigured()) {
    throw new HttpError(503, "Firebase is not configured; workspace connections are unavailable.");
  }
  if (!workspaceId) throw new HttpError(400, "workspaceId is required");
  const workspace = await getWorkspace(ownerUid, workspaceId);
  if (!workspace) throw new HttpError(404, "Workspace not found");
}

jiraRouter.get("/config", (_req, res) => {
  res.json({ ok: true, configured: jiraConnectionAvailable() });
});

jiraRouter.get("/connect", async (req, res) => {
  const ownerUid = ownerFrom(req);
  const workspaceId = typeof req.query.workspaceId === "string" ? req.query.workspaceId : "";
  if (!ownerUid) throw new HttpError(401, "Sign in to connect Jira.");
  await requireWorkspace(ownerUid, workspaceId);
  if (!jiraConnectionAvailable()) {
    throw new HttpError(
      503,
      "Jira OAuth is not configured on the server. Set JIRA_CLIENT_ID, JIRA_CLIENT_SECRET and CODEWARDEN_TOKEN_ENCRYPTION_KEY.",
    );
  }

  const redirectUri = jiraRedirectUri(requestBase(req));
  const siteUrl = typeof req.query.siteUrl === "string" ? req.query.siteUrl : undefined;
  const state = signOAuthState({
    uid: ownerUid,
    workspaceId,
    redirectUri,
    ...(siteUrl ? { siteUrl } : {}),
    returnTo: jiraReturnTo(workspaceId),
  });
  res.json({ ok: true, url: buildJiraAuthorizeUrl({ state, redirectUri }) });
});

jiraRouter.get("/callback", async (req, res) => {
  const state = verifyOAuthState(typeof req.query.state === "string" ? req.query.state : undefined);
  if (!state) {
    res.redirect(jiraErrorRedirect(undefined, "The Jira connection request expired or was invalid."));
    return;
  }

  const error = typeof req.query.error === "string" ? req.query.error : "";
  if (error) {
    res.redirect(
      jiraErrorRedirect(
        state.workspaceId,
        typeof req.query.error_description === "string" ? req.query.error_description : error,
      ),
    );
    return;
  }

  const code = typeof req.query.code === "string" ? req.query.code : "";
  if (!code) {
    res.redirect(jiraErrorRedirect(state.workspaceId, "Jira did not return an authorization code."));
    return;
  }

  try {
    const tokens = await exchangeJiraCode({ code, redirectUri: state.redirectUri });
    const sites = await listAccessibleResources(tokens.accessToken);
    const site = selectJiraSite(sites, state.siteUrl);
    if (!site) {
      throw new Error("The Jira account has no accessible sites");
    }
    await persistJiraConnection(state.uid, state.workspaceId, tokens, site);
    activity.publish({
      level: "success",
      category: "system",
      message: `Jira connected to ${site.url}`,
      ownerUid: state.uid,
      workspaceId: state.workspaceId,
      details: { siteUrl: site.url },
    });
    res.redirect(state.returnTo ?? jiraReturnTo(state.workspaceId));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    logger.warn("jira oauth callback failed", {
      workspaceId: state.workspaceId,
      error: reason.slice(0, 300),
    });
    // Never include tokens or codes in the redirect.
    res.redirect(
      jiraErrorRedirect(state.workspaceId, "Jira could not be connected. Please try again."),
    );
  }
});

jiraRouter.get("/status", async (req, res) => {
  const ownerUid = ownerFrom(req);
  const workspaceId = typeof req.query.workspaceId === "string" ? req.query.workspaceId : "";
  if (!ownerUid) throw new HttpError(401, "Sign in to inspect the Jira connection.");
  await requireWorkspace(ownerUid, workspaceId);
  res.json({ ok: true, ...(await getJiraStatus(ownerUid, workspaceId)) });
});

jiraRouter.post("/disconnect", async (req, res) => {
  const ownerUid = ownerFrom(req);
  const workspaceId = typeof req.body?.workspaceId === "string" ? req.body.workspaceId : "";
  if (!ownerUid) throw new HttpError(401, "Sign in to disconnect Jira.");
  await requireWorkspace(ownerUid, workspaceId);
  await disconnectJira(ownerUid, workspaceId);
  activity.publish({
    level: "info",
    category: "system",
    message: "Jira disconnected from the workspace",
    ownerUid,
    workspaceId,
  });
  res.json({ ok: true });
});
