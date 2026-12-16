import {
  jiraConfig,
  jiraOAuthConfig,
  isJiraUserIntegrationConfigured,
  appBaseUrl,
} from "../../config/env.js";
import { logger } from "../../lib/logger.js";
import { decryptSecret, encryptSecret, hasEncryptionKey } from "../../lib/secrets.js";
import {
  deleteJiraConnection,
  getJiraConnection,
  saveJiraConnection,
  type StoredJiraConnection,
} from "../firebase.service.js";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface JiraTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope: string;
  tokenType: string;
}

export interface JiraSite {
  id: string;
  url: string;
  name?: string;
  scopes?: string[];
}

/** Decrypted credentials handed to the investigation workflow. */
export interface JiraCredentials {
  refreshToken: string;
  cloudId: string;
  siteUrl: string;
}

export interface JiraPublicStatus {
  configured: boolean;
  connected: boolean;
  siteUrl?: string;
  cloudId?: string;
  scope?: string;
  connectedAt?: string;
}

export function jiraConnectionAvailable(): boolean {
  return isJiraUserIntegrationConfigured() && hasEncryptionKey();
}

/** Build the Atlassian OAuth 2.0 (3LO) authorization URL. */
export function buildJiraAuthorizeUrl(input: { state: string; redirectUri: string }): string {
  if (!jiraConfig.clientId) throw new Error("JIRA_CLIENT_ID is not configured");
  const url = new URL(jiraOAuthConfig.authorizeUrl);
  url.searchParams.set("audience", "api.atlassian.com");
  url.searchParams.set("client_id", jiraConfig.clientId);
  url.searchParams.set("scope", jiraOAuthConfig.scopes);
  url.searchParams.set("redirect_uri", input.redirectUri);
  url.searchParams.set("state", input.state);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("prompt", "consent");
  return url.toString();
}

async function tokenRequest(
  body: Record<string, string>,
  fetchImpl: FetchLike,
): Promise<Record<string, unknown>> {
  const response = await fetchImpl(jiraOAuthConfig.tokenUrl, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Jira OAuth request failed: ${response.status}`);
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new Error("Jira OAuth endpoint returned an invalid response");
  }
}

/** Exchange a one-time authorization code for access and refresh tokens. */
export async function exchangeJiraCode(
  input: { code: string; redirectUri: string },
  fetchImpl: FetchLike = fetch,
): Promise<JiraTokens> {
  if (!jiraConfig.clientId || !jiraConfig.clientSecret) {
    throw new Error("Jira OAuth client credentials are not configured");
  }
  const data = await tokenRequest(
    {
      grant_type: "authorization_code",
      client_id: jiraConfig.clientId,
      client_secret: jiraConfig.clientSecret,
      code: input.code,
      redirect_uri: input.redirectUri,
    },
    fetchImpl,
  );

  const accessToken = typeof data.access_token === "string" ? data.access_token : "";
  const refreshToken = typeof data.refresh_token === "string" ? data.refresh_token : "";
  if (!accessToken) throw new Error("Jira did not return an access token");
  if (!refreshToken) {
    throw new Error("Jira did not return a refresh token; ensure the offline_access scope is granted");
  }
  return {
    accessToken,
    refreshToken,
    expiresIn: typeof data.expires_in === "number" ? data.expires_in : 3600,
    scope: typeof data.scope === "string" ? data.scope : jiraOAuthConfig.scopes,
    tokenType: typeof data.token_type === "string" ? data.token_type : "Bearer",
  };
}

/** List the Jira sites the granted token can access. */
export async function listAccessibleResources(
  accessToken: string,
  fetchImpl: FetchLike = fetch,
): Promise<JiraSite[]> {
  const response = await fetchImpl(jiraOAuthConfig.resourcesUrl, {
    method: "GET",
    headers: { Accept: "application/json", Authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`Jira accessible-resources lookup failed: ${response.status}`);
  }
  const resources = (await response.json()) as JiraSite[];
  return (Array.isArray(resources) ? resources : []).filter(
    (resource): resource is JiraSite => Boolean(resource?.id && resource?.url),
  );
}

/** Choose the site for the connection, preferring the requested or configured URL. */
export function selectJiraSite(
  sites: JiraSite[],
  preferredUrl?: string,
): JiraSite | null {
  if (sites.length === 0) return null;
  const candidates = [preferredUrl, jiraConfig.baseUrl]
    .filter((value): value is string => Boolean(value))
    .map((value) => value.replace(/\/+$/, "").toLowerCase());

  for (const wanted of candidates) {
    const match = sites.find((site) => site.url.replace(/\/+$/, "").toLowerCase() === wanted);
    if (match) return match;
  }
  return sites[0] ?? null;
}

/** Persist the connection with the refresh token encrypted at rest. */
export async function persistJiraConnection(
  ownerUid: string,
  workspaceId: string,
  tokens: JiraTokens,
  site: JiraSite,
): Promise<JiraPublicStatus> {
  const connectedAt = new Date().toISOString();
  const record: StoredJiraConnection = {
    workspaceId,
    cloudId: site.id,
    siteUrl: site.url.replace(/\/+$/, ""),
    scope: tokens.scope,
    refreshTokenEnc: encryptSecret(tokens.refreshToken),
    connectedAt,
  };
  await saveJiraConnection(ownerUid, record);
  return {
    configured: true,
    connected: true,
    siteUrl: record.siteUrl,
    cloudId: record.cloudId,
    scope: record.scope,
    connectedAt,
  };
}

/** Load and decrypt the workspace connection for an investigation. */
export async function loadJiraCredentials(
  ownerUid: string,
  workspaceId: string,
): Promise<JiraCredentials | null> {
  try {
    const record = await getJiraConnection(ownerUid, workspaceId);
    if (!record?.refreshTokenEnc) return null;
    return {
      refreshToken: decryptSecret(record.refreshTokenEnc),
      cloudId: record.cloudId,
      siteUrl: record.siteUrl,
    };
  } catch (error) {
    logger.warn("jira: could not load workspace connection", {
      workspaceId,
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

export async function getJiraStatus(
  ownerUid: string,
  workspaceId: string,
): Promise<JiraPublicStatus> {
  const configured = jiraConnectionAvailable();
  const record = await getJiraConnection(ownerUid, workspaceId);
  if (!record) return { configured, connected: false };
  return {
    configured,
    connected: true,
    siteUrl: record.siteUrl,
    cloudId: record.cloudId,
    scope: record.scope,
    connectedAt: record.connectedAt,
  };
}

async function revokeToken(token: string, fetchImpl: FetchLike): Promise<void> {
  if (!jiraConfig.clientId || !jiraConfig.clientSecret) return;
  try {
    await fetchImpl(jiraOAuthConfig.revokeUrl, {
      method: "POST",
      headers: { Accept: "application/json", "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: jiraConfig.clientId,
        client_secret: jiraConfig.clientSecret,
        token,
      }),
      signal: AbortSignal.timeout(10_000),
    });
  } catch (error) {
    logger.warn("jira: token revocation failed", {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Disconnect Jira from a workspace and best-effort revoke the stored token. */
export async function disconnectJira(
  ownerUid: string,
  workspaceId: string,
  fetchImpl: FetchLike = fetch,
): Promise<void> {
  const record = await getJiraConnection(ownerUid, workspaceId);
  if (record?.refreshTokenEnc) {
    try {
      await revokeToken(decryptSecret(record.refreshTokenEnc), fetchImpl);
    } catch (error) {
      logger.warn("jira: could not decrypt token for revocation", {
        workspaceId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  await deleteJiraConnection(ownerUid, workspaceId);
}

/** The redirect URI used for the authorization request. */
export function jiraRedirectUri(requestBase: string): string {
  return jiraOAuthConfig.redirectUri || `${requestBase.replace(/\/+$/, "")}/api/jira/callback`;
}

/** The UI URL the browser returns to after the flow. */
export function jiraReturnTo(workspaceId: string): string {
  return `${appBaseUrl()}/settings?jira=connected&workspace=${encodeURIComponent(workspaceId)}`;
}
