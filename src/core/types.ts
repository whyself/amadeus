export interface SystemBlock {
  readonly text: string;
  readonly cacheControl?: "ephemeral";
}

export type JsonSchemaObject = Readonly<Record<string, unknown>>;

export interface ToolSchema {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
}

export interface ToolCallIntent {
  readonly id: string;
  readonly name: string;
  readonly argumentsJson: string;
}

export type ImageMediaType = "image/png" | "image/jpeg" | "image/webp" | "image/gif";

export interface ImageInput {
  readonly mediaType: ImageMediaType;
  readonly dataBase64: string;
}

export interface ToolExecutionOutcome {
  readonly output: string;
  readonly isError: boolean;
  readonly images?: readonly ImageInput[];
  readonly offloadPath?: string;
}

export interface ToolResultRecord extends ToolExecutionOutcome {
  readonly callId: string;
  readonly name: string;
  readonly durationMs: number;
}

export interface ProviderReasoningState {
  readonly protocol: string;
  readonly modelId: string;
  readonly endpointDigest: string;
  readonly blocks: readonly Readonly<Record<string, unknown>>[];
}

export type LlmMessage =
  | {
      readonly role: "user";
      readonly content: string;
      readonly images?: readonly ImageInput[];
    }
  | {
      readonly role: "assistant";
      readonly content: string;
      readonly reasoning?: string;
      readonly providerReasoning?: ProviderReasoningState;
      readonly toolCalls?: readonly ToolCallIntent[];
    }
  | {
      readonly role: "tool";
      readonly callId: string;
      readonly toolName: string;
      readonly content: string;
      readonly isError: boolean;
      readonly images?: readonly ImageInput[];
    };

export type LlmStopReason = "stop" | "tool_use" | "max_tokens" | "content_filter";

export interface LlmUsage {
  readonly uncachedInputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
}

export function emptyUsage(): LlmUsage {
  return {
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
  };
}

export function addUsage(a: LlmUsage, b: LlmUsage): LlmUsage {
  return {
    uncachedInputTokens: a.uncachedInputTokens + b.uncachedInputTokens,
    cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
    cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
    outputTokens: a.outputTokens + b.outputTokens,
  };
}

export function totalInputTokens(usage: LlmUsage): number {
  return usage.uncachedInputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
}

export function totalTurnTokens(usage: LlmUsage): number {
  return totalInputTokens(usage) + usage.outputTokens;
}

export type ServerToolKind = "web_search" | "web_fetch";

export type ServerToolPhase = "started" | "in_progress" | "completed" | "failed";

export const MAX_SERVER_ACTIVITIES_PER_TURN = 32;
export const MAX_SERVER_ACTIVITY_SOURCES = 8;
export const MAX_SERVER_ACTIVITY_ID_CHARS = 128;
export const MAX_SERVER_ACTIVITY_QUERY_CHARS = 256;
export const MAX_SERVER_ACTIVITY_URL_CHARS = 1_024;
export const MAX_SERVER_ACTIVITY_TITLE_CHARS = 200;
export const MAX_SERVER_ACTIVITY_PAGE_AGE_CHARS = 64;
export const MAX_SERVER_ACTIVITY_SNIPPET_CHARS = 240;
export const MAX_SERVER_ACTIVITY_ERROR_CHARS = 240;

export interface ServerToolSourceRef {
  readonly title?: string;
  readonly url: string;
  readonly pageAge?: string;
  readonly snippet?: string;
}

export interface ServerToolActivity {
  readonly id: string;
  readonly tool: ServerToolKind;
  readonly phase: ServerToolPhase;
  readonly query?: string;
  readonly url?: string;
  readonly resultCount?: number;
  readonly sources?: readonly ServerToolSourceRef[];
  readonly error?: string;
}

export type LlmStreamChunk =
  | { readonly type: "text_delta"; readonly text: string }
  | { readonly type: "reasoning_delta"; readonly text: string }
  | { readonly type: "reasoning_opaque"; readonly block: Readonly<Record<string, unknown>> }
  | { readonly type: "server_tool_activity"; readonly activity: ServerToolActivity }
  | {
      readonly type: "tool_call_delta";
      readonly index: number;
      readonly id?: string;
      readonly name?: string;
      readonly argumentsDelta: string;
    }
  | { readonly type: "usage"; readonly usage: LlmUsage }
  | { readonly type: "finish"; readonly stopReason: LlmStopReason };

export interface ModelStreamParams {
  readonly system: readonly SystemBlock[];
  readonly tools: readonly ToolSchema[];
  readonly messages: readonly LlmMessage[];
  readonly signal: AbortSignal;
}

export interface ModelProvider {
  readonly modelId: string;
  readonly protocol?: string | undefined;
  readonly endpointDigest?: string | undefined;
  stream(params: ModelStreamParams): AsyncIterable<LlmStreamChunk>;
}

export interface LoopGuardConfig {
  readonly maxIterations?: number;
  readonly maxTotalTokens: number;
  readonly maxConsecutiveDuplicates: number;
  readonly turnTimeoutMs?: number;
}

export type LoopAbortReason =
  | "max_iterations"
  | "token_budget"
  | "duplicate_loop"
  | "user_abort"
  | "turn_timeout"
  | "stream_incomplete"
  | "provider_error"
  | "content_filter";

export type AgentLoopEvent =
  | { readonly type: "turn_start"; readonly iteration: number }
  | { readonly type: "text_delta"; readonly text: string }
  | { readonly type: "reasoning_delta"; readonly text: string }
  | { readonly type: "server_tool_activity"; readonly activity: ServerToolActivity }
  | { readonly type: "usage"; readonly iteration: number; readonly usage: LlmUsage }
  | { readonly type: "tool_exec_start"; readonly call: ToolCallIntent }
  | {
      readonly type: "tool_exec_end";
      readonly callId: string;
      readonly name: string;
      readonly output: string;
      readonly isError: boolean;
      readonly durationMs: number;
    }
  | { readonly type: "loop_aborted"; readonly reason: LoopAbortReason; readonly message?: string }
  | {
      readonly type: "turn_end";
      readonly totalIterations: number;
      readonly stopReason: "stop" | "max_tokens";
      readonly truncated: boolean;
    };

export interface TurnRecord {
  readonly assistantText: string;
  readonly reasoningText: string;
  readonly providerReasoning?: ProviderReasoningState;
  readonly serverActivities?: readonly ServerToolActivity[];
  readonly toolCalls: readonly ToolCallIntent[];
  readonly results: readonly ToolResultRecord[];
  readonly usage: LlmUsage;
  readonly stopReason: LlmStopReason;
}
