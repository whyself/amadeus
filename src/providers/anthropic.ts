import { parseToolArguments } from "../core/stream-accumulator.ts";
import type {
  ImageInput,
  ImageMediaType,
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
  readNumber,
  readRecord,
  readResponseErrorText,
  readString,
  resolveApiKey,
  resolveProviderEndpoint,
} from "./types.ts";
import type { AnthropicProviderConfig } from "./types.ts";

interface AnthropicTextBlock {
  readonly type: "text";
  readonly text: string;
  readonly cache_control?: { readonly type: "ephemeral" };
}

interface AnthropicImageBlock {
  readonly type: "image";
  readonly source: {
    readonly type: "base64";
    readonly media_type: ImageMediaType;
    readonly data: string;
  };
}

interface AnthropicToolUseBlock {
  readonly type: "tool_use";
  readonly id: string;
  readonly name: string;
  readonly input: Record<string, unknown>;
}

interface AnthropicToolResultBlock {
  readonly type: "tool_result";
  readonly tool_use_id: string;
  readonly content: string | readonly (AnthropicTextBlock | AnthropicImageBlock)[];
  readonly is_error?: boolean;
}

type AnthropicContentBlock =
  | AnthropicTextBlock
  | AnthropicImageBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock;

interface AnthropicWireMessage {
  readonly role: "user" | "assistant";
  readonly content: string | readonly AnthropicContentBlock[];
}

interface MutableAnthropicUsage {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  seen: boolean;
}

function encodeSystemBlocks(blocks: readonly SystemBlock[]): readonly AnthropicTextBlock[] {
  return blocks
    .filter((block) => block.text.length > 0)
    .map((block) => ({
      type: "text" as const,
      text: block.text,
      ...(block.cacheControl ? { cache_control: { type: block.cacheControl } } : {}),
    }));
}

const ANTHROPIC_NATIVE_WEB_SEARCH_TOOL: Readonly<Record<string, unknown>> = {
  type: "web_search_20250305",
  name: "web_search",
};

function encodeTools(
  tools: readonly ToolSchema[],
  nativeWebSearch: boolean,
): readonly Record<string, unknown>[] {
  const encoded: Record<string, unknown>[] = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  }));
  if (nativeWebSearch && !tools.some((tool) => tool.name === "web_search")) {
    encoded.push({ ...ANTHROPIC_NATIVE_WEB_SEARCH_TOOL });
  }
  return encoded;
}

function encodeAnthropicImage(image: ImageInput): AnthropicImageBlock {
  return {
    type: "image",
    source: {
      type: "base64",
      media_type: image.mediaType,
      data: image.dataBase64,
    },
  };
}

function appendUserBlock(
  out: AnthropicWireMessage[],
  block: AnthropicTextBlock | AnthropicImageBlock | AnthropicToolResultBlock,
): void {
  const last = out[out.length - 1];
  if (last && last.role === "user") {
    const existingBlocks: AnthropicContentBlock[] =
      typeof last.content === "string"
        ? [{ type: "text", text: last.content }]
        : [...last.content];
    existingBlocks.push(block);
    out[out.length - 1] = { role: "user", content: existingBlocks };
    return;
  }
  out.push({ role: "user", content: [block] });
}

function encodeMessages(messages: readonly LlmMessage[]): readonly AnthropicWireMessage[] {
  const out: AnthropicWireMessage[] = [];

  for (const msg of messages) {
    switch (msg.role) {
      case "user":
        if (msg.content.length > 0 || !msg.images || msg.images.length === 0) {
          appendUserBlock(out, { type: "text", text: msg.content });
        }
        if (msg.images) {
          for (const image of msg.images) {
            appendUserBlock(out, encodeAnthropicImage(image));
          }
        }
        break;
      case "tool": {
        let resultContent: string | readonly (AnthropicTextBlock | AnthropicImageBlock)[] =
          msg.content;
        if (msg.images && msg.images.length > 0) {
          const blocks: Array<AnthropicTextBlock | AnthropicImageBlock> = [];
          if (msg.content.length > 0) {
            blocks.push({ type: "text", text: msg.content });
          }
          for (const image of msg.images) {
            blocks.push(encodeAnthropicImage(image));
          }
          resultContent = blocks;
        }
        appendUserBlock(out, {
          type: "tool_result",
          tool_use_id: msg.callId,
          content: resultContent,
          ...(msg.isError ? { is_error: true } : {}),
        });
        break;
      }
      case "assistant": {
        const blocks: AnthropicContentBlock[] = [];
        if (msg.content.length > 0) {
          blocks.push({ type: "text", text: msg.content });
        }
        if (msg.toolCalls) {
          for (const call of msg.toolCalls) {
            const parsed = parseToolArguments(call.argumentsJson);
            blocks.push({
              type: "tool_use",
              id: call.id,
              name: call.name,
              input: parsed.ok ? parsed.value : {},
            });
          }
        }
        if (blocks.length === 0) {
          blocks.push({ type: "text", text: "" });
        }
        out.push({ role: "assistant", content: blocks });
        break;
      }
    }
  }

  return out;
}

function mapAnthropicStopReason(raw: string | undefined): LlmStopReason | null {
  if (raw === undefined) return null;
  switch (raw) {
    case "end_turn":
    case "stop_sequence":
      return "stop";
    case "tool_use":
      return "tool_use";
    case "max_tokens":
      return "max_tokens";
    case "refusal":
      return "content_filter";
    default:
      return null;
  }
}

function applyUsageRecord(target: MutableAnthropicUsage, usageRecord: Record<string, unknown>): void {
  const input = readNumber(usageRecord, "input_tokens");
  const cacheRead = readNumber(usageRecord, "cache_read_input_tokens");
  const cacheWrite = readNumber(usageRecord, "cache_creation_input_tokens");
  const output = readNumber(usageRecord, "output_tokens");

  if (input !== undefined) target.uncachedInputTokens = input;
  if (cacheRead !== undefined) target.cacheReadTokens = cacheRead;
  if (cacheWrite !== undefined) target.cacheWriteTokens = cacheWrite;
  if (output !== undefined) target.outputTokens = output;
  if (
    input !== undefined ||
    cacheRead !== undefined ||
    cacheWrite !== undefined ||
    output !== undefined
  ) {
    target.seen = true;
  }
}

export function createAnthropicProvider(config: AnthropicProviderConfig): ModelProvider {
  const fetchFn = config.fetch ?? fetch;
  const endpoint = resolveProviderEndpoint(config.baseUrl, "anthropic-messages");
  const anthropicVersion = config.anthropicVersion ?? "2023-06-01";
  const maxTokens = config.maxOutputTokens ?? 4_096;
  const nativeWebSearch = config.nativeWebSearch === true;

  return {
    modelId: config.modelId,
    async *stream(params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
      const systemBlocks = encodeSystemBlocks(params.system);
      const tools = encodeTools(params.tools, nativeWebSearch);
      const body: Record<string, unknown> = {
        model: config.modelId,
        max_tokens: maxTokens,
        stream: true,
        messages: encodeMessages(params.messages),
      };
      if (systemBlocks.length > 0) body["system"] = systemBlocks;
      if (tools.length > 0) body["tools"] = tools;
      if (config.temperature !== undefined) body["temperature"] = config.temperature;

      const apiKey = await resolveApiKey(config.apiKey, params.signal);

      let response: Response;
      try {
        response = await fetchFn(endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-api-key": apiKey,
            "anthropic-version": anthropicVersion,
            ...config.headers,
          },
          body: JSON.stringify(body),
          signal: params.signal,
        });
      } catch (error) {
        if (params.signal.aborted) throw error;
        throw new ProviderError(
          `Anthropic request failed: ${error instanceof Error ? error.message : String(error)}`,
          {
            code: "network_error",
            protocol: "anthropic-messages",
            retryable: true,
            cause: error,
          },
        );
      }

      if (!response.ok) {
        const detail = await readResponseErrorText(response);
        const retryAfterMs = parseRetryAfterMs(response.headers.get("retry-after"));
        throw new ProviderError(
          `Anthropic HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
          {
            code: "http_error",
            protocol: "anthropic-messages",
            retryable: isRetryableHttpStatus(response.status),
            statusCode: response.status,
            ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          },
        );
      }

      if (!response.body) {
        throw new ProviderError("Anthropic response body is empty.", {
          code: "invalid_response",
          protocol: "anthropic-messages",
          retryable: true,
        });
      }

      const usageState: MutableAnthropicUsage = {
        uncachedInputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        outputTokens: 0,
        seen: false,
      };
      const blockToToolIndex = new Map<number, number>();
      let nextToolIndex = 0;
      let stopReason: LlmStopReason | null = null;
      let sawAnyEvent = false;

      for await (const sse of parseSseStream(response.body, params.signal)) {
        const trimmed = sse.data.trim();
        if (trimmed.length === 0) continue;
        sawAnyEvent = true;

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch (error) {
          throw new ProviderError("Invalid JSON in Anthropic SSE event.", {
            code: "invalid_response",
            protocol: "anthropic-messages",
            retryable: false,
            cause: error,
          });
        }

        if (!isJsonRecord(parsed)) continue;
        const eventType = readString(parsed, "type") ?? sse.event;

        if (eventType === "message_start") {
          const message = readRecord(parsed, "message");
          const usage = message ? readRecord(message, "usage") : undefined;
          if (usage) applyUsageRecord(usageState, usage);
          continue;
        }

        if (eventType === "content_block_start") {
          const blockIndex = readNumber(parsed, "index");
          const block = readRecord(parsed, "content_block");
          if (blockIndex !== undefined && block && readString(block, "type") === "tool_use") {
            const toolIndex = nextToolIndex++;
            blockToToolIndex.set(blockIndex, toolIndex);
            const id = readString(block, "id");
            const name = readString(block, "name");
            yield {
              type: "tool_call_delta",
              index: toolIndex,
              ...(id !== undefined ? { id } : {}),
              ...(name !== undefined ? { name } : {}),
              argumentsDelta: "",
            };
          }
          continue;
        }

        if (eventType === "content_block_delta") {
          const blockIndex = readNumber(parsed, "index");
          const delta = readRecord(parsed, "delta");
          if (!delta) continue;

          const deltaType = readString(delta, "type");
          if (deltaType === "text_delta") {
            const text = readString(delta, "text");
            if (text && text.length > 0) {
              yield { type: "text_delta", text };
            }
          } else if (deltaType === "thinking_delta") {
            const thinking = readString(delta, "thinking");
            if (thinking && thinking.length > 0) {
              yield { type: "reasoning_delta", text: thinking };
            }
          } else if (deltaType === "input_json_delta" && blockIndex !== undefined) {
            const toolIndex = blockToToolIndex.get(blockIndex);
            const partial = readString(delta, "partial_json");
            if (toolIndex !== undefined && partial !== undefined && partial.length > 0) {
              yield {
                type: "tool_call_delta",
                index: toolIndex,
                argumentsDelta: partial,
              };
            }
          }
          continue;
        }

        if (eventType === "message_delta") {
          const delta = readRecord(parsed, "delta");
          if (delta) {
            const mapped = mapAnthropicStopReason(readString(delta, "stop_reason"));
            if (mapped) stopReason = mapped;
          }
          const usage = readRecord(parsed, "usage");
          if (usage) applyUsageRecord(usageState, usage);
          continue;
        }

        if (eventType === "error") {
          const errObj = readRecord(parsed, "error");
          const errType = errObj ? readString(errObj, "type") : undefined;
          const errMsg = errObj ? readString(errObj, "message") : undefined;
          throw new ProviderError(
            `Anthropic stream error${errType ? ` (${errType})` : ""}: ${errMsg ?? "unknown error"}`,
            {
              code: "stream_error",
              protocol: "anthropic-messages",
              retryable: errType === "overloaded_error" || errType === "rate_limit_error",
            },
          );
        }
      }

      if (!sawAnyEvent && stopReason === null) {
        throw new ProviderError("Anthropic stream closed before emitting any event.", {
          code: "stream_error",
          protocol: "anthropic-messages",
          retryable: true,
        });
      }

      if (usageState.seen) {
        const finalUsage: LlmUsage = {
          uncachedInputTokens: usageState.uncachedInputTokens,
          cacheReadTokens: usageState.cacheReadTokens,
          cacheWriteTokens: usageState.cacheWriteTokens,
          outputTokens: usageState.outputTokens,
        };
        yield { type: "usage", usage: finalUsage };
      }

      if (stopReason !== null) {
        yield { type: "finish", stopReason };
      }
    },
  };
}
