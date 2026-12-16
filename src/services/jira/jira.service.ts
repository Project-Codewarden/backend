import { jiraConfig, isJiraConfigured } from "../../config/env.js";
import { logger } from "../../lib/logger.js";
import type { JiraRetrievalResult, JiraTicketContext } from "../history/types.js";

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface JiraServiceOptions {
  baseUrl: string;
  /** Pre-resolved Atlassian cloud id; skips accessible-resources discovery. */
  cloudId?: string;
  clientId?: string;
  clientSecret?: string;
  refreshToken?: string;
  accessToken?: string;
  /** Optional personal access token fallback (Bearer) when OAuth is absent. */
  apiToken?: string;
  oauthTokenUrl?: string;
  oauthResourcesUrl?: string;
  apiVersion?: string;
  maxTickets?: number;
  timeoutMs?: number;
  cacheTtlMs?: number;
  fetchImpl?: FetchLike;
}

interface CacheEntry {
  at: number;
  value: JiraTicketContext | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function sanitize(value: string): string {
  return value
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, " ")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function clip(value: string, max: number): string {
  const clean = sanitize(value);
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * Flatten Atlassian Document Format (v3) or a plain string (v2) into text.
 */
export function flattenJiraContent(value: unknown): string {
  if (value == null) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(flattenJiraContent).join("");
  const node = asRecord(value);
  if (!node) return "";

  if (node.type === "text" && typeof node.text === "string") return node.text;
  if (node.type === "hardBreak") return "\n";

  const parts: string[] = [];
  if (Array.isArray(node.content)) {
    for (const child of node.content) parts.push(flattenJiraContent(child));
  }
  const joined = parts.join("");
  if (["paragraph", "heading", "listItem", "codeBlock", "blockquote", "rule"].includes(String(node.type))) {
    return `${joined}\n`;
  }
  return joined;
}

export function extractAcceptanceCriteria(text: string): string | null {
  const match = /acceptance criteria\b[:\s]*([\s\S]{0,2000})/i.exec(text);
  if (!match) return null;
  const value = match[1]?.trim();
  return value ? clip(value, 1500) : null;
}

const DEFAULT_OAUTH_TOKEN_URL = "https://auth.atlassian.com/oauth/token";
const DEFAULT_OAUTH_RESOURCES_URL = "https://api.atlassian.com/oauth/token/accessible-resources";
const ATLASSIAN_API_ORIGIN = "https://api.atlassian.com";

/**
 * Retrieve Jira ticket context for a bounded set of references.
 *
 * Jira Cloud OAuth 2.0 (3LO) is preferred: the service exchanges the configured
 * refresh token for an access token, refreshes it automatically and calls the
 * Atlassian API gateway. A personal access token (Bearer) remains available as
 * a fallback when OAuth credentials are not configured.
 *
 * Every failure is captured and returned instead of thrown so a Jira outage
 * can never block the Codewarden investigation.
 */
export class JiraContextService {
  private readonly cache = new Map<string, CacheEntry>();
  private readonly inFlight = new Map<string, Promise<JiraTicketContext>>();
  private readonly fetchImpl: FetchLike;
  private refreshToken?: string;
  private accessToken?: string;
  private accessTokenExpiresAt = 0;
  private tokenRefresh: Promise<string> | null = null;
  private cloudIdPromise: Promise<string> | null = null;
  private resolvedCloudId?: string;

  constructor(private readonly options: JiraServiceOptions) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.refreshToken = options.refreshToken;
    if (options.accessToken) {
      this.accessToken = options.accessToken;
      // A supplied access token has an unknown lifetime. Use it only briefly
      // when a refresh token is available, otherwise trust it until a failure.
      this.accessTokenExpiresAt = options.refreshToken
        ? Date.now() + 5 * 60_000
        : Number.POSITIVE_INFINITY;
    }
  }

  private oauthConfigured(): boolean {
    return Boolean(
      this.options.clientId &&
        this.options.clientSecret &&
        (this.refreshToken || this.accessToken),
    );
  }

  isConfigured(): boolean {
    return Boolean(this.options.baseUrl && (this.oauthConfigured() || this.options.apiToken));
  }

  private async authToken(): Promise<string> {
    if (this.oauthConfigured()) return this.getOAuthAccessToken();
    if (this.options.apiToken) return this.options.apiToken;
    throw new Error("Jira is not configured");
  }

  private async headers(): Promise<Record<string, string>> {
    return {
      Accept: "application/json",
      Authorization: `Bearer ${await this.authToken()}`,
      "User-Agent": "codewarden-2",
    };
  }

  /** Exchange the refresh token for a cached access token. */
  private getOAuthAccessToken(): Promise<string> {
    if (this.accessToken && Date.now() < this.accessTokenExpiresAt - 60_000) {
      return Promise.resolve(this.accessToken);
    }
    if (!this.tokenRefresh) {
      this.tokenRefresh = this.refreshOAuthToken().finally(() => {
        this.tokenRefresh = null;
      });
    }
    return this.tokenRefresh;
  }

  private async refreshOAuthToken(): Promise<string> {
    if (!this.options.clientId || !this.options.clientSecret) {
      throw new Error("Jira OAuth client credentials are missing");
    }
    if (!this.refreshToken) {
      if (this.accessToken) return this.accessToken;
      throw new Error("Jira OAuth refresh token is missing");
    }

    const response = await this.fetchImpl(this.options.oauthTokenUrl ?? DEFAULT_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        grant_type: "refresh_token",
        client_id: this.options.clientId,
        client_secret: this.options.clientSecret,
        refresh_token: this.refreshToken,
      }),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
    });

    if (!response.ok) {
      throw new Error(`Jira OAuth token refresh failed: ${response.status}`);
    }

    const data = (await response.json()) as {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
    };
    if (!data.access_token) {
      throw new Error("Jira OAuth token refresh returned no access token");
    }

    this.accessToken = data.access_token;
    this.accessTokenExpiresAt = Date.now() + (data.expires_in ?? 3600) * 1000;
    if (data.refresh_token && data.refresh_token !== this.refreshToken) {
      this.refreshToken = data.refresh_token;
      // The rotated token cannot be written back to the environment.
      logger.info("jira: OAuth refresh token rotated; update JIRA_REFRESH_TOKEN with the new value");
    }
    return this.accessToken;
  }

  private async resolveCloudId(): Promise<string> {
    if (this.options.cloudId) return this.options.cloudId;
    if (this.resolvedCloudId) return this.resolvedCloudId;
    if (!this.cloudIdPromise) {
      this.cloudIdPromise = this.fetchCloudId().finally(() => {
        this.cloudIdPromise = null;
      });
    }
    return this.cloudIdPromise;
  }

  private async fetchCloudId(): Promise<string> {
    const token = await this.getOAuthAccessToken();
    const response = await this.fetchImpl(
      this.options.oauthResourcesUrl ?? DEFAULT_OAUTH_RESOURCES_URL,
      {
        method: "GET",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          "User-Agent": "codewarden-2",
        },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
      },
    );
    if (!response.ok) {
      throw new Error(`Jira accessible-resources lookup failed: ${response.status}`);
    }
    const resources = (await response.json()) as { id?: string; url?: string }[];
    const usable = (Array.isArray(resources) ? resources : []).filter((resource) => resource.id);
    if (usable.length === 0) {
      throw new Error("Jira OAuth token has no accessible Jira sites");
    }
    const wanted = this.options.baseUrl.replace(/\/+$/, "").toLowerCase();
    const matched = usable.find(
      (resource) => (resource.url ?? "").replace(/\/+$/, "").toLowerCase() === wanted,
    );
    this.resolvedCloudId = (matched ?? usable[0]).id as string;
    return this.resolvedCloudId;
  }

  private async apiBase(): Promise<string> {
    const version = this.options.apiVersion ?? "3";
    if (this.oauthConfigured()) {
      const cloudId = await this.resolveCloudId();
      return `${ATLASSIAN_API_ORIGIN}/ex/jira/${encodeURIComponent(cloudId)}/rest/api/${version}`;
    }
    return `${this.options.baseUrl.replace(/\/+$/, "")}/rest/api/${version}`;
  }

  private cached(key: string): JiraTicketContext | null | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (Date.now() - entry.at > (this.options.cacheTtlMs ?? 600_000)) {
      this.cache.delete(key);
      return undefined;
    }
    return entry.value;
  }

  async getTickets(keys: string[]): Promise<JiraRetrievalResult> {
    if (!this.isConfigured()) {
      return { configured: false, tickets: [], errors: [] };
    }

    const maxTickets = this.options.maxTickets ?? 3;
    const normalized = [...new Set(keys.map((key) => key.trim().toUpperCase()).filter(Boolean))]
      .slice(0, maxTickets);

    const tickets: JiraTicketContext[] = [];
    const errors: { key: string; reason: string }[] = [];

    for (const key of normalized) {
      const cached = this.cached(key);
      if (cached !== undefined) {
        if (cached) tickets.push(cached);
        else errors.push({ key, reason: "Jira ticket was unavailable" });
        continue;
      }

      try {
        tickets.push(await this.getOrFetch(key));
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        errors.push({ key, reason: clip(reason, 200) });
        logger.warn("jira: ticket lookup failed", { key, reason: clip(reason, 200) });
      }
    }

    return { configured: true, tickets, errors };
  }

  private getOrFetch(key: string): Promise<JiraTicketContext> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const promise = this.fetchTicket(key)
      .then((ticket) => {
        this.cache.set(key, { at: Date.now(), value: ticket });
        return ticket;
      })
      .catch((error) => {
        this.cache.set(key, { at: Date.now(), value: null });
        throw error;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, promise);
    return promise;
  }

  private async requestJson<T>(path: string): Promise<T> {
    const base = await this.apiBase();
    const response = await this.fetchImpl(`${base}${path}`, {
      method: "GET",
      headers: await this.headers(),
      signal: AbortSignal.timeout(this.options.timeoutMs ?? 10_000),
    });
    if (!response.ok) {
      throw new Error(`Jira API ${response.status} for ${path.split("?")[0]}`);
    }
    return (await response.json()) as T;
  }

  private async fetchTicket(key: string): Promise<JiraTicketContext> {
    const issue = await this.requestJson<{ fields?: Record<string, unknown>; key?: string }>(
      `/issue/${encodeURIComponent(key)}?fields=summary,description,issuetype,status,labels,issuelinks`,
    );
    const fields = asRecord(issue.fields) ?? {};

    const summary = clip(asString(fields.summary), 400);
    const description = clip(flattenJiraContent(fields.description), 4000);
    const issueType = clip(asString(asRecord(fields.issuetype)?.name), 80);
    const status = clip(asString(asRecord(fields.status)?.name), 80);

    const acceptanceCriteria =
      extractAcceptanceCriteria(description) ?? this.acceptanceFromFields(fields);

    const comments = await this.fetchComments(key);
    const linkedIssues = this.linkedIssues(fields);

    return {
      key: (issue.key ?? key).toUpperCase(),
      url: `${this.options.baseUrl.replace(/\/+$/, "")}/browse/${encodeURIComponent(key)}`,
      summary,
      description,
      issueType,
      status,
      acceptanceCriteria,
      comments,
      linkedIssues,
    };
  }

  private acceptanceFromFields(fields: Record<string, unknown>): string | null {
    for (const [name, value] of Object.entries(fields)) {
      if (!/acceptance/i.test(name)) continue;
      const text = clip(flattenJiraContent(value), 1500);
      if (text) return text;
    }
    return null;
  }

  private async fetchComments(key: string): Promise<string[]> {
    try {
      const response = await this.requestJson<{
        comments?: { body?: unknown; author?: { displayName?: string } }[];
      }>(`/issue/${encodeURIComponent(key)}/comment?maxResults=10&orderBy=-created`);
      return (response.comments ?? [])
        .map((comment) => {
          const body = clip(flattenJiraContent(comment.body), 600);
          const author = clip(asString(comment.author?.displayName), 80);
          return body ? `${author ? `${author}: ` : ""}${body}` : "";
        })
        .filter(Boolean)
        .slice(0, 8);
    } catch (error) {
      logger.warn("jira: comments lookup failed", {
        key,
        reason: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  }

  private linkedIssues(fields: Record<string, unknown>): string[] {
    const links = Array.isArray(fields.issuelinks) ? fields.issuelinks : [];
    const result: string[] = [];
    for (const link of links) {
      const record = asRecord(link);
      if (!record) continue;
      const issue = asRecord(record.outwardIssue) ?? asRecord(record.inwardIssue);
      if (!issue) continue;
      const linkedKey = asString(issue.key);
      if (!linkedKey) continue;
      const linkedFields = asRecord(issue.fields) ?? {};
      const linkedSummary = asString(linkedFields.summary);
      const linkedStatus = asString(asRecord(linkedFields.status)?.name);
      result.push(
        [linkedKey, linkedSummary && `(${clip(linkedSummary, 120)})`, linkedStatus && `[${linkedStatus}]`]
          .filter(Boolean)
          .join(" "),
      );
      if (result.length >= 10) break;
    }
    return result;
  }
}

/** Build the service from environment configuration. */
export function createJiraContextService(overrides: Partial<JiraServiceOptions> = {}): JiraContextService {
  return new JiraContextService({
    baseUrl: jiraConfig.baseUrl,
    cloudId: jiraConfig.cloudId,
    clientId: jiraConfig.clientId,
    clientSecret: jiraConfig.clientSecret,
    refreshToken: jiraConfig.refreshToken,
    accessToken: jiraConfig.accessToken,
    oauthTokenUrl: jiraConfig.oauthTokenUrl,
    oauthResourcesUrl: jiraConfig.oauthResourcesUrl,
    apiToken: jiraConfig.apiToken,
    apiVersion: jiraConfig.apiVersion,
    maxTickets: jiraConfig.maxTickets,
    timeoutMs: jiraConfig.timeoutMs,
    cacheTtlMs: jiraConfig.cacheTtlMs,
    ...overrides,
  });
}

export function jiraIsConfigured(): boolean {
  return isJiraConfigured();
}
