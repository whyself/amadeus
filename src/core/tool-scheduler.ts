import { parseToolArguments } from "./stream-accumulator.ts";
import type {
  AgentLoopEvent,
  LlmStopReason,
  ToolCallIntent,
  ToolExecutionOutcome,
  ToolResultRecord,
} from "./types.ts";

export interface ToolExecutionBatch {
  readonly concurrent: boolean;
  readonly calls: readonly ToolCallIntent[];
}

export function partitionToolCalls(
  calls: readonly ToolCallIntent[],
  isConcurrencySafe: (toolName: string) => boolean,
): ToolExecutionBatch[] {
  const batches: ToolExecutionBatch[] = [];

  for (const call of calls) {
    const safe = isConcurrencySafe(call.name);
    const last = batches[batches.length - 1];
    if (safe && last && last.concurrent) {
      batches[batches.length - 1] = {
        concurrent: true,
        calls: [...last.calls, call],
      };
    } else {
      batches.push({ concurrent: safe, calls: [call] });
    }
  }

  return batches;
}

export interface ExecuteToolCallsParams {
  readonly calls: readonly ToolCallIntent[];
  readonly stopReason: LlmStopReason;
  readonly isConcurrencySafe: (toolName: string) => boolean;
  readonly executeTool: (
    call: ToolCallIntent,
    args: Record<string, unknown>,
    signal: AbortSignal,
  ) => Promise<ToolExecutionOutcome>;
  readonly onEvent: (event: AgentLoopEvent) => Promise<void> | void;
  readonly signal: AbortSignal;
}

function skippedAbortedResult(call: ToolCallIntent): ToolResultRecord {
  return {
    callId: call.id,
    name: call.name,
    output: `Error: tool "${call.name}" skipped because the operation was aborted.`,
    isError: true,
    durationMs: 0,
  };
}

async function runSingleToolSafely(
  call: ToolCallIntent,
  stopReason: LlmStopReason,
  executeTool: ExecuteToolCallsParams["executeTool"],
  signal: AbortSignal,
): Promise<ToolResultRecord> {
  const startedAt = performance.now();

  if (signal.aborted) {
    return skippedAbortedResult(call);
  }

  if (call.name.trim().length === 0) {
    return {
      callId: call.id,
      name: call.name,
      output: "Error: tool call is missing a valid tool name.",
      isError: true,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  const parsed = parseToolArguments(call.argumentsJson);
  if (!parsed.ok) {
    const message =
      stopReason === "max_tokens"
        ? `Error: tool "${call.name}" arguments were truncated by max_tokens limit (${parsed.error}). Split the payload or reduce argument size and retry.`
        : `Error: ${parsed.error}`;
    return {
      callId: call.id,
      name: call.name,
      output: message,
      isError: true,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }

  try {
    const outcome = await executeTool(call, parsed.value, signal);
    return {
      callId: call.id,
      name: call.name,
      output: outcome.output,
      isError: outcome.isError,
      ...(outcome.images && outcome.images.length > 0 ? { images: outcome.images } : {}),
      ...(outcome.offloadPath ? { offloadPath: outcome.offloadPath } : {}),
      durationMs: Math.round(performance.now() - startedAt),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      callId: call.id,
      name: call.name,
      output: `Error: tool "${call.name}" failed: ${detail}`,
      isError: true,
      durationMs: Math.round(performance.now() - startedAt),
    };
  }
}

export async function executeToolCalls(
  params: ExecuteToolCallsParams,
): Promise<ToolResultRecord[]> {
  const batches = partitionToolCalls(params.calls, params.isConcurrencySafe);
  const allResults: ToolResultRecord[] = [];

  for (const batch of batches) {
    if (params.signal.aborted) {
      for (const call of batch.calls) {
        allResults.push(skippedAbortedResult(call));
      }
      continue;
    }

    if (batch.concurrent && batch.calls.length > 1) {
      for (const call of batch.calls) {
        await params.onEvent({ type: "tool_exec_start", call });
      }
      const batchResults = await Promise.all(
        batch.calls.map((call) =>
          runSingleToolSafely(call, params.stopReason, params.executeTool, params.signal),
        ),
      );
      for (const result of batchResults) {
        allResults.push(result);
        await params.onEvent({
          type: "tool_exec_end",
          callId: result.callId,
          name: result.name,
          output: result.output,
          isError: result.isError,
          durationMs: result.durationMs,
        });
      }
      continue;
    }

    for (const call of batch.calls) {
      await params.onEvent({ type: "tool_exec_start", call });
      const result = await runSingleToolSafely(
        call,
        params.stopReason,
        params.executeTool,
        params.signal,
      );
      allResults.push(result);
      await params.onEvent({
        type: "tool_exec_end",
        callId: result.callId,
        name: result.name,
        output: result.output,
        isError: result.isError,
        durationMs: result.durationMs,
      });
    }
  }

  return allResults;
}
