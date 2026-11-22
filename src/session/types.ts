import type { ImageMediaType, LlmStopReason, LlmUsage, ToolCallIntent } from "../core/types.ts";

export interface ImageRef {
  readonly path: string;
  readonly mediaType: ImageMediaType;
}

export interface EventEnvelope {
  readonly id: string;
  readonly seq: number;
  readonly parentId: string | null;
  readonly ts: string;
}

export type SessionEventPayload =
  | {
      readonly type: "session_created";
      readonly model: string;
      readonly workspace: string;
    }
  | {
      readonly type: "user_message";
      readonly content: string;
      readonly channel: string;
      readonly images?: readonly ImageRef[];
    }
  | {
      readonly type: "assistant_message";
      readonly content: string;
      readonly reasoning?: string;
      readonly toolCalls?: readonly ToolCallIntent[];
      readonly stopReason: LlmStopReason;
    }
  | {
      readonly type: "tool_result";
      readonly callId: string;
      readonly toolName: string;
      readonly content: string;
      readonly offloadPath?: string;
      readonly images?: readonly ImageRef[];
      readonly isError: boolean;
      readonly durationMs: number;
    }
  | {
      readonly type: "hook_blocked";
      readonly hookName: string;
      readonly toolName: string;
      readonly reason: string;
    }
  | {
      readonly type: "tool_cleared_checkpoint";
      readonly clearedUpToSeq: number;
      readonly minTokensToClear: number;
      readonly protectedTools: readonly string[];
    }
  | {
      readonly type: "compaction_checkpoint";
      readonly coveredUpToSeq: number;
      readonly handoffSummary: string;
    }
  | {
      readonly type: "usage_recorded";
      readonly usage: LlmUsage;
    };

export type SessionEvent = EventEnvelope & SessionEventPayload;

export interface SessionLoadWarning {
  readonly line: number;
  readonly isTrailingLine: boolean;
  readonly reason: string;
}

export interface SessionLoadResult {
  readonly events: readonly SessionEvent[];
  readonly warnings: readonly SessionLoadWarning[];
}

export interface SessionMetrics {
  readonly totalUsage: LlmUsage;
  readonly cacheHitRatio: number;
  readonly turnCount: number;
  readonly toolCallCount: number;
  readonly toolErrorCount: number;
  readonly hookBlockedCount: number;
}
