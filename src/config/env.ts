import "dotenv/config";
import { z } from "zod";

const booleanFromString = z
  .enum(["0", "1", "true", "false", "TRUE", "FALSE"])
  .default("0")
  .transform((value) => value === "1" || value.toLowerCase() === "true");

const enabledFromString = z
  .enum(["0", "1", "true", "false", "TRUE", "FALSE"])
  .default("1")
  .transform((value) => value === "1" || value.toLowerCase() === "true");

const optionalString = z.string().trim().optional().default("");

const envSchema = z.object({
  NODE_ENV: z.string().default("development"),
  PORT: z.coerce.number().int().positive().default(3000),
  CODEWARDEN_API_HOST: z.string().default("0.0.0.0"),
  CODEWARDEN_CORS_ORIGINS: z
    .string()
    .default("http://localhost:5173,http://127.0.0.1:5173"),
  CODEWARDEN_STRICT_CORS: booleanFromString,
  CODEWARDEN_PUBLIC_API_URL: optionalString,

  GROQ_API_KEY: optionalString,
  CODEWARDEN_MODEL: z.string().default("openai/gpt-oss-20b"),
  CODEWARDEN_REASONING_EFFORT: z.string().default("low"),
  CODEWARDEN_TPM_LIMIT: z.coerce.number().int().positive().default(8000),

  CODEWARDEN_PUSH: booleanFromString,
  CODEWARDEN_SKIP_INSTALL: booleanFromString,

  GITHUB_APP_ID: optionalString,
  GITHUB_APP_SLUG: optionalString,
  GITHUB_APP_PRIVATE_KEY: optionalString,
  GITHUB_APP_PRIVATE_KEY_PATH: optionalString,
  GITHUB_APP_WEBHOOK_SECRET: optionalString,
  GITHUB_APP_INSTALL_ACCOUNT: optionalString,
  GITHUB_TOKEN: optionalString,

  CODEWARDEN_HISTORY_ENABLED: enabledFromString,
  CODEWARDEN_HISTORY_WINDOW_DAYS: z.coerce.number().int().positive().default(365),
  CODEWARDEN_HISTORY_MAX_PRS: z.coerce.number().int().positive().default(5),
  CODEWARDEN_HISTORY_MAX_COMMITS: z.coerce.number().int().positive().default(5),
  CODEWARDEN_HISTORY_MIN_SCORE: z.coerce.number().positive().default(3),

  JIRA_BASE_URL: optionalString,
  JIRA_CLOUD_ID: optionalString,
  JIRA_CLIENT_ID: optionalString,
  JIRA_CLIENT_SECRET: optionalString,
  JIRA_REFRESH_TOKEN: optionalString,
  JIRA_ACCESS_TOKEN: optionalString,
  JIRA_OAUTH_TOKEN_URL: z.string().default("https://auth.atlassian.com/oauth/token"),
  JIRA_OAUTH_AUTHORIZE_URL: z.string().default("https://auth.atlassian.com/authorize"),
  JIRA_OAUTH_REVOKE_URL: z.string().default("https://auth.atlassian.com/oauth/token/revoke"),
  JIRA_OAUTH_RESOURCES_URL: z
    .string()
    .default("https://api.atlassian.com/oauth/token/accessible-resources"),
  JIRA_OAUTH_SCOPES: z.string().default("read:jira-work offline_access"),
  JIRA_OAUTH_REDIRECT_URI: optionalString,

  CODEWARDEN_TOKEN_ENCRYPTION_KEY: optionalString,
  CODEWARDEN_OAUTH_STATE_SECRET: optionalString,
  CODEWARDEN_APP_URL: optionalString,
  // Optional personal access token fallback (Bearer); Jira Cloud OAuth 2.0 is
  // preferred when client credentials are configured.
  JIRA_API_TOKEN: optionalString,
  JIRA_API_VERSION: z.string().default("3"),
  JIRA_PROJECT_KEY_PATTERN: z.string().default("[A-Z][A-Z0-9]+-\\d+"),
  JIRA_MAX_TICKETS: z.coerce.number().int().positive().default(3),
  JIRA_TIMEOUT_MS: z.coerce.number().int().positive().default(10000),
  JIRA_CACHE_TTL_MS: z.coerce.number().int().positive().default(600000),

  CHROMA_ENABLED: z
    .enum(["0", "1"])
    .default("1")
    .transform((value) => value === "1"),
  CHROMA_URL: z.string().default("http://localhost:8000"),
  CHROMA_TENANT: z.string().default("default_tenant"),
  CHROMA_DATABASE: z.string().default("default_database"),
  CHROMA_COLLECTION_PREFIX: z.string().default("cw_repo_"),
  CHROMA_EMBEDDING_MODEL: z
    .string()
    .default("Xenova/all-MiniLM-L6-v2"),

  FIREBASE_PROJECT_ID: optionalString,
  FIREBASE_DATABASE_URL: optionalString,
  FIREBASE_SERVICE_ACCOUNT_JSON: optionalString,
  FIREBASE_SERVICE_ACCOUNT_BASE64: optionalString,
  FIREBASE_SERVICE_ACCOUNT_PATH: optionalString,

  CODEWARDEN_INGEST_SECRET: optionalString,
  CODEWARDEN_INGEST_DEDUPE_MS: z.coerce.number().int().positive().default(600000),

  ACTIVITY_TTL_MS: z.coerce.number().int().positive().default(3600000),
  ACTIVITY_MAX_EVENTS: z.coerce.number().int().positive().default(1000),
});

export type Env = z.infer<typeof envSchema>;

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  const details = parsed.error.issues
    .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    .join("; ");
  throw new Error(`Invalid backend configuration: ${details}`);
}

export const env: Env = parsed.data;

export const apiConfig = {
  port: env.PORT,
  host: env.CODEWARDEN_API_HOST,
  corsOrigins: env.CODEWARDEN_CORS_ORIGINS.split(",")
    .map((origin) => origin.trim())
    .filter(Boolean),
  strictCors: env.CODEWARDEN_STRICT_CORS,
  publicApiUrl: env.CODEWARDEN_PUBLIC_API_URL.replace(/\/+$/, ""),
  maxErrorReportChars: 20_000,
  jobTtlMs: 3_600_000,
  maxJobs: 200,
} as const;

export const githubConfig = {
  appId: env.GITHUB_APP_ID,
  slug: env.GITHUB_APP_SLUG,
  privateKey: env.GITHUB_APP_PRIVATE_KEY.replace(/\\n/g, "\n"),
  privateKeyPath: env.GITHUB_APP_PRIVATE_KEY_PATH,
  webhookSecret: env.GITHUB_APP_WEBHOOK_SECRET,
  installAccount: env.GITHUB_APP_INSTALL_ACCOUNT,
  // Optional personal access token used for read-only GitHub API calls when no
  // App installation token is available (for example public repositories).
  apiToken: env.GITHUB_TOKEN,
} as const;

export function isGithubAppConfigured(): boolean {
  return Boolean(githubConfig.appId && (githubConfig.privateKey || githubConfig.privateKeyPath));
}

export const historyConfig = {
  enabled: env.CODEWARDEN_HISTORY_ENABLED,
  windowDays: env.CODEWARDEN_HISTORY_WINDOW_DAYS,
  maxPullRequests: env.CODEWARDEN_HISTORY_MAX_PRS,
  maxCommits: env.CODEWARDEN_HISTORY_MAX_COMMITS,
  minScore: env.CODEWARDEN_HISTORY_MIN_SCORE,
  jiraReferencePattern: env.JIRA_PROJECT_KEY_PATTERN,
} as const;

export const jiraConfig = {
  baseUrl: env.JIRA_BASE_URL.replace(/\/+$/, ""),
  cloudId: env.JIRA_CLOUD_ID,
  clientId: env.JIRA_CLIENT_ID,
  clientSecret: env.JIRA_CLIENT_SECRET,
  refreshToken: env.JIRA_REFRESH_TOKEN,
  accessToken: env.JIRA_ACCESS_TOKEN,
  oauthTokenUrl: env.JIRA_OAUTH_TOKEN_URL,
  oauthResourcesUrl: env.JIRA_OAUTH_RESOURCES_URL,
  apiToken: env.JIRA_API_TOKEN,
  apiVersion: env.JIRA_API_VERSION,
  maxTickets: env.JIRA_MAX_TICKETS,
  timeoutMs: env.JIRA_TIMEOUT_MS,
  cacheTtlMs: env.JIRA_CACHE_TTL_MS,
} as const;

export function isJiraOAuthConfigured(): boolean {
  return Boolean(
    jiraConfig.clientId &&
      jiraConfig.clientSecret &&
      (jiraConfig.refreshToken || jiraConfig.accessToken),
  );
}

export function isJiraConfigured(): boolean {
  return Boolean(jiraConfig.baseUrl && (isJiraOAuthConfigured() || jiraConfig.apiToken));
}

export const jiraOAuthConfig = {
  authorizeUrl: env.JIRA_OAUTH_AUTHORIZE_URL,
  tokenUrl: env.JIRA_OAUTH_TOKEN_URL,
  revokeUrl: env.JIRA_OAUTH_REVOKE_URL,
  resourcesUrl: env.JIRA_OAUTH_RESOURCES_URL,
  scopes: env.JIRA_OAUTH_SCOPES,
  redirectUri: env.JIRA_OAUTH_REDIRECT_URI,
} as const;

export const secretsConfig = {
  encryptionKey: env.CODEWARDEN_TOKEN_ENCRYPTION_KEY,
  stateSecret: env.CODEWARDEN_OAUTH_STATE_SECRET || env.CODEWARDEN_TOKEN_ENCRYPTION_KEY,
} as const;

/** Base URL of the web app, used for OAuth redirects back to the UI. */
export function appBaseUrl(): string {
  if (env.CODEWARDEN_APP_URL) return env.CODEWARDEN_APP_URL.replace(/\/+$/, "");
  const firstOrigin = apiConfig.corsOrigins.find((origin) => origin !== "*");
  return (firstOrigin ?? "http://localhost:5173").replace(/\/+$/, "");
}

/** True when the per-workspace Jira OAuth integration can be offered. */
export function isJiraUserIntegrationConfigured(): boolean {
  return Boolean(
    jiraConfig.clientId &&
      jiraConfig.clientSecret &&
      secretsConfig.encryptionKey &&
      secretsConfig.stateSecret,
  );
}

export const ingestConfig = {
  secret: env.CODEWARDEN_INGEST_SECRET,
  dedupeWindowMs: env.CODEWARDEN_INGEST_DEDUPE_MS,
  clusterWindowMs: 60_000,
  maxErrorsPerBatch: 5,
  maxInFlightPerWorkspace: 3,
} as const;

export const activityConfig = {
  ttlMs: env.ACTIVITY_TTL_MS,
  maxEvents: env.ACTIVITY_MAX_EVENTS,
} as const;
