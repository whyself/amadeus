import {
  redactSecretText,
  sanitizeAndRedactSingleLine,
  validateDsWebBaseUrl,
  validateDsWebUrl,
} from "./policy.ts";
import {
  DEFAULT_DS_WEB_SEARCH_COUNT,
  DEFAULT_DS_WEB_TOOLS_BASE_URL,
  DEFAULT_DS_WEB_TOOLS_MAX_RESPONSE_BYTES,
  DEFAULT_DS_WEB_TOOLS_TIMEOUT_MS,
  DsWebToolsError,
  MAX_DS_WEB_SEARCH_COUNT,
  MAX_DS_WEB_SEARCH_ORI_QUESTION_CHARS,
  MAX_DS_WEB_SEARCH_QUERY_CHARS,
} from "./types.ts";
import type {
  DsWebFetchRequest,
  DsWebFetchResponse,
  DsWebSearchRequest,
  DsWebSearchResponse,
  DsWebSearchResultItem,
  DsWebToolsApiKeyProvider,
  DsWebToolsFetchLike,
} from "./types.ts";

export interface DsWebToolsClientConfig {
  readonly apiKey: DsWebToolsApiKeyProvider;
  readonly baseUrl?: string;
  readonly allowInsecureHttpLoopback?: boolean;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly fetch?: DsWebToolsFetchLike;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function resolveEndpoint(baseUrl: string, action: "search" | "fetch"): string {
  const pathname = new URL(baseUrl).pathname.replace(/\/+$/, "");
  if (pathname.endsWith("/v1/tools") || pathname.endsWith("/tools")) {
    return `${baseUrl}/${action}`;
  }
  if (pathname.endsWith("/v1")) {
    return `${baseUrl}/tools/${action}`;
  }
  return `${baseUrl}/v1/tools/${action}`;
}

function assertPositiveInteger(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1) {
    throw new DsWebToolsError(`${label} must be a positive integer.`, {
      code: "invalid_input",
    });
  }
  return value;
}

function describeHttpStatus(status: number): string {
  switch (status) {
    case 400:
      return "Bad Request";
    case 401:
      return "Unauthorized";
    case 403:
      return "Forbidden";
    case 404:
      return "Not Found";
    case 408:
      return "Request Timeout";
    case 413:
      return "Payload Too Large";
    case 422:
      return "Unprocessable Entity";
    case 429:
      return "Rate Limited";
    case 500:
      return "Internal Server Error";
    case 502:
      return "Bad Gateway";
    case 503:
      return "Service Unavailable";
    case 504:
      return "Gateway Timeout";
    default:
      return status >= 500 ? "Upstream Server Error" : "Request Rejected";
  }
}

function hasInvalidApiKeyChars(raw: string): boolean {
  if (/\s/.test(raw)) return true;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function cancelResponseBody(response: Response): void {
  void response.body?.cancel().catch(() => {});
}

async function resolveApiKey(
  provider: DsWebToolsApiKeyProvider,
  signal: AbortSignal,
): Promise<string> {
  if (signal.aborted) {
    throw new DsWebToolsError("Request aborted while resolving API key.", {
      code: "aborted",
    });
  }

  let raw: string;
  if (typeof provider === "function") {
    let onAbort: (() => void) | null = null;
    let abortedBySignal = false;
    try {
      const abortPromise = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          abortedBySignal = true;
          reject(
            new DsWebToolsError("Request aborted while resolving API key.", {
              code: "aborted",
            }),
          );
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
      const providerPromise = Promise.resolve().then(() => provider(signal));
      void providerPromise.catch(() => {});
      raw = await Promise.race([providerPromise, abortPromise]);
    } catch {
      if (abortedBySignal || signal.aborted) {
        throw new DsWebToolsError("Request aborted while resolving API key.", {
          code: "aborted",
        });
      }
      throw new DsWebToolsError("Failed to resolve DeepSeek Web Tools API key.", {
        code: "missing_api_key",
      });
    } finally {
      if (onAbort) {
        signal.removeEventListener("abort", onAbort);
      }
    }
  } else {
    raw = provider;
  }

  if (signal.aborted) {
    throw new DsWebToolsError("Request aborted while resolving API key.", {
      code: "aborted",
    });
  }

  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw new DsWebToolsError("DeepSeek Web Tools API key is missing or empty.", {
      code: "missing_api_key",
    });
  }
  if (hasInvalidApiKeyChars(raw)) {
    throw new DsWebToolsError(
      "DeepSeek Web Tools API key must not contain whitespace or control characters.",
      { code: "invalid_input" },
    );
  }
  return raw;
}

async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  if (signal.aborted) {
    cancelResponseBody(response);
    throw new DsWebToolsError("Response read aborted.", { code: "aborted" });
  }

  const rawLength = response.headers.get("content-length")?.trim();
  if (rawLength && /^\d+$/.test(rawLength)) {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      cancelResponseBody(response);
      throw new DsWebToolsError(
        `Upstream response exceeds byte limit (${declared} > ${maxBytes} bytes).`,
        { code: "response_too_large" },
      );
    }
  }

  if (!response.body) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (signal.aborted) {
      throw new DsWebToolsError("Response read aborted.", { code: "aborted" });
    }
    if (buffer.byteLength > maxBytes) {
      throw new DsWebToolsError(
        `Upstream response exceeds byte limit (${buffer.byteLength} > ${maxBytes} bytes).`,
        { code: "response_too_large" },
      );
    }
    return buffer;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  const onAbort = (): void => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (true) {
      if (signal.aborted) {
        void reader.cancel().catch(() => {});
        throw new DsWebToolsError("Response read aborted.", { code: "aborted" });
      }
      const { done, value } = await reader.read();
      if (signal.aborted) {
        void reader.cancel().catch(() => {});
        throw new DsWebToolsError("Response read aborted.", { code: "aborted" });
      }
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new DsWebToolsError(
          `Upstream response exceeds byte limit (>${maxBytes} bytes).`,
          { code: "response_too_large" },
        );
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }

  if (signal.aborted) {
    throw new DsWebToolsError("Response read aborted.", { code: "aborted" });
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const bytes = await readBoundedBytes(response, maxBytes, signal);
  return new TextDecoder("utf-8").decode(bytes);
}

function parseSearchResponse(payload: unknown, secrets: readonly string[]): DsWebSearchResponse {
  if (!isPlainRecord(payload)) {
    throw new DsWebToolsError("Invalid search response: expected JSON object.", {
      code: "invalid_response",
    });
  }
  const rawResults = payload["results"];
  if (!Array.isArray(rawResults)) {
    throw new DsWebToolsError('Invalid search response: missing "results" array.', {
      code: "invalid_response",
    });
  }

  const results: DsWebSearchResultItem[] = [];
  for (let i = 0; i < rawResults.length; i++) {
    const item = rawResults[i];
    if (!isPlainRecord(item)) {
      throw new DsWebToolsError(
        `Invalid search response: results[${i}] must be an object.`,
        { code: "invalid_response" },
      );
    }

    const url = item["url"];
    if (typeof url !== "string" || url.trim().length === 0) {
      throw new DsWebToolsError(
        `Invalid search response: results[${i}].url must be a non-empty string.`,
        { code: "invalid_response" },
      );
    }

    const title = item["title"];
    if (title !== undefined && title !== null && typeof title !== "string") {
      throw new DsWebToolsError(
        `Invalid search response: results[${i}].title must be a string.`,
        { code: "invalid_response" },
      );
    }

    const snippet = item["snippet"];
    if (snippet !== undefined && snippet !== null && typeof snippet !== "string") {
      throw new DsWebToolsError(
        `Invalid search response: results[${i}].snippet must be a string.`,
        { code: "invalid_response" },
      );
    }

    const summary = item["summary"];
    if (summary !== undefined && summary !== null && typeof summary !== "string") {
      throw new DsWebToolsError(
        `Invalid search response: results[${i}].summary must be a string.`,
        { code: "invalid_response" },
      );
    }

    const rerankScore = item["rerank_score"];
    if (
      rerankScore !== undefined &&
      rerankScore !== null &&
      (typeof rerankScore !== "number" || !Number.isFinite(rerankScore))
    ) {
      throw new DsWebToolsError(
        `Invalid search response: results[${i}].rerank_score must be a finite number.`,
        { code: "invalid_response" },
      );
    }

    const content = item["content"];
    if (content !== undefined && content !== null && typeof content !== "string") {
      throw new DsWebToolsError(
        `Invalid search response: results[${i}].content must be a string.`,
        { code: "invalid_response" },
      );
    }

    const urlSecrets = [
      ...secrets,
      ...secrets.map((s) => s.trim().toLowerCase()).filter((s) => s.length > 0),
    ];
    const trimmedUrl = url.trim();
    let finalUrl: string;
    try {
      const normalized = validateDsWebUrl(trimmedUrl).normalizedUrl;
      const schemeSep = normalized.indexOf("://");
      if (schemeSep >= 0) {
        const schemePrefix = normalized.slice(0, schemeSep + 3);
        const rest = normalized.slice(schemeSep + 3);
        finalUrl = `${schemePrefix}${redactSecretText(rest, urlSecrets)}`;
      } else {
        finalUrl = redactSecretText(normalized, urlSecrets);
      }
    } catch {
      finalUrl = "invalid:";
    }

    results.push({
      title: typeof title === "string" ? redactSecretText(title, secrets) : "",
      url: finalUrl,
      snippet: typeof snippet === "string" ? redactSecretText(snippet, secrets) : "",
      summary: typeof summary === "string" ? redactSecretText(summary, secrets) : "",
      ...(typeof rerankScore === "number" ? { rerankScore } : {}),
      ...(typeof content === "string" ? { content: redactSecretText(content, secrets) } : {}),
    });
  }

  return { results };
}

function parseFetchResponse(payload: unknown, secrets: readonly string[]): DsWebFetchResponse {
  if (!isPlainRecord(payload)) {
    throw new DsWebToolsError("Invalid fetch response: expected JSON object.", {
      code: "invalid_response",
    });
  }

  const content = payload["content"];
  if (typeof content !== "string") {
    throw new DsWebToolsError('Invalid fetch response: "content" must be a string.', {
      code: "invalid_response",
    });
  }

  const title = payload["title"];
  if (title !== undefined && title !== null && typeof title !== "string") {
    throw new DsWebToolsError('Invalid fetch response: "title" must be a string.', {
      code: "invalid_response",
    });
  }

  return {
    title: typeof title === "string" ? redactSecretText(title, secrets) : "",
    content: redactSecretText(content, secrets),
  };
}

export class DsWebToolsClient {
  readonly baseUrl: string;
  readonly timeoutMs: number;
  readonly maxResponseBytes: number;
  private readonly apiKeyProvider: DsWebToolsApiKeyProvider;
  private readonly fetchImpl: DsWebToolsFetchLike;

  constructor(config: DsWebToolsClientConfig) {
    this.apiKeyProvider = config.apiKey;
    this.baseUrl = validateDsWebBaseUrl(config.baseUrl ?? DEFAULT_DS_WEB_TOOLS_BASE_URL, {
      ...(config.allowInsecureHttpLoopback !== undefined
        ? { allowHttpLoopback: config.allowInsecureHttpLoopback }
        : {}),
    });
    this.timeoutMs = assertPositiveInteger(
      config.timeoutMs ?? DEFAULT_DS_WEB_TOOLS_TIMEOUT_MS,
      "timeoutMs",
    );
    this.maxResponseBytes = assertPositiveInteger(
      config.maxResponseBytes ?? DEFAULT_DS_WEB_TOOLS_MAX_RESPONSE_BYTES,
      "maxResponseBytes",
    );
    this.fetchImpl = config.fetch ?? ((input, init) => fetch(input, init));
  }

  async search(request: DsWebSearchRequest, signal: AbortSignal): Promise<DsWebSearchResponse> {
    if (typeof request.query !== "string") {
      throw new DsWebToolsError("Search query must be a string.", { code: "invalid_input" });
    }
    const query = request.query.trim();
    if (query.length === 0) {
      throw new DsWebToolsError("Search query must be non-empty.", { code: "invalid_input" });
    }
    if (query.length > MAX_DS_WEB_SEARCH_QUERY_CHARS) {
      throw new DsWebToolsError(
        `Search query exceeds maximum allowed length (${MAX_DS_WEB_SEARCH_QUERY_CHARS} characters).`,
        { code: "invalid_input" },
      );
    }

    const count = request.count ?? DEFAULT_DS_WEB_SEARCH_COUNT;
    if (!Number.isInteger(count) || count < 1 || count > MAX_DS_WEB_SEARCH_COUNT) {
      throw new DsWebToolsError(
        `Search count must be an integer between 1 and ${MAX_DS_WEB_SEARCH_COUNT}.`,
        { code: "invalid_input" },
      );
    }

    const body: Record<string, unknown> = {
      query,
      count,
      need_content: request.needContent === true,
    };

    if (request.oriQuestion !== undefined) {
      if (typeof request.oriQuestion !== "string") {
        throw new DsWebToolsError("oriQuestion must be a string.", { code: "invalid_input" });
      }
      const trimmedOri = request.oriQuestion.trim();
      if (trimmedOri.length > MAX_DS_WEB_SEARCH_ORI_QUESTION_CHARS) {
        throw new DsWebToolsError(
          `oriQuestion exceeds maximum allowed length (${MAX_DS_WEB_SEARCH_ORI_QUESTION_CHARS} characters).`,
          { code: "invalid_input" },
        );
      }
      if (trimmedOri.length > 0) {
        body["ori_question"] = trimmedOri;
      }
    }

    if (request.localization !== undefined) {
      if (typeof request.localization !== "string") {
        throw new DsWebToolsError("localization must be a string.", { code: "invalid_input" });
      }
      const trimmedLoc = request.localization.trim();
      if (trimmedLoc.length > 0) {
        body["localization"] = trimmedLoc;
      }
    }

    const { payload, usedApiKey } = await this.postJson(
      resolveEndpoint(this.baseUrl, "search"),
      body,
      signal,
    );
    return parseSearchResponse(payload, [usedApiKey]);
  }

  async fetchPage(request: DsWebFetchRequest, signal: AbortSignal): Promise<DsWebFetchResponse> {
    const validated = validateDsWebUrl(request.url);
    const { payload, usedApiKey } = await this.postJson(
      resolveEndpoint(this.baseUrl, "fetch"),
      { url: validated.normalizedUrl },
      signal,
    );
    return parseFetchResponse(payload, [usedApiKey]);
  }

  private async postJson(
    endpoint: string,
    body: Readonly<Record<string, unknown>>,
    upstreamSignal: AbortSignal,
  ): Promise<{ readonly payload: unknown; readonly usedApiKey: string }> {
    if (upstreamSignal.aborted) {
      throw new DsWebToolsError("DeepSeek Web Tools request was aborted.", { code: "aborted" });
    }

    const requestController = new AbortController();
    let timedOut = false;
    const onUpstreamAbort = (): void => {
      requestController.abort();
    };
    upstreamSignal.addEventListener("abort", onUpstreamAbort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      requestController.abort();
    }, this.timeoutMs);

    let apiKey = "";
    try {
      try {
        apiKey = await resolveApiKey(this.apiKeyProvider, requestController.signal);
      } catch (error) {
        if (timedOut) {
          throw new DsWebToolsError(
            `DeepSeek Web Tools request timed out after ${this.timeoutMs}ms.`,
            { code: "timeout" },
          );
        }
        throw error;
      }

      if (timedOut) {
        throw new DsWebToolsError(
          `DeepSeek Web Tools request timed out after ${this.timeoutMs}ms.`,
          { code: "timeout" },
        );
      }
      if (upstreamSignal.aborted) {
        throw new DsWebToolsError("DeepSeek Web Tools request was aborted.", { code: "aborted" });
      }

      let response: Response;
      try {
        response = await this.fetchImpl(endpoint, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(body),
          redirect: "error",
          signal: requestController.signal,
        });
      } catch (error) {
        if (timedOut) {
          throw new DsWebToolsError(
            `DeepSeek Web Tools request timed out after ${this.timeoutMs}ms.`,
            { code: "timeout" },
          );
        }
        if (upstreamSignal.aborted) {
          throw new DsWebToolsError("DeepSeek Web Tools request was aborted.", {
            code: "aborted",
          });
        }
        const detail = sanitizeAndRedactSingleLine(
          error instanceof Error ? error.message : String(error),
          [apiKey],
          240,
        );
        throw new DsWebToolsError(`DeepSeek Web Tools network error: ${detail}`, {
          code: "network_error",
        });
      }

      if (timedOut) {
        cancelResponseBody(response);
        throw new DsWebToolsError(
          `DeepSeek Web Tools request timed out after ${this.timeoutMs}ms.`,
          { code: "timeout" },
        );
      }
      if (upstreamSignal.aborted) {
        cancelResponseBody(response);
        throw new DsWebToolsError("DeepSeek Web Tools request was aborted.", { code: "aborted" });
      }

      if (!response.ok) {
        cancelResponseBody(response);
        throw new DsWebToolsError(
          `DeepSeek Web Tools HTTP ${response.status} (${describeHttpStatus(response.status)})`,
          { code: "http_error", statusCode: response.status },
        );
      }

      let rawText: string;
      try {
        rawText = await readBoundedText(response, this.maxResponseBytes, requestController.signal);
      } catch (error) {
        if (timedOut) {
          throw new DsWebToolsError(
            `DeepSeek Web Tools request timed out after ${this.timeoutMs}ms.`,
            { code: "timeout" },
          );
        }
        if (error instanceof DsWebToolsError) {
          throw new DsWebToolsError(
            sanitizeAndRedactSingleLine(error.message, [apiKey], 280),
            {
              code: error.code,
              ...(error.statusCode !== undefined ? { statusCode: error.statusCode } : {}),
            },
          );
        }
        if (upstreamSignal.aborted) {
          throw new DsWebToolsError("DeepSeek Web Tools request was aborted.", {
            code: "aborted",
          });
        }
        const detail = sanitizeAndRedactSingleLine(
          error instanceof Error ? error.message : String(error),
          [apiKey],
          240,
        );
        throw new DsWebToolsError(`DeepSeek Web Tools read error: ${detail}`, {
          code: "network_error",
        });
      }

      if (timedOut) {
        throw new DsWebToolsError(
          `DeepSeek Web Tools request timed out after ${this.timeoutMs}ms.`,
          { code: "timeout" },
        );
      }
      if (upstreamSignal.aborted) {
        throw new DsWebToolsError("DeepSeek Web Tools request was aborted.", { code: "aborted" });
      }

      try {
        return { payload: JSON.parse(rawText), usedApiKey: apiKey };
      } catch {
        throw new DsWebToolsError("Invalid upstream response: body is not valid JSON.", {
          code: "invalid_response",
        });
      }
    } finally {
      clearTimeout(timer);
      upstreamSignal.removeEventListener("abort", onUpstreamAbort);
    }
  }
}
