import { estimateTokens } from "../context/tokens.ts";
import { addUsage, emptyUsage, totalInputTokens } from "../core/types.ts";
import type { ImageInput, LlmMessage, ToolCallIntent } from "../core/types.ts";
import { loadImageRef } from "./store.ts";
import type {
  ImageRef,
  ReconstructedRequest,
  RequestHeaderSnapshot,
  SessionEvent,
  SessionMetrics,
} from "./types.ts";

type SegmentStartedEvent = Extract<SessionEvent, { type: "segment_started" }>;
type ToolClearedCheckpointEvent = Extract<SessionEvent, { type: "tool_cleared_checkpoint" }>;
type ToolResultEvent = Extract<SessionEvent, { type: "tool_result" }>;
type RequestHeaderEvent = Extract<SessionEvent, { type: "request_header" }>;

function findSegmentStarted(events: readonly SessionEvent[]): SegmentStartedEvent | null {
  for (const ev of events) {
    if (ev.type === "segment_started") {
      return ev;
    }
  }
  return null;
}

function findLastToolClearedCheckpoint(
  events: readonly SessionEvent[],
): ToolClearedCheckpointEvent | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev && ev.type === "tool_cleared_checkpoint") {
      return ev;
    }
  }
  return null;
}

export function findLatestRequestHeader(
  events: readonly SessionEvent[],
): RequestHeaderEvent | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev && ev.type === "request_header") {
      return ev;
    }
  }
  return null;
}

export function requestHeaderEquals(
  a: RequestHeaderSnapshot,
  b: RequestHeaderSnapshot,
): boolean {
  if (a.model !== b.model || a.prefixHash !== b.prefixHash) return false;
  return JSON.stringify(a.system) === JSON.stringify(b.system) &&
    JSON.stringify(a.tools) === JSON.stringify(b.tools);
}

function formatClearedPlaceholder(event: ToolResultEvent): string {
  const offloadHint = event.offloadPath ? `, offloadPath=${event.offloadPath}` : "";
  const originalTokens = estimateTokens(event.content);
  return `[Tool output cleared: tool=${event.toolName}, originalTokens=${originalTokens}${offloadHint}]`;
}

function shouldClearToolEvent(
  event: ToolResultEvent,
  toolCleared: ToolClearedCheckpointEvent | null,
  protectedTools: ReadonlySet<string>,
): boolean {
  if (toolCleared === null) return false;
  if (event.seq > toolCleared.clearedUpToSeq) return false;
  if (protectedTools.has(event.toolName)) return false;
  const hasImages = event.images !== undefined && event.images.length > 0;
  return hasImages || estimateTokens(event.content) >= toolCleared.minTokensToClear;
}

interface TaggedMessage {
  readonly message: LlmMessage;
  readonly seq: number | null;
}

function deduplicateToolCalls(calls: readonly ToolCallIntent[]): ToolCallIntent[] {
  const seen = new Set<string>();
  const unique: ToolCallIntent[] = [];
  for (const call of calls) {
    if (seen.has(call.id)) continue;
    seen.add(call.id);
    unique.push(call);
  }
  return unique;
}

function sanitizeToolPairs(entries: readonly TaggedMessage[]): TaggedMessage[] {
  const sanitized: TaggedMessage[] = [];
  let pendingToolCalls: Map<string, ToolCallIntent> | null = null;

  const flushMissingToolResults = (): void => {
    if (!pendingToolCalls) return;
    for (const call of pendingToolCalls.values()) {
      sanitized.push({
        seq: null,
        message: {
          role: "tool",
          callId: call.id,
          toolName: call.name,
          content: "Error: tool execution was interrupted before a result was recorded.",
          isError: true,
        },
      });
    }
    pendingToolCalls = null;
  };

  for (const entry of entries) {
    const msg = entry.message;
    if (msg.role === "tool") {
      if (!pendingToolCalls || !pendingToolCalls.has(msg.callId)) {
        continue;
      }
      pendingToolCalls.delete(msg.callId);
      sanitized.push(entry);
      if (pendingToolCalls.size === 0) {
        pendingToolCalls = null;
      }
      continue;
    }

    flushMissingToolResults();

    if (msg.role === "assistant" && msg.toolCalls && msg.toolCalls.length > 0) {
      const uniqueCalls = deduplicateToolCalls(msg.toolCalls);
      sanitized.push({
        seq: entry.seq,
        message:
          uniqueCalls.length === msg.toolCalls.length ? msg : { ...msg, toolCalls: uniqueCalls },
      });
      pendingToolCalls = new Map(uniqueCalls.map((call) => [call.id, call]));
      continue;
    }

    sanitized.push(entry);
  }

  flushMissingToolResults();
  return sanitized;
}

export interface ProjectMessagesOptions {
  readonly resolvedImagesBySeq?: ReadonlyMap<number, readonly ImageInput[]>;
  readonly missingImagesBySeq?: ReadonlyMap<number, readonly string[]>;
}

function appendOmittedImagesNote(
  content: string,
  missingPaths: readonly string[] | undefined,
): string {
  if (!missingPaths || missingPaths.length === 0) return content;
  const note = missingPaths.map(() => "[Image omitted: unavailable]").join("\n");
  return content.length > 0 ? `${content}\n${note}` : note;
}

function prependTurnMeta(content: string, turnMetaLines: readonly string[] | undefined): string {
  if (!turnMetaLines || turnMetaLines.length === 0) return content;
  const metaParts = turnMetaLines.map((line) => line.trim()).filter((line) => line.length > 0);
  if (metaParts.length === 0) return content;
  return `<turn_meta>\n${metaParts.join("\n")}\n</turn_meta>\n${content}`;
}

function projectTaggedMessages(
  events: readonly SessionEvent[],
  options?: ProjectMessagesOptions,
): TaggedMessage[] {
  const segmentStarted = findSegmentStarted(events);
  const toolCleared = findLastToolClearedCheckpoint(events);
  const protectedTools = new Set(toolCleared?.protectedTools ?? []);

  const rawEntries: TaggedMessage[] = [];

  if (segmentStarted) {
    rawEntries.push({
      seq: null,
      message: {
        role: "user",
        content: `[Compaction Handoff Summary]\n${segmentStarted.handoffSummary}`,
      },
    });
  }

  for (const ev of events) {
    switch (ev.type) {
      case "user_message": {
        const images = options?.resolvedImagesBySeq?.get(ev.seq);
        const withOmitted = appendOmittedImagesNote(
          ev.content,
          options?.missingImagesBySeq?.get(ev.seq),
        );
        const content = prependTurnMeta(withOmitted, ev.turnMetaLines);
        rawEntries.push({
          seq: ev.seq,
          message: {
            role: "user",
            content,
            ...(images && images.length > 0 ? { images } : {}),
          },
        });
        break;
      }
      case "assistant_message":
        rawEntries.push({
          seq: ev.seq,
          message: {
            role: "assistant",
            content: ev.content,
            ...(ev.reasoning !== undefined ? { reasoning: ev.reasoning } : {}),
            ...(ev.toolCalls !== undefined && ev.toolCalls.length > 0
              ? { toolCalls: ev.toolCalls }
              : {}),
          },
        });
        break;
      case "tool_result": {
        const shouldClear = shouldClearToolEvent(ev, toolCleared, protectedTools);
        const images = shouldClear ? undefined : options?.resolvedImagesBySeq?.get(ev.seq);
        const baseContent = shouldClear ? formatClearedPlaceholder(ev) : ev.content;
        const content = shouldClear
          ? baseContent
          : appendOmittedImagesNote(baseContent, options?.missingImagesBySeq?.get(ev.seq));
        rawEntries.push({
          seq: ev.seq,
          message: {
            role: "tool",
            callId: ev.callId,
            toolName: ev.toolName,
            content,
            isError: ev.isError,
            ...(images && images.length > 0 ? { images } : {}),
          },
        });
        break;
      }
      case "session_created":
      case "segment_started":
      case "segment_sealed":
      case "request_header":
      case "hook_blocked":
      case "tool_cleared_checkpoint":
      case "usage_recorded":
        break;
    }
  }

  return sanitizeToolPairs(rawEntries);
}

export function projectToLlmMessages(
  events: readonly SessionEvent[],
  options?: ProjectMessagesOptions,
): LlmMessage[] {
  return projectTaggedMessages(events, options).map((entry) => entry.message);
}

export async function projectToLlmMessagesWithImages(
  events: readonly SessionEvent[],
  baseDir?: string,
  maxImageBytes?: number,
): Promise<LlmMessage[]> {
  const toolCleared = findLastToolClearedCheckpoint(events);
  const protectedTools = new Set(toolCleared?.protectedTools ?? []);
  const survivingSeqs = new Set(
    projectTaggedMessages(events)
      .map((entry) => entry.seq)
      .filter((seq): seq is number => seq !== null),
  );

  const resolvedImagesBySeq = new Map<number, ImageInput[]>();
  const missingImagesBySeq = new Map<number, string[]>();

  for (const ev of events) {
    if (!survivingSeqs.has(ev.seq)) continue;

    let refs: readonly ImageRef[] | undefined;
    if (ev.type === "user_message") {
      refs = ev.images;
    } else if (ev.type === "tool_result") {
      if (!shouldClearToolEvent(ev, toolCleared, protectedTools)) {
        refs = ev.images;
      }
    }

    if (!refs || refs.length === 0) continue;

    const loaded: ImageInput[] = [];
    const missing: string[] = [];
    for (const ref of refs) {
      try {
        loaded.push(await loadImageRef(ref, baseDir, maxImageBytes));
      } catch {
        missing.push(ref.path);
      }
    }
    if (loaded.length > 0) resolvedImagesBySeq.set(ev.seq, loaded);
    if (missing.length > 0) missingImagesBySeq.set(ev.seq, missing);
  }

  return projectToLlmMessages(events, { resolvedImagesBySeq, missingImagesBySeq });
}

function prepareReconstructionSlice(
  events: readonly SessionEvent[],
  targetAssistantSeq: number,
): {
  readonly prefix: readonly SessionEvent[];
  readonly headerEvent: RequestHeaderEvent;
} {
  const target = events.find((ev) => ev.seq === targetAssistantSeq);
  if (!target || target.type !== "assistant_message") {
    throw new Error(
      `Cannot reconstruct request: seq ${targetAssistantSeq} is not an assistant_message.`,
    );
  }
  if (target.carriedFrom !== undefined) {
    throw new Error(
      `Cannot reconstruct request: seq ${targetAssistantSeq} is a carried copy from segment ${target.carriedFrom.segment} (seq ${target.carriedFrom.seq}); reconstruct from its origin segment instead.`,
    );
  }
  const prefix = events.filter((ev) => ev.seq < targetAssistantSeq);
  const headerEvent = findLatestRequestHeader(prefix);
  if (!headerEvent) {
    throw new Error(
      `Cannot reconstruct request: no request_header event precedes seq ${targetAssistantSeq}.`,
    );
  }
  return { prefix, headerEvent };
}

export function reconstructRequestAt(
  events: readonly SessionEvent[],
  targetAssistantSeq: number,
  options?: ProjectMessagesOptions,
): ReconstructedRequest {
  const { prefix, headerEvent } = prepareReconstructionSlice(events, targetAssistantSeq);
  const messages = projectToLlmMessages(prefix, options);
  return {
    targetSeq: targetAssistantSeq,
    headerSeq: headerEvent.seq,
    model: headerEvent.header.model,
    prefixHash: headerEvent.header.prefixHash,
    system: headerEvent.header.system,
    tools: headerEvent.header.tools,
    messages,
  };
}

export async function reconstructRequestAtWithImages(
  events: readonly SessionEvent[],
  targetAssistantSeq: number,
  baseDir?: string,
  maxImageBytes?: number,
): Promise<ReconstructedRequest> {
  const { prefix, headerEvent } = prepareReconstructionSlice(events, targetAssistantSeq);
  const messages = await projectToLlmMessagesWithImages(prefix, baseDir, maxImageBytes);
  return {
    targetSeq: targetAssistantSeq,
    headerSeq: headerEvent.seq,
    model: headerEvent.header.model,
    prefixHash: headerEvent.header.prefixHash,
    system: headerEvent.header.system,
    tools: headerEvent.header.tools,
    messages,
  };
}

export function projectSessionMetrics(events: readonly SessionEvent[]): SessionMetrics {
  let totalUsage = emptyUsage();
  let turnCount = 0;
  let toolCallCount = 0;
  let toolErrorCount = 0;
  let hookBlockedCount = 0;

  for (const ev of events) {
    if (ev.carriedFrom !== undefined) continue;
    switch (ev.type) {
      case "assistant_message":
        turnCount++;
        break;
      case "tool_result":
        toolCallCount++;
        if (ev.isError) toolErrorCount++;
        break;
      case "hook_blocked":
        hookBlockedCount++;
        break;
      case "usage_recorded":
        totalUsage = addUsage(totalUsage, ev.usage);
        break;
      case "session_created":
      case "segment_started":
      case "segment_sealed":
      case "request_header":
      case "user_message":
      case "tool_cleared_checkpoint":
        break;
    }
  }

  const totalInput = totalInputTokens(totalUsage);
  const cacheHitRatio = totalInput > 0 ? totalUsage.cacheReadTokens / totalInput : 0;

  return {
    totalUsage,
    cacheHitRatio,
    turnCount,
    toolCallCount,
    toolErrorCount,
    hookBlockedCount,
  };
}
