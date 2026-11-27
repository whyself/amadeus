import { createHash } from "node:crypto";

export type ProviderProtocol =
  | "anthropic-messages"
  | "openai-completions"
  | "openai-responses";

export type ReasoningEffort = string;

export type OpenAiCompletionsReasoningDialect = "openai" | "deepseek";

export type OpenAiCompletionsMaxTokensField = "max_tokens" | "max_completion_tokens";

export type AnthropicThinkingMode = "budget" | "adaptive";

export type AnthropicNativeWebToolsDialect = "standard" | "deepseek";

export type OpenAiReasoningSummary = "auto" | "concise" | "detailed";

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
  readonly reasoningEffort?: ReasoningEffort;
  readonly allowInsecureHttp?: boolean;
  readonly retry?: Partial<RetryPolicy>;
  readonly retryInternals?: RetryInternals;
  readonly fetch?: FetchLike;
}

export interface AnthropicProviderConfig extends BaseProviderConfig {
  readonly protocol: "anthropic-messages";
  readonly anthropicVersion?: string;
  readonly nativeWebSearch?: boolean;
  readonly nativeWebFetch?: boolean;
  readonly nativeWebToolsDialect?: AnthropicNativeWebToolsDialect;
  readonly thinkingMode?: AnthropicThinkingMode;
  readonly thinkingBudgets?: Readonly<Record<string, number>>;
}

export interface OpenAiCompletionsProviderConfig extends BaseProviderConfig {
  readonly protocol: "openai-completions";
  readonly includeUsage?: boolean;
  readonly sendReasoningContent?: boolean;
  readonly reasoningDialect?: OpenAiCompletionsReasoningDialect;
  readonly maxTokensField?: OpenAiCompletionsMaxTokensField;
}

export interface OpenAiResponsesProviderConfig extends BaseProviderConfig {
  readonly protocol: "openai-responses";
  readonly promptCacheKey?: string;
  readonly nativeWebSearch?: boolean;
  readonly reasoningSummary?: OpenAiReasoningSummary;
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

export const REASONING_EFFORT_RE = /^[a-z][a-z0-9_-]{0,31}$/;

export const DEFAULT_ANTHROPIC_THINKING_BUDGETS: Readonly<Record<string, number>> = Object.freeze({
  on: 8_192,
  low: 2_048,
  medium: 8_192,
  high: 16_384,
  xhigh: 32_768,
  max: 32_768,
});

export const ANTHROPIC_ADAPTIVE_EFFORTS: ReadonlySet<string> = new Set([
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const RESERVED_HEADER_NAMES = new Set([
  "authorization",
  "x-api-key",
  "anthropic-version",
  "content-type",
]);

const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);

export function isValidReasoningEffort(value: string): boolean {
  return REASONING_EFFORT_RE.test(value);
}

export function assertValidReasoningEffort(value: string, label = "reasoningEffort"): string {
  const trimmed = value.trim();
  if (!REASONING_EFFORT_RE.test(trimmed)) {
    throw new Error(
      `Invalid ${label} "${trimmed}": expected lowercase identifier matching ${REASONING_EFFORT_RE.source}.`,
    );
  }
  return trimmed;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return (
    lower === "localhost" ||
    lower === "::1" ||
    lower === "0:0:0:0:0:0:0:1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(lower)
  );
}

export function assertNoReservedHeaderConflict(
  headers: Readonly<Record<string, string>> | undefined,
): void {
  if (!headers) return;
  for (const key of Object.keys(headers)) {
    const lower = key.trim().toLowerCase();
    if (RESERVED_HEADER_NAMES.has(lower)) {
      throw new Error(
        `Invalid provider headers: custom header "${key}" conflicts with reserved header "${lower}".`,
      );
    }
  }
}

function addSecretVariants(target: Set<string>, raw: string): void {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return;
  target.add(trimmed);
  const jsonEscaped = JSON.stringify(trimmed).slice(1, -1);
  if (jsonEscaped.length > 0) {
    target.add(jsonEscaped);
  }
  try {
    const uriEncoded = encodeURIComponent(trimmed);
    if (uriEncoded.length > 0) {
      target.add(uriEncoded);
    }
  } catch {
    void 0;
  }
}

export function collectProviderSecretValues(
  apiKey: string,
  headers?: Readonly<Record<string, string>>,
): readonly string[] {
  const unique = new Set<string>();
  addSecretVariants(unique, apiKey);
  if (headers) {
    for (const rawVal of Object.values(headers)) {
      addSecretVariants(unique, rawVal);
    }
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

export function redactProviderSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length > 0 && out.includes(secret)) {
      out = out.replaceAll(secret, "[REDACTED]");
    }
  }
  out = out.replace(/(authorization\s*[:=]\s*bearer\s+)[^\s"',;]+/gi, "$1[REDACTED]");
  out = out.replace(/(x-api-key\s*[:=]\s*)[^\s"',;]+/gi, "$1[REDACTED]");
  return out;
}

export function formatSanitizedErrorMessage(error: unknown, secrets: readonly string[]): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactProviderSecrets(raw, secrets);
}

export function sanitizeUpstreamErrorToken(
  token: string | undefined,
  knownValues: ReadonlySet<string>,
): string | undefined {
  if (!token) return undefined;
  return knownValues.has(token) ? token : undefined;
}

export function sanitizeCredentialError(error: unknown, secrets: readonly string[]): Error {
  if (error instanceof ProviderError) {
    return new ProviderError(redactProviderSecrets(error.message, secrets), {
      code: error.code,
      protocol: error.protocol,
      retryable: error.retryable,
      ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    });
  }
  return new Error(formatSanitizedErrorMessage(error, secrets));
}

export function sanitizeProviderThrownError(
  error: unknown,
  protocol: ProviderProtocol,
  secrets: readonly string[],
  fallbackLabel: string,
  fallbackCode: ProviderErrorCode = "stream_error",
  fallbackRetryable = true,
): Error {
  if (error instanceof ProviderError) {
    return new ProviderError(redactProviderSecrets(error.message, secrets), {
      code: error.code,
      protocol: error.protocol,
      retryable: error.retryable,
      ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
    });
  }
  return new ProviderError(
    `${fallbackLabel}: ${formatSanitizedErrorMessage(error, secrets)}`,
    {
      code: fallbackCode,
      protocol,
      retryable: fallbackRetryable,
    },
  );
}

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

export interface ProviderBaseUrlValidationOptions {
  readonly allowInsecureHttp?: boolean;
}

export function validateBaseUrl(
  baseUrl: string,
  options?: ProviderBaseUrlValidationOptions,
): string {
  const trimmed = baseUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid provider baseUrl: must be a valid HTTP(S) URL.");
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
      `Invalid provider baseUrl (host="${parsed.hostname || "unknown"}"): must be an HTTP(S) root without credentials, query, or fragment.`,
    );
  }
  if (
    parsed.protocol === "http:" &&
    !isLoopbackHostname(parsed.hostname) &&
    options?.allowInsecureHttp !== true
  ) {
    throw new Error(
      `Insecure provider baseUrl (host="${parsed.hostname}"): plain HTTP is only allowed for loopback hosts unless allowInsecureHttp is enabled.`,
    );
  }
  return trimmed.replace(/\/+$/, "");
}

export function resolveProviderEndpoint(
  baseUrl: string,
  protocol: ProviderProtocol,
  options?: ProviderBaseUrlValidationOptions,
): string {
  const base = validateBaseUrl(baseUrl, options);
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

export function computeEndpointDigest(
  baseUrl: string,
  protocol: ProviderProtocol,
  options?: ProviderBaseUrlValidationOptions,
): string {
  const normalized = resolveProviderEndpoint(baseUrl, protocol, options);
  return createHash("sha256").update(normalized).digest("hex").slice(0, 12);
}

export async function fetchWithRedirectGuard(
  fetchFn: FetchLike,
  endpoint: string,
  init: RequestInit,
  protocol: ProviderProtocol,
): Promise<Response> {
  const response = await fetchFn(endpoint, {
    ...init,
    redirect: "manual",
  });
  if (response.status >= 300 && response.status < 400) {
    const location = response.headers.get("location");
    if (location) {
      let targetUrl: URL | null = null;
      try {
        targetUrl = new URL(location, endpoint);
      } catch {
        targetUrl = null;
      }
      const origin = new URL(endpoint).origin;
      if (!targetUrl || targetUrl.origin !== origin) {
        throw new ProviderError(
          `Blocked cross-origin HTTP redirect (${response.status}) for authenticated request.`,
          {
            code: "http_error",
            protocol,
            retryable: false,
            statusCode: response.status,
          },
        );
      }
    }
    throw new ProviderError(
      `Unexpected HTTP redirect (${response.status}) from provider endpoint.`,
      {
        code: "http_error",
        protocol,
        retryable: false,
        statusCode: response.status,
      },
    );
  }
  return response;
}

export async function resolveApiKey(
  apiKey: ApiKeyProvider,
  signal: AbortSignal,
): Promise<string> {
  return typeof apiKey === "function" ? await apiKey(signal) : apiKey;
}

export async function readResponseErrorText(
  response: Response,
  secrets: readonly string[] = [],
): Promise<string> {
  try {
    const raw = (await response.text()).trim();
    const redacted = redactProviderSecrets(raw, secrets);
    return redacted.length > 400 ? `${redacted.slice(0, 400)}...` : redacted;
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
