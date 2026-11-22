import { estimateTokens } from "../context/tokens.ts";
import { addUsage, emptyUsage, totalInputTokens } from "../core/types.ts";
import type { ImageInput, LlmMessage, ToolCallIntent } from "../core/types.ts";
import { loadImageRef } from "./store.ts";
import type { ImageRef, SessionEvent, SessionMetrics } from "./types.ts";

type CompactionCheckpointEvent = Extract<SessionEvent, { type: "compaction_checkpoint" }>;
type ToolClearedCheckpointEvent = Extract<SessionEvent, { type: "tool_cleared_checkpoint" }>;
type ToolResultEvent = Extract<SessionEvent, { type: "tool_result" }>;

function findLastCompactionCheckpoint(
  events: readonly SessionEvent[],
): CompactionCheckpointEvent | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (ev && ev.type === "compaction_checkpoint") {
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
        message: uniqueCalls.length === msg.toolCalls.length ? msg : { ...msg, toolCalls: uniqueCalls },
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

function appendOmittedImagesNote(content: string, missingPaths: readonly string[] | undefined): string {
  if (!missingPaths || missingPaths.length === 0) return content;
  const note = missingPaths.map((p) => `[Image omitted: "${p}" not found]`).join("\n");
  return content.length > 0 ? `${content}\n${note}` : note;
}

function projectTaggedMessages(
  events: readonly SessionEvent[],
  options?: ProjectMessagesOptions,
): TaggedMessage[] {
  const compaction = findLastCompactionCheckpoint(events);
  const toolCleared = findLastToolClearedCheckpoint(events);
  const protectedTools = new Set(toolCleared?.protectedTools ?? []);
  const startSeq = compaction ? compaction.coveredUpToSeq + 1 : 1;

  const rawEntries: TaggedMessage[] = [];

  if (compaction) {
    rawEntries.push({
      seq: null,
      message: {
        role: "user",
        content: `[Compaction Handoff Summary]\n${compaction.handoffSummary}`,
      },
    });
  }

  for (const ev of events) {
    if (ev.seq < startSeq) continue;

    switch (ev.type) {
      case "user_message": {
        const images = options?.resolvedImagesBySeq?.get(ev.seq);
        const content = appendOmittedImagesNote(
          ev.content,
          options?.missingImagesBySeq?.get(ev.seq),
        );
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
      case "hook_blocked":
      case "tool_cleared_checkpoint":
      case "compaction_checkpoint":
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
        loaded.push(await loadImageRef(ref, baseDir));
      } catch {
        missing.push(ref.path);
      }
    }
    if (loaded.length > 0) resolvedImagesBySeq.set(ev.seq, loaded);
    if (missing.length > 0) missingImagesBySeq.set(ev.seq, missing);
  }

  return projectToLlmMessages(events, { resolvedImagesBySeq, missingImagesBySeq });
}

export function projectSessionMetrics(events: readonly SessionEvent[]): SessionMetrics {
  let totalUsage = emptyUsage();
  let turnCount = 0;
  let toolCallCount = 0;
  let toolErrorCount = 0;
  let hookBlockedCount = 0;

  for (const ev of events) {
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
      case "user_message":
      case "tool_cleared_checkpoint":
      case "compaction_checkpoint":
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
