export type ProviderProtocol =
  | "anthropic-messages"
  | "openai-completions"
  | "openai-responses";

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type ApiKeyProvider = string | ((signal: AbortSignal) => string | Promise<string>);

export interface RetryPolicy {
  readonly maxRetries: number;
  readonly initialDelayMs: number;
  readonly maxDelayMs: number;
  readonly jitterRatio: number;
}

export interface RetryInternals {
  readonly sleep?: (delayMs: number, signal: AbortSignal) => Promise<boolean>;
  readonly random?: () => number;
}

export interface BaseProviderConfig {
  readonly baseUrl: string;
  readonly apiKey: ApiKeyProvider;
  readonly modelId: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly maxOutputTokens?: number;
  readonly temperature?: number;
  readonly retry?: Partial<RetryPolicy>;
  readonly retryInternals?: RetryInternals;
  readonly fetch?: FetchLike;
}

export interface AnthropicProviderConfig extends BaseProviderConfig {
  readonly protocol: "anthropic-messages";
  readonly anthropicVersion?: string;
  readonly nativeWebSearch?: boolean;
}

export interface OpenAiCompletionsProviderConfig extends BaseProviderConfig {
  readonly protocol: "openai-completions";
  readonly includeUsage?: boolean;
  readonly sendReasoningContent?: boolean;
}

export interface OpenAiResponsesProviderConfig extends BaseProviderConfig {
  readonly protocol: "openai-responses";
  readonly promptCacheKey?: string;
  readonly nativeWebSearch?: boolean;
}

export type ModelProviderConfig =
  | AnthropicProviderConfig
  | OpenAiCompletionsProviderConfig
  | OpenAiResponsesProviderConfig;

export type ProviderErrorCode =
  | "http_error"
  | "network_error"
  | "invalid_response"
  | "stream_error";

export interface ProviderErrorOptions {
  readonly code: ProviderErrorCode;
  readonly protocol: ProviderProtocol;
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly cause?: unknown;
}

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly protocol: ProviderProtocol;
  readonly retryable: boolean;
  readonly statusCode: number | undefined;
  readonly retryAfterMs: number | undefined;

  constructor(message: string, options: ProviderErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ProviderError";
    this.code = options.code;
    this.protocol = options.protocol;
    this.retryable = options.retryable;
    this.statusCode = options.statusCode;
    this.retryAfterMs = options.retryAfterMs;
  }
}

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);

export function isRetryableHttpStatus(status: number): boolean {
  return RETRYABLE_HTTP_STATUSES.has(status);
}

export function parseRetryAfterMs(
  headerValue: string | null,
  nowMs: number = Date.now(),
): number | undefined {
  if (!headerValue) return undefined;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return undefined;

  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1_000);
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }

  return undefined;
}

export function validateBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid provider baseUrl "${baseUrl}": must be a valid HTTP(S) URL.`);
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username.length > 0 ||
    parsed.password.length > 0 ||
    parsed.search.length > 0 ||
    parsed.hash.length > 0 ||
    trimmed.includes("?") ||
    trimmed.includes("#")
  ) {
    throw new Error(
      `Invalid provider baseUrl "${baseUrl}": must be an HTTP(S) root without credentials, query, or fragment.`,
    );
  }
  return trimmed.replace(/\/+$/, "");
}

export function resolveProviderEndpoint(baseUrl: string, protocol: ProviderProtocol): string {
  const base = validateBaseUrl(baseUrl);
  const pathname = new URL(base).pathname.replace(/\/+$/, "");

  switch (protocol) {
    case "anthropic-messages":
      if (pathname.endsWith("/messages")) return base;
      if (pathname.endsWith("/v1")) return `${base}/messages`;
      return `${base}/v1/messages`;
    case "openai-completions":
      if (pathname.endsWith("/chat/completions")) return base;
      return `${base}/chat/completions`;
    case "openai-responses":
      if (pathname.endsWith("/responses")) return base;
      return `${base}/responses`;
  }
}

export async function resolveApiKey(
  apiKey: ApiKeyProvider,
  signal: AbortSignal,
): Promise<string> {
  return typeof apiKey === "function" ? await apiKey(signal) : apiKey;
}

export async function readResponseErrorText(response: Response): Promise<string> {
  try {
    const text = (await response.text()).trim();
    return text.length > 400 ? `${text.slice(0, 400)}...` : text;
  } catch {
    return "";
  }
}

export function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

export function readNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function readRecord(
  record: Record<string, unknown>,
  key: string,
): Record<string, unknown> | undefined {
  const value = record[key];
  return isJsonRecord(value) ? value : undefined;
}

export function readArray(record: Record<string, unknown>, key: string): readonly unknown[] | undefined {
  const value = record[key];
  return Array.isArray(value) ? value : undefined;
}
