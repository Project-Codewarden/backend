import { ChatGroq } from "@langchain/groq";
import { createMiddleware } from "langchain";
import { env } from "./config/env.js";
import { logger } from "./lib/logger.js";

export const DEFAULT_MODEL = env.CODEWARDEN_MODEL;
const TPM_LIMIT = env.CODEWARDEN_TPM_LIMIT;
const TPM_SAFETY_RATIO = 0.8;
const WINDOW_MS = 60_000;
const CHARS_PER_TOKEN = 3.5;

export interface LLMOptions {
  model?: string;
  temperature?: number;
  maxRetries?: number;
  reasoningEffort?: string;
}

export function createLLM(options: LLMOptions = {}): ChatGroq {
  return new ChatGroq({
    model: options.model ?? DEFAULT_MODEL,
    temperature: options.temperature ?? 0,
    maxTokens: undefined,
    maxRetries: options.maxRetries ?? 5,
    reasoningEffort: (options.reasoningEffort ?? env.CODEWARDEN_REASONING_EFFORT) as
      | "default"
      | "low"
      | "medium"
      | "high"
      | "none",
  });
}

export function isRateLimitError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { status?: number; response?: { status?: number }; message?: string };
  const status = candidate.status ?? candidate.response?.status;
  return status === 429 || /rate.?limit|429|too many requests|tokens per minute/i.test(candidate.message ?? "");
}

export function isToolParseError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { status?: number; response?: { status?: number }; message?: string; code?: string; error?: { code?: string } };
  const status = candidate.status ?? candidate.response?.status;
  const message = candidate.message ?? "";
  const code = String(candidate.code ?? candidate.error?.code ?? "");
  return status === 400 && (/tool_use_failed/i.test(code) || /failed to parse tool call/i.test(message) || /tool_use_failed/i.test(message));
}

function isRetryableError(error: unknown): boolean {
  return isRateLimitError(error) || isToolParseError(error);
}

export function getUnregisteredToolCall(error: unknown): {
  attemptedToolName: string;
  providerCode?: string;
} | null {
  if (!error || typeof error !== "object") return null;

  const candidate = error as {
    message?: unknown;
    error?: { code?: unknown };
  };
  const message = typeof candidate.message === "string" ? candidate.message : "";
  const match = /attempted to call tool ['"]([a-zA-Z0-9_-]{1,64})['"] which was not in request\.tools/i.exec(
    message,
  );
  if (!match) return null;

  const providerCode =
    (typeof candidate.error?.code === "string" ? candidate.error.code : undefined) ??
    /["']code["']\s*:\s*["']([a-zA-Z0-9_-]{1,80})["']/i.exec(message)?.[1];

  return {
    attemptedToolName: match[1],
    ...(providerCode ? { providerCode } : {}),
  };
}

function summarizeToolParseError(message: string, code: string): string {
  if (/unknown tool|tool.{0,20}not found/i.test(message)) return "unknown tool name";
  if (/failed to parse tool call|invalid json|json syntax/i.test(message)) return "tool-call JSON parsing failed";
  if (/invalid tool call arguments|schema validation|argument.{0,20}(required|invalid)/i.test(message)) {
    return "tool-call arguments failed validation";
  }
  if (/tool_use_failed/i.test(code) || /tool_use_failed/i.test(message)) return "provider reported tool_use_failed";
  return "unclassified tool-call parsing error";
}

function retryDiagnostics(error: unknown): Record<string, unknown> {
  if (!error || typeof error !== "object") return { errorType: typeof error };

  const candidate = error as {
    name?: unknown;
    status?: unknown;
    response?: { status?: unknown };
    message?: unknown;
    code?: unknown;
    error?: { code?: unknown };
  };
  const code = String(candidate.code ?? candidate.error?.code ?? "");
  const message = typeof candidate.message === "string" ? candidate.message : "";
  const status = candidate.status ?? candidate.response?.status;

  return {
    errorName: typeof candidate.name === "string" ? candidate.name : undefined,
    providerStatus: typeof status === "number" ? status : undefined,
    errorCode: typeof candidate.code === "string" ? candidate.code : undefined,
    providerCode: typeof candidate.error?.code === "string" ? candidate.error.code : undefined,
    errorSummary: summarizeToolParseError(message, code),
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withRateLimitRetry<T>(
  operation: () => Promise<T>,
  options: {
    maxAttempts?: number;
    baseDelayMs?: number;
    label?: string;
    shouldRetry?: (error: unknown) => boolean;
  } = {},
): Promise<T> {
  const {
    maxAttempts = 6,
    baseDelayMs = 5000,
    label = "LLM call",
    shouldRetry = isRetryableError,
  } = options;
  let lastError: unknown;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!shouldRetry(error) || attempt === maxAttempts) throw error;
      const rateLimited = isRateLimitError(error);
      const wait = rateLimited
        ? baseDelayMs * attempt + Math.floor(Math.random() * 2000)
        : 1000 + Math.floor(Math.random() * 1000);
      logger.warn(`${label}: retrying after transient error`, {
        waitMs: wait,
        attempt,
        maxAttempts,
        reason: rateLimited ? "rate_limit" : "tool_parse",
        ...(!rateLimited ? retryDiagnostics(error) : {}),
      });
      await sleep(wait);
    }
  }
  throw lastError;
}

export function estimateTokens(value: unknown): number {
  if (typeof value === "string") return Math.ceil(value.length / CHARS_PER_TOKEN);
  if (Array.isArray(value)) return value.reduce<number>((total, item) => total + estimateTokens(item), 0);
  if (value && typeof value === "object") {
    return Object.values(value).reduce<number>((total, item) => total + estimateTokens(item), 0);
  }
  return 0;
}

interface TokenEvent {
  at: number;
  tokens: number;
}

export class TokenPacer {
  private readonly budget: number;
  private readonly events: TokenEvent[] = [];

  constructor(
    private readonly options: { limit?: number; safetyRatio?: number; windowMs?: number } = {},
  ) {
    this.budget = Math.floor((options.limit ?? TPM_LIMIT) * (options.safetyRatio ?? TPM_SAFETY_RATIO));
  }

  private prune(now = Date.now()): void {
    const window = this.options.windowMs ?? WINDOW_MS;
    while (this.events.length && now - this.events[0].at >= window) this.events.shift();
  }

  used(now = Date.now()): number {
    this.prune(now);
    return this.events.reduce((total, event) => total + event.tokens, 0);
  }

  record(tokens: number, now = Date.now()): void {
    if (tokens <= 0) return;
    this.events.push({ tokens, at: now });
    this.prune(now);
  }

  async wait(estimatedTokens = 0): Promise<void> {
    for (;;) {
      const now = Date.now();
      const used = this.used(now);
      if (used + estimatedTokens <= this.budget || this.events.length === 0) return;
      const oldest = this.events[0];
      const waitMs = Math.max(1000, oldest.at + (this.options.windowMs ?? WINDOW_MS) - now + 500);
      logger.warn("token pacer is waiting for quota", { used, budget: this.budget, waitMs });
      await sleep(waitMs);
    }
  }
}

export function createThrottleMiddleware(pacer: TokenPacer): ReturnType<typeof createMiddleware> {
  return createMiddleware({
    name: "codewarden-token-pacer",
    wrapModelCall: async (request: any, handler: any) => {
      const estimate =
        estimateTokens(request?.messages) + estimateTokens(request?.systemPrompt);
      await pacer.wait(estimate);
      const response = await handler(request);
      const usage = response?.usage_metadata as
        | { input_tokens?: number; output_tokens?: number }
        | undefined;
      if (usage?.input_tokens) {
        pacer.record(usage.input_tokens + (usage.output_tokens ?? 0));
      }
      return response;
    },
  });
}

export { TPM_LIMIT };
