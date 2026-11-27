import {
  parseToolArguments,
  sanitizeServerToolActivity,
} from "../core/stream-accumulator.ts";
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
  ServerToolSourceRef,
  SystemBlock,
  ToolSchema,
} from "../core/types.ts";
import { parseSseStream } from "./sse.ts";
import {
  ANTHROPIC_ADAPTIVE_EFFORTS,
  assertNoReservedHeaderConflict,
  assertValidReasoningEffort,
  collectProviderSecretValues,
  computeEndpointDigest,
  DEFAULT_ANTHROPIC_THINKING_BUDGETS,
  fetchWithRedirectGuard,
  isJsonRecord,
  isRetryableHttpStatus,
  parseRetryAfterMs,
  ProviderError,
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
import type { AnthropicNativeWebToolsDialect, AnthropicProviderConfig } from "./types.ts";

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
  | AnthropicToolResultBlock
  | Readonly<Record<string, unknown>>;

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

interface ActiveThinkingBlock {
  readonly kind: "thinking" | "redacted_thinking";
  thinking: string;
  signature: string;
  data: string;
}

interface ActiveServerToolBlock {
  readonly id: string;
  tool: ServerToolKind;
  query?: string;
  url?: string;
  inputJson: string;
  inputTruncated: boolean;
}

const MAX_SERVER_INPUT_JSON_CHARS = 8_192;

type ImageMediaType = ImageInput["mediaType"];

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

const ANTHROPIC_NATIVE_WEB_FETCH_TOOL: Readonly<Record<string, unknown>> = {
  type: "web_fetch_20250910",
  name: "web_fetch",
};

const DEEPSEEK_NATIVE_WEB_SEARCH_TOOL: Readonly<Record<string, unknown>> = {
  type: "deepseek_web_search",
  name: "deepseek_web_search",
};

const DEEPSEEK_NATIVE_WEB_FETCH_TOOL: Readonly<Record<string, unknown>> = {
  type: "deepseek_read_url",
  name: "deepseek_read_url",
};

function resolveAnthropicNativeWebDialect(
  raw: AnthropicNativeWebToolsDialect | undefined,
): AnthropicNativeWebToolsDialect {
  if (raw === undefined || raw === "standard") return "standard";
  if (raw === "deepseek") return "deepseek";
  throw new Error(
    `Invalid Anthropic nativeWebToolsDialect "${String(raw)}": expected "standard" or "deepseek".`,
  );
}

function encodeTools(
  tools: readonly ToolSchema[],
  nativeWebSearch: boolean,
  nativeWebFetch: boolean,
  dialect: AnthropicNativeWebToolsDialect,
): readonly Record<string, unknown>[] {
  const encoded: Record<string, unknown>[] = tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.inputSchema,
  }));
  if (dialect === "deepseek") {
    if (nativeWebSearch && !tools.some((tool) => tool.name === "deepseek_web_search")) {
      encoded.push({ ...DEEPSEEK_NATIVE_WEB_SEARCH_TOOL });
    }
    if (nativeWebFetch && !tools.some((tool) => tool.name === "deepseek_read_url")) {
      encoded.push({ ...DEEPSEEK_NATIVE_WEB_FETCH_TOOL });
    }
    return encoded;
  }
  if (nativeWebSearch && !tools.some((tool) => tool.name === "web_search")) {
    encoded.push({ ...ANTHROPIC_NATIVE_WEB_SEARCH_TOOL });
  }
  if (nativeWebFetch && !tools.some((tool) => tool.name === "web_fetch")) {
    encoded.push({ ...ANTHROPIC_NATIVE_WEB_FETCH_TOOL });
  }
  return encoded;
}

function mapAnthropicServerToolKind(name: string | undefined): ServerToolKind | null {
  if (name === "web_search" || name === "deepseek_web_search") return "web_search";
  if (name === "web_fetch" || name === "deepseek_read_url") return "web_fetch";
  return null;
}

function extractStringList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      out.push(item.trim());
    }
  }
  return out;
}

function extractAnthropicServerInput(
  initialTool: ServerToolKind,
  input: Record<string, unknown> | undefined,
): {
  readonly tool: ServerToolKind;
  readonly query?: string;
  readonly url?: string;
} {
  if (!input) {
    return { tool: initialTool };
  }
  const action = readString(input, "action");
  const tool: ServerToolKind =
    action === "open_page" || action === "find_in_page" ? "web_fetch" : initialTool;
  const queries = extractStringList(input["queries"]);
  const singleQuery = readString(input, "query") ?? readString(input, "pattern");
  const query =
    queries.length > 0
      ? queries.join("; ")
      : singleQuery && singleQuery.trim().length > 0
        ? singleQuery.trim()
        : undefined;
  const url = readString(input, "url");
  return {
    tool,
    ...(query !== undefined ? { query } : {}),
    ...(url !== undefined ? { url } : {}),
  };
}

const MAX_RAW_SERVER_SOURCE_SCAN = 64;

function parseAnthropicWebSearchResultBlock(
  id: string,
  content: unknown,
): ServerToolActivity | null {
  if (isJsonRecord(content)) {
    const contentType = readString(content, "type");
    const errorCode = readString(content, "error_code");
    if (contentType === "web_search_tool_result_error" || errorCode !== undefined) {
      return sanitizeServerToolActivity({
        id,
        tool: "web_search",
        phase: "failed",
        error: errorCode ?? "web_search_error",
      });
    }
    return null;
  }
  if (!Array.isArray(content)) return null;

  let resultCount = 0;
  let firstErrorCode: string | undefined;
  const sources: ServerToolSourceRef[] = [];
  for (const item of content) {
    if (!isJsonRecord(item)) continue;
    const itemType = readString(item, "type");
    const errCode = readString(item, "error_code");
    if (itemType === "web_search_tool_result_error" || errCode !== undefined) {
      firstErrorCode ??= errCode ?? "web_search_error";
      continue;
    }
    const url = readString(item, "url");
    if (itemType === "web_search_result" || url !== undefined) {
      resultCount += 1;
      if (url !== undefined && sources.length < MAX_RAW_SERVER_SOURCE_SCAN) {
        const title = readString(item, "title");
        const pageAge = readString(item, "page_age");
        const snippet = readString(item, "snippet");
        sources.push({
          url,
          ...(title !== undefined ? { title } : {}),
          ...(pageAge !== undefined ? { pageAge } : {}),
          ...(snippet !== undefined ? { snippet } : {}),
        });
      }
    }
  }
  if (resultCount === 0 && firstErrorCode !== undefined) {
    return sanitizeServerToolActivity({
      id,
      tool: "web_search",
      phase: "failed",
      error: firstErrorCode,
    });
  }
  return sanitizeServerToolActivity({
    id,
    tool: "web_search",
    phase: "completed",
    resultCount,
    ...(sources.length > 0 ? { sources } : {}),
  });
}

function parseAnthropicWebFetchResultBlock(
  id: string,
  content: unknown,
): ServerToolActivity | null {
  if (Array.isArray(content)) {
    for (const entry of content) {
      const parsed = parseAnthropicWebFetchResultBlock(id, entry);
      if (parsed) return parsed;
    }
    return null;
  }
  if (!isJsonRecord(content)) return null;
  const contentType = readString(content, "type");
  const errorCode = readString(content, "error_code");
  if (contentType === "web_fetch_tool_result_error" || errorCode !== undefined) {
    return sanitizeServerToolActivity({
      id,
      tool: "web_fetch",
      phase: "failed",
      error: errorCode ?? "web_fetch_error",
    });
  }
  const url = readString(content, "url");
  const doc = readRecord(content, "content");
  const title = (doc ? readString(doc, "title") : undefined) ?? readString(content, "title");
  const publishedAt =
    readString(content, "published_at") ?? (doc ? readString(doc, "published_at") : undefined);
  const sources: ServerToolSourceRef[] =
    url !== undefined
      ? [
          {
            url,
            ...(title !== undefined ? { title } : {}),
            ...(publishedAt !== undefined ? { pageAge: publishedAt } : {}),
          },
        ]
      : [];
  return sanitizeServerToolActivity({
    id,
    tool: "web_fetch",
    phase: "completed",
    ...(url !== undefined ? { url } : {}),
    ...(sources.length > 0 ? { sources } : {}),
  });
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

function isValidAnthropicOpaqueBlock(block: Readonly<Record<string, unknown>>): boolean {
  const type = block["type"];
  if (type === "thinking") {
    return typeof block["thinking"] === "string" && typeof block["signature"] === "string" && block["signature"].length > 0;
  }
  if (type === "redacted_thinking") {
    return typeof block["data"] === "string" && block["data"].length > 0;
  }
  return false;
}

function encodeMessages(
  messages: readonly LlmMessage[],
  modelId: string,
  endpointDigest: string,
): readonly AnthropicWireMessage[] {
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
        const opaque = msg.providerReasoning;
        if (
          opaque &&
          opaque.protocol === "anthropic-messages" &&
          opaque.modelId === modelId &&
          opaque.endpointDigest === endpointDigest
        ) {
          for (const rawBlock of opaque.blocks) {
            if (isValidAnthropicOpaqueBlock(rawBlock)) {
              blocks.push(rawBlock);
            }
          }
        }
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

const KNOWN_ANTHROPIC_ERROR_TYPES = new Set([
  "invalid_request_error",
  "authentication_error",
  "permission_error",
  "not_found_error",
  "request_too_large",
  "rate_limit_error",
  "api_error",
  "overloaded_error",
]);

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

function resolveAnthropicThinkingPayloads(
  config: AnthropicProviderConfig,
  maxTokens: number,
): {
  readonly thinking?: Readonly<Record<string, unknown>>;
  readonly outputConfig?: Readonly<Record<string, unknown>>;
} {
  if (config.reasoningEffort === undefined) {
    return {};
  }
  const effort = assertValidReasoningEffort(config.reasoningEffort);
  if (effort === "off") {
    return { thinking: { type: "disabled" } };
  }
  if (config.temperature !== undefined && config.temperature !== 1) {
    throw new Error(
      `Invalid Anthropic config for "${config.modelId}": temperature (${config.temperature}) must be omitted or 1 when thinking is enabled (effort="${effort}").`,
    );
  }
  const thinkingMode = config.thinkingMode ?? "budget";
  if (thinkingMode === "adaptive") {
    if (!ANTHROPIC_ADAPTIVE_EFFORTS.has(effort)) {
      throw new Error(
        `Unsupported Anthropic adaptive reasoningEffort "${effort}": expected one of off, low, medium, high, xhigh, max.`,
      );
    }
    return {
      thinking: { type: "adaptive" },
      outputConfig: { effort },
    };
  }
  const budget = config.thinkingBudgets?.[effort] ?? DEFAULT_ANTHROPIC_THINKING_BUDGETS[effort];
  if (budget === undefined || !Number.isInteger(budget) || budget < 1_024) {
    throw new Error(
      `Invalid Anthropic thinking budget for effort "${effort}": expected an integer >= 1024.`,
    );
  }
  if (maxTokens <= budget) {
    throw new Error(
      `Invalid Anthropic config for "${config.modelId}": maxOutputTokens (${maxTokens}) must exceed thinking.budget_tokens (${budget}) for effort "${effort}".`,
    );
  }
  return {
    thinking: { type: "enabled", budget_tokens: budget },
  };
}

export function createAnthropicProvider(config: AnthropicProviderConfig): ModelProvider {
  assertNoReservedHeaderConflict(config.headers);
  const fetchFn = config.fetch ?? fetch;
  const urlOpts = { allowInsecureHttp: config.allowInsecureHttp === true };
  const endpoint = resolveProviderEndpoint(config.baseUrl, "anthropic-messages", urlOpts);
  const endpointDigest = computeEndpointDigest(config.baseUrl, "anthropic-messages", urlOpts);
  const anthropicVersion = config.anthropicVersion ?? "2023-06-01";
  const maxTokens = config.maxOutputTokens ?? 4_096;
  const nativeWebSearch = config.nativeWebSearch === true;
  const nativeWebFetch = config.nativeWebFetch === true;
  const nativeWebToolsDialect = resolveAnthropicNativeWebDialect(config.nativeWebToolsDialect);
  const { thinking, outputConfig } = resolveAnthropicThinkingPayloads(config, maxTokens);

  return {
    modelId: config.modelId,
    protocol: "anthropic-messages",
    endpointDigest,
    async *stream(params: ModelStreamParams): AsyncIterable<LlmStreamChunk> {
      const systemBlocks = encodeSystemBlocks(params.system);
      const tools = encodeTools(
        params.tools,
        nativeWebSearch,
        nativeWebFetch,
        nativeWebToolsDialect,
      );
      const body: Record<string, unknown> = {
        model: config.modelId,
        max_tokens: maxTokens,
        stream: true,
        messages: encodeMessages(params.messages, config.modelId, endpointDigest),
      };
      if (systemBlocks.length > 0) body["system"] = systemBlocks;
      if (tools.length > 0) body["tools"] = tools;
      if (config.temperature !== undefined) body["temperature"] = config.temperature;
      if (thinking) body["thinking"] = thinking;
      if (outputConfig) body["output_config"] = outputConfig;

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
              "x-api-key": apiKey,
              "anthropic-version": anthropicVersion,
            },
            body: JSON.stringify(body),
            signal: params.signal,
          },
          "anthropic-messages",
        );
      } catch (error) {
        if (params.signal.aborted) throw error;
        throw sanitizeProviderThrownError(
          error,
          "anthropic-messages",
          secrets,
          "Anthropic request failed",
          "network_error",
          true,
        );
      }

      if (!response.ok) {
        const detail = await readResponseErrorText(response, secrets);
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
      const activeThinkingBlocks = new Map<number, ActiveThinkingBlock>();
      const activeServerBlocks = new Map<number, ActiveServerToolBlock>();
      const seenServerIds = new Set<string>();
      let nextToolIndex = 0;
      let stopReason: LlmStopReason | null = null;
      let sawAnyEvent = false;

      const canTrackServerId = (id: string): boolean => {
        if (seenServerIds.has(id)) return true;
        if (seenServerIds.size >= MAX_SERVER_ACTIVITIES_PER_TURN) return false;
        seenServerIds.add(id);
        return true;
      };

      try {
        for await (const sse of parseSseStream(response.body, params.signal)) {
          const trimmed = sse.data.trim();
          if (trimmed.length === 0) continue;
          sawAnyEvent = true;

        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          throw new ProviderError("Invalid JSON in Anthropic SSE event.", {
            code: "invalid_response",
            protocol: "anthropic-messages",
            retryable: false,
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
          const blockType = block ? readString(block, "type") : undefined;
          if (blockIndex !== undefined && block && blockType === "tool_use") {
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
          } else if (blockIndex !== undefined && block && blockType === "thinking") {
            activeThinkingBlocks.set(blockIndex, {
              kind: "thinking",
              thinking: readString(block, "thinking") ?? "",
              signature: readString(block, "signature") ?? "",
              data: "",
            });
          } else if (blockIndex !== undefined && block && blockType === "redacted_thinking") {
            activeThinkingBlocks.set(blockIndex, {
              kind: "redacted_thinking",
              thinking: "",
              signature: "",
              data: readString(block, "data") ?? "",
            });
          } else if (blockIndex !== undefined && block && blockType === "server_tool_use") {
            const rawToolName = readString(block, "name");
            const mappedTool = mapAnthropicServerToolKind(rawToolName);
            if (mappedTool) {
              const id = readString(block, "id") ?? `server_block_${blockIndex}`;
              if (canTrackServerId(id)) {
                const initial = extractAnthropicServerInput(mappedTool, readRecord(block, "input"));
                activeServerBlocks.set(blockIndex, {
                  id,
                  tool: initial.tool,
                  ...(initial.query !== undefined ? { query: initial.query } : {}),
                  ...(initial.url !== undefined ? { url: initial.url } : {}),
                  inputJson: "",
                  inputTruncated: false,
                });
                const activity = sanitizeServerToolActivity({
                  id,
                  tool: initial.tool,
                  phase: "started",
                  ...(initial.query !== undefined ? { query: initial.query } : {}),
                  ...(initial.url !== undefined ? { url: initial.url } : {}),
                });
                if (activity) {
                  yield { type: "server_tool_activity", activity };
                }
              }
            }
          } else if (blockIndex !== undefined && block && blockType === "web_search_tool_result") {
            const id = readString(block, "tool_use_id") ?? `server_search_${blockIndex}`;
            if (canTrackServerId(id)) {
              const activity = parseAnthropicWebSearchResultBlock(id, block["content"]);
              if (activity) {
                yield { type: "server_tool_activity", activity };
              }
            }
          } else if (blockIndex !== undefined && block && blockType === "web_fetch_tool_result") {
            const id = readString(block, "tool_use_id") ?? `server_fetch_${blockIndex}`;
            if (canTrackServerId(id)) {
              const activity = parseAnthropicWebFetchResultBlock(id, block["content"]);
              if (activity) {
                yield { type: "server_tool_activity", activity };
              }
            }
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
            const thinkingText = readString(delta, "thinking");
            if (thinkingText && thinkingText.length > 0) {
              if (blockIndex !== undefined) {
                const active = activeThinkingBlocks.get(blockIndex);
                if (active && active.kind === "thinking") {
                  active.thinking += thinkingText;
                }
              }
              yield { type: "reasoning_delta", text: thinkingText };
            }
          } else if (deltaType === "signature_delta" && blockIndex !== undefined) {
            const sig = readString(delta, "signature");
            const active = activeThinkingBlocks.get(blockIndex);
            if (active && active.kind === "thinking" && sig && sig.length > 0) {
              active.signature += sig;
            }
          } else if (deltaType === "input_json_delta" && blockIndex !== undefined) {
            const serverBlock = activeServerBlocks.get(blockIndex);
            const partial = readString(delta, "partial_json");
            if (serverBlock) {
              if (partial !== undefined && partial.length > 0 && !serverBlock.inputTruncated) {
                if (serverBlock.inputJson.length + partial.length <= MAX_SERVER_INPUT_JSON_CHARS) {
                  serverBlock.inputJson += partial;
                } else {
                  serverBlock.inputTruncated = true;
                }
              }
            } else {
              const toolIndex = blockToToolIndex.get(blockIndex);
              if (toolIndex !== undefined && partial !== undefined && partial.length > 0) {
                yield {
                  type: "tool_call_delta",
                  index: toolIndex,
                  argumentsDelta: partial,
                };
              }
            }
          }
          continue;
        }

        if (eventType === "content_block_stop") {
          const blockIndex = readNumber(parsed, "index");
          if (blockIndex !== undefined) {
            const serverBlock = activeServerBlocks.get(blockIndex);
            if (serverBlock) {
              activeServerBlocks.delete(blockIndex);
              if (!serverBlock.inputTruncated && serverBlock.inputJson.trim().length > 0) {
                const parsedArgs = parseToolArguments(serverBlock.inputJson);
                if (parsedArgs.ok) {
                  const extracted = extractAnthropicServerInput(serverBlock.tool, parsedArgs.value);
                  const changed =
                    extracted.tool !== serverBlock.tool ||
                    (extracted.query !== undefined && extracted.query !== serverBlock.query) ||
                    (extracted.url !== undefined && extracted.url !== serverBlock.url);
                  if (changed) {
                    const activity = sanitizeServerToolActivity({
                      id: serverBlock.id,
                      tool: extracted.tool,
                      phase: "in_progress",
                      ...(extracted.query !== undefined ? { query: extracted.query } : {}),
                      ...(extracted.url !== undefined ? { url: extracted.url } : {}),
                    });
                    if (activity) {
                      yield { type: "server_tool_activity", activity };
                    }
                  }
                }
              }
            }
            const active = activeThinkingBlocks.get(blockIndex);
            if (active) {
              activeThinkingBlocks.delete(blockIndex);
              if (active.kind === "thinking" && active.signature.length > 0) {
                yield {
                  type: "reasoning_opaque",
                  block: {
                    type: "thinking",
                    thinking: active.thinking,
                    signature: active.signature,
                  },
                };
              } else if (active.kind === "redacted_thinking" && active.data.length > 0) {
                yield {
                  type: "reasoning_opaque",
                  block: {
                    type: "redacted_thinking",
                    data: active.data,
                  },
                };
              }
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
          const rawErrType = errObj ? readString(errObj, "type") : undefined;
          const safeErrType = sanitizeUpstreamErrorToken(rawErrType, KNOWN_ANTHROPIC_ERROR_TYPES);
          const errMsg = errObj ? readString(errObj, "message") : undefined;
          const cleanMsg = redactProviderSecrets(errMsg ?? "unknown error", secrets);
            throw new ProviderError(
              `Anthropic stream error${safeErrType ? ` (${safeErrType})` : ""}: ${cleanMsg}`,
              {
                code: "stream_error",
                protocol: "anthropic-messages",
                retryable: rawErrType === "overloaded_error" || rawErrType === "rate_limit_error",
              },
            );
          }
        }
      } catch (error) {
        if (params.signal.aborted) throw error;
        throw sanitizeProviderThrownError(
          error,
          "anthropic-messages",
          secrets,
          "Anthropic stream failed",
          "stream_error",
          true,
        );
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
