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
  isJsonRecord,
  isRetryableHttpStatus,
  parseRetryAfterMs,
  ProviderError,
  readArray,
  readNumber,
  readRecord,
  readResponseErrorText,
  readString,
  resolveApiKey,
  resolveProviderEndpoint,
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
          record["reasoning_content"] = msg.reasoning ?? "";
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

export function createOpenAiCompletionsProvider(
  config: OpenAiCompletionsProviderConfig,
): ModelProvider {
  const fetchFn = config.fetch ?? fetch;
  const endpoint = resolveProviderEndpoint(config.baseUrl, "openai-completions");
  const includeUsage = config.includeUsage ?? true;
  const sendReasoningContent = config.sendReasoningContent ?? false;

  return {
    modelId: config.modelId,
    async *stream(params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
      const tools = encodeTools(params.tools);
      const body: Record<string, unknown> = {
        model: config.modelId,
        stream: true,
        messages: encodeMessages(params.system, params.messages, sendReasoningContent),
      };
      if (includeUsage) body["stream_options"] = { include_usage: true };
      if (tools.length > 0) body["tools"] = tools;
      if (config.maxOutputTokens !== undefined) body["max_tokens"] = config.maxOutputTokens;
      if (config.temperature !== undefined) body["temperature"] = config.temperature;

      const apiKey = await resolveApiKey(config.apiKey, params.signal);

      let response: Response;
      try {
        response = await fetchFn(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${apiKey}`,
            ...config.headers,
          },
          body: JSON.stringify(body),
          signal: params.signal,
        });
      } catch (error) {
        if (params.signal.aborted) throw error;
        throw new ProviderError(
          `OpenAI Completions request failed: ${error instanceof Error ? error.message : String(error)}`,
          {
            code: "network_error",
            protocol: "openai-completions",
            retryable: true,
            cause: error,
          },
        );
      }

      if (!response.ok) {
        const detail = await readResponseErrorText(response);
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

      for await (const sse of parseSseStream(response.body, params.signal)) {
        const trimmed = sse.data.trim();
        if (trimmed.length === 0) continue;
        if (trimmed === "[DONE]") break;
        sawAnyEvent = true;

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch (error) {
          throw new ProviderError("Invalid JSON in OpenAI Completions SSE event.", {
            code: "invalid_response",
            protocol: "openai-completions",
            retryable: false,
            cause: error,
          });
        }

        if (!isJsonRecord(parsed)) continue;

        const errObj = readRecord(parsed, "error");
        if (errObj) {
          const message = readString(errObj, "message") ?? "unknown stream error";
          throw new ProviderError(`OpenAI Completions stream error: ${message}`, {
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

      if (!sawAnyEvent && stopReason === null) {
        throw new ProviderError("OpenAI Completions stream closed before emitting any event.", {
          code: "stream_error",
          protocol: "openai-completions",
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
