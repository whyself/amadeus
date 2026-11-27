import { sanitizeServerToolActivity } from "../core/stream-accumulator.ts";
import { MAX_SERVER_ACTIVITIES_PER_TURN } from "../core/types.ts";
import type {
  ImageInput,
  LlmMessage,
  LlmStopReason,
  LlmStreamChunk,
  LlmUsage,
  ModelProvider,
  ModelStreamParams,
  ServerToolActivity,
  ServerToolKind,
  ServerToolPhase,
  ServerToolSourceRef,
  SystemBlock,
  ToolSchema,
} from "../core/types.ts";
import { parseSseStream } from "./sse.ts";
import {
  assertNoReservedHeaderConflict,
  assertValidReasoningEffort,
  collectProviderSecretValues,
  computeEndpointDigest,
  fetchWithRedirectGuard,
  isJsonRecord,
  isRetryableHttpStatus,
  parseRetryAfterMs,
  ProviderError,
  readArray,
  readNumber,
  readRecord,
  readResponseErrorText,
  readString,
  redactProviderSecrets,
  resolveApiKey,
  resolveProviderEndpoint,
  sanitizeCredentialError,
  sanitizeProviderThrownError,
  sanitizeUpstreamErrorToken,
} from "./types.ts";
import type { OpenAiResponsesProviderConfig } from "./types.ts";

function encodeInstructions(blocks: readonly SystemBlock[]): string {
  return blocks
    .map((block) => block.text)
    .filter((text) => text.length > 0)
    .join("\n\n");
}

function encodeResponsesImagePart(image: ImageInput): Record<string, unknown> {
  return {
    type: "input_image",
    image_url: `data:${image.mediaType};base64,${image.dataBase64}`,
  };
}

function encodeInputItems(
  messages: readonly LlmMessage[],
  modelId: string,
  endpointDigest: string,
): readonly Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];

  for (const msg of messages) {
    switch (msg.role) {
      case "user":
        if (msg.images && msg.images.length > 0) {
          const parts: Record<string, unknown>[] = [];
          if (msg.content.length > 0) {
            parts.push({ type: "input_text", text: msg.content });
          }
          for (const image of msg.images) {
            parts.push(encodeResponsesImagePart(image));
          }
          items.push({ type: "message", role: "user", content: parts });
        } else {
          items.push({ type: "message", role: "user", content: msg.content });
        }
        break;
      case "assistant": {
        const opaque = msg.providerReasoning;
        if (
          opaque &&
          opaque.protocol === "openai-responses" &&
          opaque.modelId === modelId &&
          opaque.endpointDigest === endpointDigest
        ) {
          for (const rawItem of opaque.blocks) {
            if (rawItem["type"] === "reasoning") {
              items.push({ ...rawItem });
            }
          }
        }
        if (msg.content.length > 0) {
          items.push({ type: "message", role: "assistant", content: msg.content });
        }
        if (msg.toolCalls) {
          for (const call of msg.toolCalls) {
            items.push({
              type: "function_call",
              call_id: call.id,
              name: call.name,
              arguments: call.argumentsJson,
            });
          }
        }
        break;
      }
      case "tool":
        if (msg.images && msg.images.length > 0) {
          const parts: Record<string, unknown>[] = [];
          if (msg.content.length > 0) {
            parts.push({ type: "input_text", text: msg.content });
          }
          for (const image of msg.images) {
            parts.push(encodeResponsesImagePart(image));
          }
          items.push({
            type: "function_call_output",
            call_id: msg.callId,
            output: parts,
          });
        } else {
          items.push({
            type: "function_call_output",
            call_id: msg.callId,
            output: msg.content,
          });
        }
        break;
    }
  }

  return items;
}

const OPENAI_RESPONSES_NATIVE_WEB_SEARCH_TOOL: Readonly<Record<string, unknown>> = {
  type: "web_search",
};

function encodeTools(
  tools: readonly ToolSchema[],
  nativeWebSearch: boolean,
): readonly Record<string, unknown>[] {
  const encoded: Record<string, unknown>[] = tools.map((tool) => ({
    type: "function" as const,
    name: tool.name,
    description: tool.description,
    parameters: tool.inputSchema,
  }));
  if (nativeWebSearch) {
    encoded.push({ ...OPENAI_RESPONSES_NATIVE_WEB_SEARCH_TOOL });
  }
  return encoded;
}

function normalizeResponsesUsage(usage: Record<string, unknown>): LlmUsage | null {
  const inputTokens = readNumber(usage, "input_tokens");
  const outputTokens = readNumber(usage, "output_tokens");
  if (inputTokens === undefined && outputTokens === undefined) {
    return null;
  }
  const details = readRecord(usage, "input_tokens_details");
  const cacheReadTokens = (details ? readNumber(details, "cached_tokens") : undefined) ?? 0;
  const totalInput = inputTokens ?? 0;

  return {
    uncachedInputTokens: Math.max(0, totalInput - cacheReadTokens),
    cacheReadTokens,
    cacheWriteTokens: 0,
    outputTokens: outputTokens ?? 0,
  };
}

function extractStringArray(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      out.push(item.trim());
    }
  }
  return out;
}

function mapResponsesWebSearchAction(
  action: Record<string, unknown> | undefined,
  fallbackTool: ServerToolKind = "web_search",
): {
  readonly tool: ServerToolKind;
  readonly query?: string;
  readonly url?: string;
  readonly sources?: readonly ServerToolSourceRef[];
} {
  if (!action) {
    return { tool: fallbackTool };
  }
  const actionType = readString(action, "type");
  const tool: ServerToolKind =
    actionType === "open_page" || actionType === "find_in_page"
      ? "web_fetch"
      : actionType === "search"
        ? "web_search"
        : fallbackTool;
  const queries = extractStringArray(action["queries"]);
  const singleQuery = readString(action, "query") ?? readString(action, "pattern");
  const query =
    queries.length > 0
      ? queries.join("; ")
      : singleQuery && singleQuery.trim().length > 0
        ? singleQuery.trim()
        : undefined;
  const url = readString(action, "url");
  const rawSources = readArray(action, "sources");
  const sources: ServerToolSourceRef[] = [];
  if (rawSources) {
    for (const rawSource of rawSources) {
      if (sources.length >= 64) break;
      if (!isJsonRecord(rawSource)) continue;
      const srcUrl = readString(rawSource, "url");
      if (!srcUrl) continue;
      const srcTitle = readString(rawSource, "title");
      sources.push({
        url: srcUrl,
        ...(srcTitle !== undefined ? { title: srcTitle } : {}),
      });
    }
  }
  if (sources.length === 0 && tool === "web_fetch" && url !== undefined) {
    sources.push({ url });
  }
  return {
    tool,
    ...(query !== undefined ? { query } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(sources.length > 0 ? { sources } : {}),
  };
}

function buildResponsesWebSearchActivity(
  id: string,
  item: Record<string, unknown>,
  phaseOverride: ServerToolPhase | null,
  fallbackTool: ServerToolKind = "web_search",
): ServerToolActivity | null {
  const action = readRecord(item, "action");
  const mapped = mapResponsesWebSearchAction(action, fallbackTool);
  const rawStatus = readString(item, "status");
  let phase: ServerToolPhase;
  let error: string | undefined;
  if (phaseOverride !== null) {
    phase = phaseOverride;
  } else if (rawStatus === "failed") {
    phase = "failed";
    error = "web_search_failed";
  } else if (rawStatus === "incomplete") {
    phase = "failed";
    error = "web_search_incomplete";
  } else if (rawStatus === "completed") {
    phase = "completed";
  } else if (rawStatus === "searching" || rawStatus === "in_progress") {
    phase = "in_progress";
  } else {
    phase = "started";
  }
  return sanitizeServerToolActivity({
    id,
    tool: mapped.tool,
    phase,
    ...(mapped.query !== undefined ? { query: mapped.query } : {}),
    ...(mapped.url !== undefined ? { url: mapped.url } : {}),
    ...(mapped.sources !== undefined ? { sources: mapped.sources } : {}),
    ...(error !== undefined ? { error } : {}),
  });
}

function responseContainsOutputType(responseObj: Record<string, unknown>, targetType: string): boolean {
  const output = readArray(responseObj, "output");
  if (!output) return false;
  for (const item of output) {
    if (!isJsonRecord(item)) continue;
    if (readString(item, "type") === targetType) return true;
    const content = readArray(item, "content");
    if (content) {
      for (const part of content) {
        if (isJsonRecord(part) && readString(part, "type") === targetType) {
          return true;
        }
      }
    }
  }
  return false;
}

const KNOWN_RESPONSES_ERROR_CODES = new Set([
  "server_error",
  "rate_limit_exceeded",
  "invalid_request_error",
  "invalid_api_key",
  "insufficient_quota",
  "context_length_exceeded",
  "model_not_found",
  "bad_request",
]);

function resolveResponsesReasoningPayload(config: OpenAiResponsesProviderConfig): {
  readonly reasoning?: Readonly<Record<string, unknown>>;
  readonly includeEncrypted: boolean;
} {
  if (config.reasoningEffort === undefined) {
    return { includeEncrypted: true };
  }
  const effort = assertValidReasoningEffort(config.reasoningEffort);
  const wireEffort = effort === "off" ? "none" : effort;
  const enabled = wireEffort !== "none";
  if (enabled && config.temperature !== undefined && config.temperature !== 1) {
    throw new Error(
      `Invalid OpenAI Responses config for "${config.modelId}": temperature (${config.temperature}) is incompatible with reasoning.effort="${wireEffort}".`,
    );
  }
  return {
    reasoning: {
      effort: wireEffort,
      ...(enabled && config.reasoningSummary ? { summary: config.reasoningSummary } : {}),
    },
    includeEncrypted: enabled,
  };
}

export function createOpenAiResponsesProvider(
  config: OpenAiResponsesProviderConfig,
): ModelProvider {
  assertNoReservedHeaderConflict(config.headers);
  const fetchFn = config.fetch ?? fetch;
  const urlOpts = { allowInsecureHttp: config.allowInsecureHttp === true };
  const endpoint = resolveProviderEndpoint(config.baseUrl, "openai-responses", urlOpts);
  const endpointDigest = computeEndpointDigest(config.baseUrl, "openai-responses", urlOpts);
  const nativeWebSearch = config.nativeWebSearch === true;
  const { reasoning, includeEncrypted } = resolveResponsesReasoningPayload(config);

  return {
    modelId: config.modelId,
    protocol: "openai-responses",
    endpointDigest,
    async *stream(params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
      const instructions = encodeInstructions(params.system);
      const tools = encodeTools(params.tools, nativeWebSearch);
      const body: Record<string, unknown> = {
        model: config.modelId,
        store: false,
        stream: true,
        input: encodeInputItems(params.messages, config.modelId, endpointDigest),
      };
      if (instructions.length > 0) body["instructions"] = instructions;
      if (tools.length > 0) body["tools"] = tools;
      if (config.promptCacheKey !== undefined) body["prompt_cache_key"] = config.promptCacheKey;
      if (config.maxOutputTokens !== undefined) body["max_output_tokens"] = config.maxOutputTokens;
      if (config.temperature !== undefined) body["temperature"] = config.temperature;
      if (reasoning) body["reasoning"] = reasoning;
      const includeFields: string[] = [];
      if (includeEncrypted) includeFields.push("reasoning.encrypted_content");
      if (nativeWebSearch) includeFields.push("web_search_call.action.sources");
      if (includeFields.length > 0) body["include"] = includeFields;

      let secrets = collectProviderSecretValues("", config.headers);
      let apiKey: string;
      try {
        apiKey = await resolveApiKey(config.apiKey, params.signal);
      } catch (error) {
        if (params.signal.aborted) throw error;
        throw sanitizeCredentialError(error, secrets);
      }
      secrets = collectProviderSecretValues(apiKey, config.headers);

      let response: Response;
      try {
        response = await fetchWithRedirectGuard(
          fetchFn,
          endpoint,
          {
            method: "POST",
            headers: {
              ...config.headers,
              "content-type": "application/json",
              authorization: `Bearer ${apiKey}`,
            },
            body: JSON.stringify(body),
            signal: params.signal,
          },
          "openai-responses",
        );
      } catch (error) {
        if (params.signal.aborted) throw error;
        throw sanitizeProviderThrownError(
          error,
          "openai-responses",
          secrets,
          "OpenAI Responses request failed",
          "network_error",
          true,
        );
      }

      if (!response.ok) {
        const detail = await readResponseErrorText(response, secrets);
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        throw new ProviderError(
          `OpenAI Responses HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
          {
            code: "http_error",
            protocol: "openai-responses",
            retryable: isRetryableHttpStatus(response.status),
            statusCode: response.status,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          },
        );
      }

      if (!response.body) {
        throw new ProviderError("OpenAI Responses response body is empty.", {
          code: "invalid_response",
          protocol: "openai-responses",
          retryable: true,
        });
      }

      const itemIdToToolIndex = new Map<string, number>();
      const outputIndexToToolIndex = new Map<number, number>();
      const webSearchOutputIndexToId = new Map<number, string>();
      const webSearchToolById = new Map<string, ServerToolKind>();
      let nextToolIndex = 0;
      let sawFunctionCall = false;
      let sawRefusal = false;
      let latestUsage: LlmUsage | null = null;
      let stopReason: LlmStopReason | null = null;
      let sawAnyEvent = false;

      const trackWebSearchId = (id: string, tool: ServerToolKind): boolean => {
        if (webSearchToolById.has(id)) {
          if (tool === "web_fetch") webSearchToolById.set(id, "web_fetch");
          return true;
        }
        if (webSearchToolById.size >= MAX_SERVER_ACTIVITIES_PER_TURN) {
          return false;
        }
        webSearchToolById.set(id, tool);
        return true;
      };

      const resolveWebSearchId = (
        itemId: string | undefined,
        outputIndex: number | undefined,
      ): string | undefined => {
        if (outputIndex !== undefined) {
          const existing = webSearchOutputIndexToId.get(outputIndex);
          if (existing) return existing;
        }
        if (itemId && itemId.trim().length > 0) {
          if (outputIndex !== undefined) {
            webSearchOutputIndexToId.set(outputIndex, itemId);
          }
          return itemId;
        }
        if (outputIndex !== undefined) {
          const synthetic = `web_search_${outputIndex}`;
          webSearchOutputIndexToId.set(outputIndex, synthetic);
          return synthetic;
        }
        return undefined;
      };

      try {
        for await (const sse of parseSseStream(response.body, params.signal)) {
          const trimmed = sse.data.trim();
          if (trimmed.length === 0 || trimmed === "[DONE]") continue;
          sawAnyEvent = true;

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          throw new ProviderError("Invalid JSON in OpenAI Responses SSE event.", {
            code: "invalid_response",
            protocol: "openai-responses",
            retryable: false,
          });
        }

        if (!isJsonRecord(parsed)) continue;
        const eventType = readString(parsed, "type") ?? sse.event;

        if (eventType === "response.output_text.delta") {
          const delta = readString(parsed, "delta");
          if (delta && delta.length > 0) {
            yield { type: "text_delta", text: delta };
          }
          continue;
        }

        if (
          eventType === "response.reasoning_summary_text.delta" ||
          eventType === "response.reasoning_text.delta"
        ) {
          const delta = readString(parsed, "delta");
          if (delta && delta.length > 0) {
            yield { type: "reasoning_delta", text: delta };
          }
          continue;
        }

        if (eventType === "response.refusal.delta" || eventType === "response.refusal.done") {
          sawRefusal = true;
          continue;
        }

        if (eventType === "response.output_item.added") {
          const item = readRecord(parsed, "item");
          const outputIndex = readNumber(parsed, "output_index");
          const itemType = item ? readString(item, "type") : undefined;
          if (item && itemType === "function_call") {
            const toolIndex = nextToolIndex++;
            sawFunctionCall = true;
            const itemId = readString(item, "id");
            if (itemId !== undefined) itemIdToToolIndex.set(itemId, toolIndex);
            if (outputIndex !== undefined) outputIndexToToolIndex.set(outputIndex, toolIndex);
            const callId = readString(item, "call_id") ?? itemId;
            const name = readString(item, "name");
            const initialArgs = readString(item, "arguments") ?? "";
            yield {
              type: "tool_call_delta",
              index: toolIndex,
              ...(callId !== undefined ? { id: callId } : {}),
              ...(name !== undefined ? { name } : {}),
              argumentsDelta: initialArgs,
            };
          } else if (item && itemType === "web_search_call") {
            const id = resolveWebSearchId(readString(item, "id"), outputIndex);
            if (id) {
              const activity = buildResponsesWebSearchActivity(id, item, "started");
              if (activity && trackWebSearchId(activity.id, activity.tool)) {
                yield { type: "server_tool_activity", activity };
              }
            }
          }
          continue;
        }

        if (
          eventType === "response.web_search_call.in_progress" ||
          eventType === "response.web_search_call.searching" ||
          eventType === "response.web_search_call.completed"
        ) {
          const itemId = readString(parsed, "item_id");
          const outputIndex = readNumber(parsed, "output_index");
          const id = resolveWebSearchId(itemId, outputIndex);
          if (id) {
            const fallbackTool = webSearchToolById.get(id) ?? "web_search";
            const phase: ServerToolPhase =
              eventType === "response.web_search_call.completed" ? "completed" : "in_progress";
            const activity = sanitizeServerToolActivity({
              id,
              tool: fallbackTool,
              phase,
            });
            if (activity && trackWebSearchId(activity.id, activity.tool)) {
              yield { type: "server_tool_activity", activity };
            }
          }
          continue;
        }

        if (eventType === "response.output_item.done") {
          const item = readRecord(parsed, "item");
          const outputIndex = readNumber(parsed, "output_index");
          const itemType = item ? readString(item, "type") : undefined;
          if (item && itemType === "reasoning") {
            yield { type: "reasoning_opaque", block: { ...item } };
          } else if (item && itemType === "web_search_call") {
            const id = resolveWebSearchId(readString(item, "id"), outputIndex);
            if (id) {
              const fallbackTool = webSearchToolById.get(id) ?? "web_search";
              const activity = buildResponsesWebSearchActivity(id, item, null, fallbackTool);
              if (activity && trackWebSearchId(activity.id, activity.tool)) {
                yield { type: "server_tool_activity", activity };
              }
            }
          }
          continue;
        }

        if (eventType === "response.function_call_arguments.delta") {
          const itemId = readString(parsed, "item_id");
          const outputIndex = readNumber(parsed, "output_index");
          const delta = readString(parsed, "delta");
          const toolIndex =
            (itemId !== undefined ? itemIdToToolIndex.get(itemId) : undefined) ??
            (outputIndex !== undefined ? outputIndexToToolIndex.get(outputIndex) : undefined);
          if (toolIndex !== undefined && delta !== undefined && delta.length > 0) {
            yield {
              type: "tool_call_delta",
              index: toolIndex,
              argumentsDelta: delta,
            };
          }
          continue;
        }

        if (eventType === "response.completed") {
          const responseObj = readRecord(parsed, "response");
          if (responseObj) {
            const output = readArray(responseObj, "output");
            if (output) {
              for (let idx = 0; idx < output.length; idx++) {
                const item = output[idx];
                if (!isJsonRecord(item) || readString(item, "type") !== "web_search_call") continue;
                const id = resolveWebSearchId(readString(item, "id"), idx);
                if (!id) continue;
                const fallbackTool = webSearchToolById.get(id) ?? "web_search";
                const activity = buildResponsesWebSearchActivity(id, item, null, fallbackTool);
                if (activity && trackWebSearchId(activity.id, activity.tool)) {
                  yield { type: "server_tool_activity", activity };
                }
              }
            }
            const usageRecord = readRecord(responseObj, "usage");
            if (usageRecord) {
              const normalized = normalizeResponsesUsage(usageRecord);
              if (normalized) latestUsage = normalized;
            }
            const hasRefusal = sawRefusal || responseContainsOutputType(responseObj, "refusal");
            const hasFnCall = sawFunctionCall || responseContainsOutputType(responseObj, "function_call");
            stopReason = hasRefusal ? "content_filter" : hasFnCall ? "tool_use" : "stop";
          } else {
            stopReason = sawRefusal ? "content_filter" : sawFunctionCall ? "tool_use" : "stop";
          }
          continue;
        }

        if (eventType === "response.incomplete") {
          const responseObj = readRecord(parsed, "response");
          if (responseObj) {
            const output = readArray(responseObj, "output");
            if (output) {
              for (let idx = 0; idx < output.length; idx++) {
                const item = output[idx];
                if (!isJsonRecord(item) || readString(item, "type") !== "web_search_call") continue;
                const id = resolveWebSearchId(readString(item, "id"), idx);
                if (!id) continue;
                const fallbackTool = webSearchToolById.get(id) ?? "web_search";
                const activity = buildResponsesWebSearchActivity(id, item, null, fallbackTool);
                if (activity && trackWebSearchId(activity.id, activity.tool)) {
                  yield { type: "server_tool_activity", activity };
                }
              }
            }
            const usageRecord = readRecord(responseObj, "usage");
            if (usageRecord) {
              const normalized = normalizeResponsesUsage(usageRecord);
              if (normalized) latestUsage = normalized;
            }
            const incompleteDetails = readRecord(responseObj, "incomplete_details");
            const reason = incompleteDetails ? readString(incompleteDetails, "reason") : undefined;
            stopReason = reason === "content_filter" ? "content_filter" : "max_tokens";
          } else {
            stopReason = "max_tokens";
          }
          continue;
        }

        if (eventType === "response.failed" || eventType === "error") {
          const responseObj = readRecord(parsed, "response");
          const errObj =
            (responseObj ? readRecord(responseObj, "error") : undefined) ??
            readRecord(parsed, "error");
          const rawErrCode = errObj ? readString(errObj, "code") : undefined;
          const safeErrCode = sanitizeUpstreamErrorToken(rawErrCode, KNOWN_RESPONSES_ERROR_CODES);
          const rawErrMessage = errObj ? readString(errObj, "message") : undefined;
          const cleanErrMessage = redactProviderSecrets(rawErrMessage ?? "unknown error", secrets);
          throw new ProviderError(
            `OpenAI Responses stream error${safeErrCode ? ` (${safeErrCode})` : ""}: ${cleanErrMessage}`,
            {
              code: "stream_error",
              protocol: "openai-responses",
              retryable: rawErrCode === "server_error" || rawErrCode === "rate_limit_exceeded",
            },
          );
        }
      }
      } catch (error) {
        if (params.signal.aborted) throw error;
        throw sanitizeProviderThrownError(
          error,
          "openai-responses",
          secrets,
          "OpenAI Responses stream failed",
          "stream_error",
          true,
        );
      }

      if (!sawAnyEvent && stopReason === null) {
        throw new ProviderError("OpenAI Responses stream closed before emitting any event.", {
          code: "stream_error",
          protocol: "openai-responses",
          retryable: true,
        });
      }

      if (latestUsage) {
        yield { type: "usage", usage: latestUsage };
      }

      if (stopReason !== null) {
        yield { type: "finish", stopReason };
      }
    },
  };
}
