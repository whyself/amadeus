import { StreamAccumulator } from "./stream-accumulator.ts";
import { executeToolCalls } from "./tool-scheduler.ts";
import { totalTurnTokens } from "./types.ts";
import type {
  AgentLoopEvent,
  LlmMessage,
  LlmUsage,
  LoopGuardConfig,
  ModelProvider,
  SystemBlock,
  ToolCallIntent,
  ToolExecutionOutcome,
  ToolSchema,
  TurnRecord,
} from "./types.ts";

export interface AgentLoopContext {
  readonly system: readonly SystemBlock[];
  readonly tools: readonly ToolSchema[];
  readonly messages: readonly LlmMessage[];
}

export interface AgentLoopDeps {
  readonly provider: ModelProvider;
  readonly getContext: () => Promise<AgentLoopContext>;
  readonly executeTool: (
    call: ToolCallIntent,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<ToolExecutionOutcome>;
  readonly isConcurrencySafe?: (toolName: string) => boolean;
  readonly onEvent: (event: AgentLoopEvent) => Promise<void> | void;
  readonly appendTurn: (turn: TurnRecord) => Promise<void>;
  readonly guard: LoopGuardConfig;
  readonly signal: AbortSignal;
}

const DEFAULT_CONCURRENCY_SAFE = (): boolean => false;

export const CACHE_READ_BUDGET_WEIGHT = 0.1;

export function calculateTurnBudgetTokens(usage: LlmUsage): number {
  return (
    usage.uncachedInputTokens +
    usage.cacheWriteTokens +
    usage.outputTokens +
    Math.ceil(usage.cacheReadTokens * CACHE_READ_BUDGET_WEIGHT)
  );
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (typeof value === "object" && value !== null) {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      sorted[key] = canonicalizeJsonValue(record[key]);
    }
    return sorted;
  }
  return value;
}

function canonicalizeArguments(raw: string): string {
  try {
    return JSON.stringify(canonicalizeJsonValue(JSON.parse(raw)));
  } catch {
    return raw.trim();
  }
}

function buildCallSignature(calls: readonly ToolCallIntent[]): string {
  return JSON.stringify(calls.map((call) => [call.name, canonicalizeArguments(call.argumentsJson)]));
}

export async function runAgentLoop(deps: AgentLoopDeps): Promise<void> {
  const isConcurrencySafe = deps.isConcurrencySafe ?? DEFAULT_CONCURRENCY_SAFE;
  let iteration = 0;
  let effectiveTotalTokens = 0;
  let lastSignature = "";
  let duplicateCount = 0;

  const maxIterations = deps.guard.maxIterations;
  const turnTimeoutMs = deps.guard.turnTimeoutMs;

  while (maxIterations === undefined || iteration < maxIterations) {
    if (deps.signal.aborted) {
      await deps.onEvent({ type: "loop_aborted", reason: "user_abort" });
      return;
    }

    iteration++;
    await deps.onEvent({ type: "turn_start", iteration });

    const ctx = await deps.getContext();
    if (deps.signal.aborted) {
      await deps.onEvent({ type: "loop_aborted", reason: "user_abort" });
      return;
    }
    const timeoutSignal =
      turnTimeoutMs !== undefined ? AbortSignal.timeout(turnTimeoutMs) : null;
    const turnSignal = timeoutSignal
      ? AbortSignal.any([deps.signal, timeoutSignal])
      : deps.signal;
    const accumulator = new StreamAccumulator();

    try {
      for await (const chunk of deps.provider.stream({
        system: ctx.system,
        tools: ctx.tools,
        messages: ctx.messages,
        signal: turnSignal,
      })) {
        const mergedActivity = accumulator.push(chunk);
        if (chunk.type === "text_delta") {
          await deps.onEvent({ type: "text_delta", text: chunk.text });
        } else if (chunk.type === "reasoning_delta") {
          await deps.onEvent({ type: "reasoning_delta", text: chunk.text });
        } else if (chunk.type === "server_tool_activity" && mergedActivity) {
          await deps.onEvent({ type: "server_tool_activity", activity: mergedActivity });
        }
      }
    } catch (error) {
      if (deps.signal.aborted) {
        await deps.onEvent({ type: "loop_aborted", reason: "user_abort" });
        return;
      }
      if (timeoutSignal?.aborted) {
        await deps.onEvent({
          type: "loop_aborted",
          reason: "turn_timeout",
          message: `LLM turn timed out after ${turnTimeoutMs}ms.`,
        });
        return;
      }
      const detail = error instanceof Error ? error.message : String(error);
      try {
        await deps.onEvent({
          type: "loop_aborted",
          reason: "provider_error",
          message: detail,
        });
      } catch {
        void 0;
      }
      throw error;
    }

    if (deps.signal.aborted) {
      await deps.onEvent({ type: "loop_aborted", reason: "user_abort" });
      return;
    }
    if (timeoutSignal?.aborted) {
      await deps.onEvent({
        type: "loop_aborted",
        reason: "turn_timeout",
        message: `LLM turn timed out after ${turnTimeoutMs}ms.`,
      });
      return;
    }

    const turn = accumulator.finalize();
    const singleTurnTokens = totalTurnTokens(turn.usage);
    effectiveTotalTokens += calculateTurnBudgetTokens(turn.usage);
    const budgetTokens = Math.max(effectiveTotalTokens, singleTurnTokens);
    await deps.onEvent({ type: "usage", iteration, usage: turn.usage });

    if (turn.stopReason === null) {
      await deps.onEvent({
        type: "loop_aborted",
        reason: "stream_incomplete",
        message: "Model stream closed without an explicit finish signal.",
      });
      return;
    }

    if (turn.stopReason === "content_filter") {
      await deps.onEvent({
        type: "loop_aborted",
        reason: "content_filter",
        message: "Model generation stopped by content filter.",
      });
      return;
    }

    const providerReasoning =
      turn.opaqueReasoningBlocks.length > 0 &&
      deps.provider.protocol &&
      deps.provider.endpointDigest
        ? {
            protocol: deps.provider.protocol,
            modelId: deps.provider.modelId,
            endpointDigest: deps.provider.endpointDigest,
            blocks: turn.opaqueReasoningBlocks,
          }
        : undefined;

    if (turn.toolCalls.length === 0) {
      const finalStopReason = turn.stopReason === "max_tokens" ? "max_tokens" : "stop";
      await deps.appendTurn({
        assistantText: turn.assistantText,
        reasoningText: turn.reasoningText,
        ...(providerReasoning ? { providerReasoning } : {}),
        ...(turn.serverActivities.length > 0 ? { serverActivities: turn.serverActivities } : {}),
        toolCalls: [],
        results: [],
        usage: turn.usage,
        stopReason: turn.stopReason,
      });
      await deps.onEvent({
        type: "turn_end",
        totalIterations: iteration,
        stopReason: finalStopReason,
        truncated: finalStopReason === "max_tokens",
      });
      return;
    }

    if (budgetTokens >= deps.guard.maxTotalTokens) {
      await deps.onEvent({
        type: "loop_aborted",
        reason: "token_budget",
        message: `Token budget exceeded (${budgetTokens} >= ${deps.guard.maxTotalTokens}).`,
      });
      return;
    }

    const signature = buildCallSignature(turn.toolCalls);
    duplicateCount = signature === lastSignature ? duplicateCount + 1 : 0;
    lastSignature = signature;
    if (duplicateCount >= deps.guard.maxConsecutiveDuplicates) {
      await deps.onEvent({
        type: "loop_aborted",
        reason: "duplicate_loop",
        message: `Detected ${duplicateCount} consecutive duplicate tool call turns.`,
      });
      return;
    }

    const results = await executeToolCalls({
      calls: turn.toolCalls,
      stopReason: turn.stopReason,
      isConcurrencySafe,
      executeTool: deps.executeTool,
      onEvent: deps.onEvent,
      signal: deps.signal,
    });

    await deps.appendTurn({
      assistantText: turn.assistantText,
      reasoningText: turn.reasoningText,
      ...(providerReasoning ? { providerReasoning } : {}),
      ...(turn.serverActivities.length > 0 ? { serverActivities: turn.serverActivities } : {}),
      toolCalls: turn.toolCalls,
      results,
      usage: turn.usage,
      stopReason: turn.stopReason,
    });

    if (deps.signal.aborted) {
      await deps.onEvent({ type: "loop_aborted", reason: "user_abort" });
      return;
    }
  }

  await deps.onEvent({
    type: "loop_aborted",
    reason: "max_iterations",
    message: `Reached max iterations (${deps.guard.maxIterations}).`,
  });
}
