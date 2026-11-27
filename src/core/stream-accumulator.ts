import { addUsage, emptyUsage } from "./types.ts";
import type { LlmStopReason, LlmStreamChunk, LlmUsage, ToolCallIntent } from "./types.ts";

interface MutableToolCallBuffer {
  id: string;
  name: string;
  argumentsParts: string[];
}

export interface FinalizedStreamTurn {
  readonly assistantText: string;
  readonly reasoningText: string;
  readonly opaqueReasoningBlocks: readonly Readonly<Record<string, unknown>>[];
  readonly toolCalls: readonly ToolCallIntent[];
  readonly usage: LlmUsage;
  readonly stopReason: LlmStopReason | null;
}

export type ParsedToolArgumentsResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly error: string };

export class StreamAccumulator {
  private readonly textParts: string[] = [];
  private readonly reasoningParts: string[] = [];
  private readonly opaqueReasoningBlocks: Readonly<Record<string, unknown>>[] = [];
  private readonly toolBuffers = new Map<number, MutableToolCallBuffer>();
  private usage: LlmUsage = emptyUsage();
  private stopReason: LlmStopReason | null = null;

  push(chunk: LlmStreamChunk): void {
    switch (chunk.type) {
      case "text_delta":
        this.textParts.push(chunk.text);
        return;
      case "reasoning_delta":
        this.reasoningParts.push(chunk.text);
        return;
      case "reasoning_opaque":
        this.opaqueReasoningBlocks.push(chunk.block);
        return;
      case "tool_call_delta": {
        let buffer = this.toolBuffers.get(chunk.index);
        if (!buffer) {
          buffer = { id: "", name: "", argumentsParts: [] };
          this.toolBuffers.set(chunk.index, buffer);
        }
        if (chunk.id !== undefined) buffer.id = chunk.id;
        if (chunk.name !== undefined) buffer.name = chunk.name;
        if (chunk.argumentsDelta.length > 0) {
          buffer.argumentsParts.push(chunk.argumentsDelta);
        }
        return;
      }
      case "usage":
        this.usage = addUsage(this.usage, chunk.usage);
        return;
      case "finish":
        this.stopReason = chunk.stopReason;
        return;
    }
  }

  finalize(): FinalizedStreamTurn {
    const sortedEntries = [...this.toolBuffers.entries()].sort(([a], [b]) => a - b);
    const toolCalls: ToolCallIntent[] = sortedEntries.map(([index, buf]) => ({
      id: buf.id || `call_${index}`,
      name: buf.name,
      argumentsJson: buf.argumentsParts.join(""),
    }));

    return {
      assistantText: this.textParts.join(""),
      reasoningText: this.reasoningParts.join(""),
      opaqueReasoningBlocks: [...this.opaqueReasoningBlocks],
      toolCalls,
      usage: this.usage,
      stopReason: this.stopReason,
    };
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseToolArguments(argumentsJson: string): ParsedToolArgumentsResult {
  const trimmed = argumentsJson.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: {} };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `Invalid JSON arguments: ${message}` };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, error: "Tool arguments must be a JSON object." };
  }

  return { ok: true, value: parsed };
}
