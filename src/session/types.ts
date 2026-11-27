import type {
  ImageMediaType,
  LlmMessage,
  LlmStopReason,
  LlmUsage,
  ProviderReasoningState,
  ServerToolActivity,
  SystemBlock,
  ToolCallIntent,
  ToolSchema,
} from "../core/types.ts";

export interface ImageRef {
  readonly path: string;
  readonly mediaType: ImageMediaType;
  readonly sha256?: string;
}

export interface CarriedFromRef {
  readonly segment: number;
  readonly seq: number;
  readonly id: string;
}

export interface EventEnvelope {
  readonly id: string;
  readonly seq: number;
  readonly parentId: string | null;
  readonly ts: string;
  readonly carriedFrom?: CarriedFromRef;
}

export type RequestHeaderReason = "initial" | "resume" | "change";

export interface RequestHeaderSnapshot {
  readonly model: string;
  readonly profileId?: string;
  readonly protocol?: string;
  readonly reasoningEffort?: string;
  readonly endpointDigest?: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly prefixHash: string;
  readonly system: readonly SystemBlock[];
  readonly tools: readonly ToolSchema[];
}

export interface CarriedToolClearedState {
  readonly clearedUpToSeq: number;
  readonly minTokensToClear: number;
  readonly protectedTools: readonly string[];
}

export interface SessionPointer {
  readonly version: 1;
  readonly activeSegment: number;
  readonly activeFile: string;
}

export interface SessionSegmentInfo {
  readonly segment: number;
  readonly relativeFile: string;
  readonly filePath: string;
}

export interface SystemTriggerSignal {
  readonly deliveryId: string;
  readonly ruleId: string;
  readonly ruleName: string;
  readonly kind: "schedule" | "event_trigger";
  readonly prompt: string;
  readonly triggeredAt: string;
  readonly eventContext?: string;
  readonly coalescedCount?: number;
}

export type SessionEventPayload =
  | {
      readonly type: "session_created";
      readonly model: string;
      readonly workspace: string;
    }
  | {
      readonly type: "segment_started";
      readonly segment: number;
      readonly prevSegment: number;
      readonly prevFile: string;
      readonly handoffSummary: string;
      readonly coveredUpToSeq: number;
      readonly compactionModel: string;
    }
  | {
      readonly type: "segment_sealed";
      readonly segment: number;
      readonly nextSegment: number;
      readonly nextFile: string;
      readonly coveredUpToSeq: number;
      readonly handoffSummary: string;
      readonly compactionModel: string;
    }
  | {
      readonly type: "request_header";
      readonly reason: RequestHeaderReason;
      readonly header: RequestHeaderSnapshot;
    }
  | {
      readonly type: "user_message";
      readonly content: string;
      readonly channel: string;
      readonly origin?: "system_trigger";
      readonly attachedTriggers?: readonly SystemTriggerSignal[];
      readonly turnMetaLines?: readonly string[];
      readonly pluginTurnMetaCleared?: boolean;
      readonly images?: readonly ImageRef[];
      readonly attachedPaths?: readonly string[];
    }
  | {
      readonly type: "assistant_message";
      readonly content: string;
      readonly reasoning?: string;
      readonly providerReasoning?: ProviderReasoningState;
      readonly serverActivities?: readonly ServerToolActivity[];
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
      readonly type: "usage_recorded";
      readonly usage: LlmUsage;
      readonly source?: "turn" | "compaction";
    };

export type SessionEvent = EventEnvelope & SessionEventPayload;

export interface SessionSegmentEvents {
  readonly segment: number;
  readonly relativeFile: string;
  readonly filePath: string;
  readonly sealed: boolean;
  readonly events: readonly SessionEvent[];
  readonly warnings: readonly SessionLoadWarning[];
}

export interface ReadSegmentsOptions {
  readonly afterSegment?: number;
  readonly limit?: number;
  readonly sealedOnly?: boolean;
}

export interface SessionRecoveryReport {
  readonly activeSegment: number;
  readonly activeFile: string;
  readonly rolledForward: boolean;
  readonly recoveredPointer: boolean;
  readonly warnings: readonly string[];
}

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

export interface ReconstructedRequest {
  readonly targetSeq: number;
  readonly headerSeq: number;
  readonly model: string;
  readonly profileId?: string;
  readonly protocol?: string;
  readonly reasoningEffort?: string;
  readonly endpointDigest?: string;
  readonly prefixHash: string;
  readonly system: readonly SystemBlock[];
  readonly tools: readonly ToolSchema[];
  readonly messages: readonly LlmMessage[];
}
