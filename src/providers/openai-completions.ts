import type {
  ImageInput,
  LlmMessage,
  LlmStopReason,
  LlmStreamChunk,
  LlmUsage,
  ModelProvider,
  ModelStreamParams,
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
} from "./types.ts";
import type { OpenAiCompletionsProviderConfig } from "./types.ts";

function encodeSystemText(blocks: readonly SystemBlock[]): string {
  return blocks
    .map((block) => block.text)
    .filter((text) => text.length > 0)
    .join("\n\n");
}

function encodeImageUrlPart(image: ImageInput): Record<string, unknown> {
  return {
    type: "image_url",
    image_url: {
      url: `data:${image.mediaType};base64,${image.dataBase64}`,
    },
  };
}

function encodeMessages(
  system: readonly SystemBlock[],
  messages: readonly LlmMessage[],
  sendReasoningContent: boolean,
  modelId: string,
  endpointDigest: string,
): readonly Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const systemText = encodeSystemText(system);
  if (systemText.length > 0) {
    out.push({ role: "system", content: systemText });
  }

  let pendingToolImageParts: Record<string, unknown>[] = [];

  const flushPendingToolImages = (): void => {
    if (pendingToolImageParts.length === 0) return;
    out.push({ role: "user", content: pendingToolImageParts });
    pendingToolImageParts = [];
  };

  for (const msg of messages) {
    if (msg.role !== "tool") {
      flushPendingToolImages();
    }

    switch (msg.role) {
      case "user":
        if (msg.images && msg.images.length > 0) {
          const parts: Record<string, unknown>[] = [];
          if (msg.content.length > 0) {
            parts.push({ type: "text", text: msg.content });
          }
          for (const image of msg.images) {
            parts.push(encodeImageUrlPart(image));
          }
          out.push({ role: "user", content: parts });
        } else {
          out.push({ role: "user", content: msg.content });
        }
        break;
      case "assistant": {
        const record: Record<string, unknown> = {
          role: "assistant",
          content: msg.content.length > 0 ? msg.content : null,
        };
        if (sendReasoningContent) {
          let reasoningOut = "";
          if (
            msg.providerReasoning &&
            msg.providerReasoning.protocol === "openai-completions" &&
            msg.providerReasoning.modelId === modelId &&
            msg.providerReasoning.endpointDigest === endpointDigest
          ) {
            const parts: string[] = [];
            for (const block of msg.providerReasoning.blocks) {
              if (
                block["type"] === "completions_reasoning" &&
                typeof block["text"] === "string"
              ) {
                parts.push(block["text"]);
              }
            }
            reasoningOut = parts.length > 0 ? parts.join("") : (msg.reasoning ?? "");
          }
          record["reasoning_content"] = reasoningOut;
        }
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          record["tool_calls"] = msg.toolCalls.map((call) => ({
            id: call.id,
            type: "function",
            function: {
              name: call.name,
              arguments: call.argumentsJson,
            },
          }));
        }
        out.push(record);
        break;
      }
      case "tool":
        out.push({
          role: "tool",
          tool_call_id: msg.callId,
          content: msg.content,
        });
        if (msg.images && msg.images.length > 0) {
          pendingToolImageParts.push({
            type: "text",
            text: `[Image attachment from tool "${msg.toolName}" (${msg.callId})]`,
          });
          for (const image of msg.images) {
            pendingToolImageParts.push(encodeImageUrlPart(image));
          }
        }
        break;
    }
  }

  flushPendingToolImages();
  return out;
}

function encodeTools(tools: readonly ToolSchema[]) {
  return tools.map((tool) => ({
    type: "function" as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    },
  }));
}

function mapCompletionsFinishReason(raw: string | undefined): LlmStopReason | null {
  if (raw === undefined) return null;
  switch (raw) {
    case "stop":
      return "stop";
    case "tool_calls":
      return "tool_use";
    case "length":
      return "max_tokens";
    case "content_filter":
      return "content_filter";
    default:
      return null;
  }
}

function normalizeCompletionsUsage(usage: Record<string, unknown>): LlmUsage | null {
  const promptTokens = readNumber(usage, "prompt_tokens");
  const completionTokens = readNumber(usage, "completion_tokens");
  if (promptTokens === undefined && completionTokens === undefined) {
    return null;
  }
  const details = readRecord(usage, "prompt_tokens_details");
  const cachedFromDetails = details ? readNumber(details, "cached_tokens") : undefined;
  const cachedFromDeepSeek = readNumber(usage, "prompt_cache_hit_tokens");
  const cacheReadTokens = cachedFromDetails ?? cachedFromDeepSeek ?? 0;
  const totalPrompt = promptTokens ?? 0;

  return {
    uncachedInputTokens: Math.max(0, totalPrompt - cacheReadTokens),
    cacheReadTokens,
    cacheWriteTokens: 0,
    outputTokens: completionTokens ?? 0,
  };
}

function resolveCompletionsReasoningConfig(config: OpenAiCompletionsProviderConfig): {
  readonly thinkingPayload?: Readonly<Record<string, unknown>>;
  readonly reasoningEffortPayload?: string;
  readonly sendReasoningContent: boolean;
} {
  const dialect = config.reasoningDialect ?? "openai";
  const effort =
    config.reasoningEffort !== undefined
      ? assertValidReasoningEffort(config.reasoningEffort)
      : undefined;

  if (dialect === "deepseek") {
    const implicitThinkingModel =
      effort === undefined && config.modelId.toLowerCase().includes("reasoner");
    if (effort === "off") {
      return {
        thinkingPayload: { type: "disabled" },
        sendReasoningContent: config.sendReasoningContent ?? false,
      };
    }
    if (effort === undefined) {
      if (implicitThinkingModel) {
        if (config.temperature !== undefined) {
          throw new Error(
            `Invalid DeepSeek config for "${config.modelId}": temperature is not supported when thinking mode is active.`,
          );
        }
        if (config.sendReasoningContent === false) {
          throw new Error(
            `Invalid DeepSeek config for "${config.modelId}": sendReasoningContent cannot be false when thinking mode is active.`,
          );
        }
      }
      return {
        sendReasoningContent: config.sendReasoningContent ?? implicitThinkingModel,
      };
    }
    if (config.temperature !== undefined) {
      throw new Error(
        `Invalid DeepSeek config for "${config.modelId}": temperature is not supported when thinking mode is enabled (effort="${effort}").`,
      );
    }
    if (config.sendReasoningContent === false) {
      throw new Error(
        `Invalid DeepSeek config for "${config.modelId}": sendReasoningContent cannot be false when thinking mode is enabled (effort="${effort}").`,
      );
    }
    return {
      thinkingPayload: { type: "enabled" },
      ...(effort !== "on" ? { reasoningEffortPayload: effort } : {}),
      sendReasoningContent: config.sendReasoningContent ?? true,
    };
  }

  if (effort === undefined) {
    return {
      sendReasoningContent: config.sendReasoningContent ?? false,
    };
  }
  const wireEffort = effort === "off" ? "none" : effort;
  if (wireEffort !== "none" && config.temperature !== undefined && config.temperature !== 1) {
    throw new Error(
      `Invalid OpenAI Completions config for "${config.modelId}": temperature (${config.temperature}) is incompatible with reasoning_effort="${wireEffort}".`,
    );
  }
  return {
    reasoningEffortPayload: wireEffort,
    sendReasoningContent: config.sendReasoningContent ?? false,
  };
}

export function createOpenAiCompletionsProvider(
  config: OpenAiCompletionsProviderConfig,
): ModelProvider {
  assertNoReservedHeaderConflict(config.headers);
  const fetchFn = config.fetch ?? fetch;
  const urlOpts = { allowInsecureHttp: config.allowInsecureHttp === true };
  const endpoint = resolveProviderEndpoint(config.baseUrl, "openai-completions", urlOpts);
  const endpointDigest = computeEndpointDigest(config.baseUrl, "openai-completions", urlOpts);
  const includeUsage = config.includeUsage ?? true;
  const maxTokensField = config.maxTokensField ?? "max_tokens";
  const { thinkingPayload, reasoningEffortPayload, sendReasoningContent } =
    resolveCompletionsReasoningConfig(config);

  return {
    modelId: config.modelId,
    protocol: "openai-completions",
    endpointDigest,
    async *stream(params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
      const tools = encodeTools(params.tools);
      const body: Record<string, unknown> = {
        model: config.modelId,
        stream: true,
        messages: encodeMessages(
          params.system,
          params.messages,
          sendReasoningContent,
          config.modelId,
          endpointDigest,
        ),
      };
      if (includeUsage) body["stream_options"] = { include_usage: true };
      if (tools.length > 0) body["tools"] = tools;
      if (config.maxOutputTokens !== undefined) body[maxTokensField] = config.maxOutputTokens;
      if (config.temperature !== undefined) body["temperature"] = config.temperature;
      if (thinkingPayload) body["thinking"] = thinkingPayload;
      if (reasoningEffortPayload !== undefined) body["reasoning_effort"] = reasoningEffortPayload;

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
          "openai-completions",
        );
      } catch (error) {
        if (params.signal.aborted) throw error;
        throw sanitizeProviderThrownError(
          error,
          "openai-completions",
          secrets,
          "OpenAI Completions request failed",
          "network_error",
          true,
        );
      }

      if (!response.ok) {
        const detail = await readResponseErrorText(response, secrets);
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        throw new ProviderError(
          `OpenAI Completions HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
          {
            code: "http_error",
            protocol: "openai-completions",
            retryable: isRetryableHttpStatus(response.status),
            statusCode: response.status,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          },
        );
      }

      if (!response.body) {
        throw new ProviderError("OpenAI Completions response body is empty.", {
          code: "invalid_response",
          protocol: "openai-completions",
          retryable: true,
        });
      }

      let latestUsage: LlmUsage | null = null;
      let stopReason: LlmStopReason | null = null;
      let sawAnyEvent = false;
      let accumulatedReasoning = "";

      try {
        for await (const sse of parseSseStream(response.body, params.signal)) {
          const trimmed = sse.data.trim();
          if (trimmed.length === 0) continue;
          if (trimmed === "[DONE]") break;
          sawAnyEvent = true;

          let parsed: unknown;
          try {
            parsed = JSON.parse(trimmed);
          } catch {
            throw new ProviderError("Invalid JSON in OpenAI Completions SSE event.", {
              code: "invalid_response",
              protocol: "openai-completions",
              retryable: false,
            });
          }

          if (!isJsonRecord(parsed)) continue;

          const errObj = readRecord(parsed, "error");
          if (errObj) {
            const rawMessage = readString(errObj, "message") ?? "unknown stream error";
            const cleanMessage = redactProviderSecrets(rawMessage, secrets);
            throw new ProviderError(`OpenAI Completions stream error: ${cleanMessage}`, {
              code: "stream_error",
              protocol: "openai-completions",
              retryable: false,
            });
          }

          const usageRecord = readRecord(parsed, "usage");
          if (usageRecord) {
            const normalized = normalizeCompletionsUsage(usageRecord);
            if (normalized) latestUsage = normalized;
          }

          const choices = readArray(parsed, "choices");
          const firstChoice = choices && choices[0] && isJsonRecord(choices[0]) ? choices[0] : null;
          if (!firstChoice) continue;

          const finishReason = readString(firstChoice, "finish_reason");
          const mappedStop = mapCompletionsFinishReason(finishReason);
          if (mappedStop) stopReason = mappedStop;

          const delta = readRecord(firstChoice, "delta");
          if (!delta) continue;

          const reasoning = readString(delta, "reasoning_content") ?? readString(delta, "reasoning");
          if (reasoning && reasoning.length > 0) {
            accumulatedReasoning += reasoning;
            yield { type: "reasoning_delta", text: reasoning };
          }

          const content = readString(delta, "content");
          if (content && content.length > 0) {
            yield { type: "text_delta", text: content };
          }

          const toolCalls = readArray(delta, "tool_calls");
          if (toolCalls) {
            for (const rawItem of toolCalls) {
              if (!isJsonRecord(rawItem)) continue;
              const index = readNumber(rawItem, "index");
              if (index === undefined) continue;
              const id = readString(rawItem, "id");
              const fn = readRecord(rawItem, "function");
              const name = fn ? readString(fn, "name") : undefined;
              const argsDelta = fn ? (readString(fn, "arguments") ?? "") : "";
              yield {
                type: "tool_call_delta",
                index,
                ...(id !== undefined ? { id } : {}),
                ...(name !== undefined ? { name } : {}),
                argumentsDelta: argsDelta,
              };
            }
          }
        }
      } catch (error) {
        if (params.signal.aborted) throw error;
        throw sanitizeProviderThrownError(
          error,
          "openai-completions",
          secrets,
          "OpenAI Completions stream failed",
          "stream_error",
          true,
        );
      }

      if (!sawAnyEvent && stopReason === null) {
        throw new ProviderError("OpenAI Completions stream closed before emitting any event.", {
          code: "stream_error",
          protocol: "openai-completions",
          retryable: true,
        });
      }

      if (accumulatedReasoning.length > 0) {
        yield {
          type: "reasoning_opaque",
          block: {
            type: "completions_reasoning",
            text: accumulatedReasoning,
          },
        };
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
