import {
  addUsage,
  emptyUsage,
  MAX_SERVER_ACTIVITIES_PER_TURN,
  MAX_SERVER_ACTIVITY_ERROR_CHARS,
  MAX_SERVER_ACTIVITY_ID_CHARS,
  MAX_SERVER_ACTIVITY_PAGE_AGE_CHARS,
  MAX_SERVER_ACTIVITY_QUERY_CHARS,
  MAX_SERVER_ACTIVITY_SNIPPET_CHARS,
  MAX_SERVER_ACTIVITY_SOURCES,
  MAX_SERVER_ACTIVITY_TITLE_CHARS,
  MAX_SERVER_ACTIVITY_URL_CHARS,
} from "./types.ts";
import type {
  LlmStopReason,
  LlmStreamChunk,
  LlmUsage,
  ServerToolActivity,
  ServerToolKind,
  ServerToolPhase,
  ServerToolSourceRef,
  ToolCallIntent,
} from "./types.ts";

interface MutableToolCallBuffer {
  id: string;
  name: string;
  argumentsParts: string[];
}

export interface FinalizedStreamTurn {
  readonly assistantText: string;
  readonly reasoningText: string;
  readonly opaqueReasoningBlocks: readonly Readonly<Record<string, unknown>>[];
  readonly serverActivities: readonly ServerToolActivity[];
  readonly toolCalls: readonly ToolCallIntent[];
  readonly usage: LlmUsage;
  readonly stopReason: LlmStopReason | null;
}

export type ParsedToolArgumentsResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly error: string };

const PHASE_RANK: Readonly<Record<ServerToolPhase, number>> = {
  started: 0,
  in_progress: 1,
  completed: 2,
  failed: 3,
};

function stripControlAndBidiChars(raw: string, replaceWithSpace: boolean): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    const isBlocked =
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x200e ||
      code === 0x200f ||
      (code >= 0x202a && code <= 0x202e) ||
      (code >= 0x2066 && code <= 0x2069);
    if (isBlocked) {
      if (replaceWithSpace) out += " ";
      continue;
    }
    out += raw[i];
  }
  return out;
}

function normalizeBoundedSingleLine(raw: string | undefined, maxChars: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = stripControlAndBidiChars(raw, true).replace(/\s+/g, " ").trim();
  if (cleaned.length === 0) return undefined;
  return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`;
}

export function normalizeServerToolUrl(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = stripControlAndBidiChars(raw, false).trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SERVER_ACTIVITY_URL_CHARS) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return undefined;
  }
  const normalized = parsed.toString();
  if (normalized.length > MAX_SERVER_ACTIVITY_URL_CHARS) {
    return undefined;
  }
  return normalized;
}

export function isValidServerToolKind(value: unknown): value is ServerToolKind {
  return value === "web_search" || value === "web_fetch";
}

export function isValidServerToolPhase(value: unknown): value is ServerToolPhase {
  return (
    value === "started" ||
    value === "in_progress" ||
    value === "completed" ||
    value === "failed"
  );
}

export function sanitizeServerToolSources(
  sources: readonly ServerToolSourceRef[] | undefined,
): readonly ServerToolSourceRef[] | undefined {
  if (!sources || sources.length === 0) return undefined;
  const deduped: ServerToolSourceRef[] = [];
  const indexByUrl = new Map<string, number>();

  for (const item of sources) {
    const url = normalizeServerToolUrl(item.url);
    if (!url) continue;
    const title = normalizeBoundedSingleLine(item.title, MAX_SERVER_ACTIVITY_TITLE_CHARS);
    const pageAge = normalizeBoundedSingleLine(item.pageAge, MAX_SERVER_ACTIVITY_PAGE_AGE_CHARS);
    const snippet = normalizeBoundedSingleLine(item.snippet, MAX_SERVER_ACTIVITY_SNIPPET_CHARS);
    const existingIdx = indexByUrl.get(url);
    if (existingIdx !== undefined) {
      const prev = deduped[existingIdx]!;
      deduped[existingIdx] = {
        url,
        ...(title ?? prev.title ? { title: title ?? prev.title } : {}),
        ...(pageAge ?? prev.pageAge ? { pageAge: pageAge ?? prev.pageAge } : {}),
        ...(snippet ?? prev.snippet ? { snippet: snippet ?? prev.snippet } : {}),
      };
      continue;
    }
    if (deduped.length >= MAX_SERVER_ACTIVITY_SOURCES) continue;
    indexByUrl.set(url, deduped.length);
    deduped.push({
      url,
      ...(title !== undefined ? { title } : {}),
      ...(pageAge !== undefined ? { pageAge } : {}),
      ...(snippet !== undefined ? { snippet } : {}),
    });
  }

  return deduped.length > 0 ? deduped : undefined;
}

export function sanitizeServerToolActivity(
  raw: ServerToolActivity,
): ServerToolActivity | null {
  if (!isValidServerToolKind(raw.tool) || !isValidServerToolPhase(raw.phase)) {
    return null;
  }
  const id = normalizeBoundedSingleLine(raw.id, MAX_SERVER_ACTIVITY_ID_CHARS);
  if (!id) return null;
  const query = normalizeBoundedSingleLine(raw.query, MAX_SERVER_ACTIVITY_QUERY_CHARS);
  const url = normalizeServerToolUrl(raw.url);
  const resultCount =
    typeof raw.resultCount === "number" &&
    Number.isInteger(raw.resultCount) &&
    raw.resultCount >= 0
      ? raw.resultCount
      : undefined;
  const sources = sanitizeServerToolSources(raw.sources);
  const error = normalizeBoundedSingleLine(raw.error, MAX_SERVER_ACTIVITY_ERROR_CHARS);

  return {
    id,
    tool: raw.tool,
    phase: raw.phase,
    ...(query !== undefined ? { query } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(resultCount !== undefined ? { resultCount } : {}),
    ...(sources !== undefined ? { sources } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

export function mergeServerToolActivity(
  existing: ServerToolActivity | undefined,
  incomingRaw: ServerToolActivity,
): ServerToolActivity {
  const incoming = sanitizeServerToolActivity(incomingRaw) ?? incomingRaw;
  if (!existing) {
    return incoming;
  }
  const phase: ServerToolPhase =
    PHASE_RANK[incoming.phase] >= PHASE_RANK[existing.phase]
      ? incoming.phase
      : existing.phase;
  const tool: ServerToolKind =
    existing.tool === "web_search" && incoming.tool === "web_fetch"
      ? "web_fetch"
      : existing.tool;
  const query = incoming.query ?? existing.query;
  const url = incoming.url ?? existing.url;
  const resultCount =
    incoming.resultCount !== undefined ? incoming.resultCount : existing.resultCount;
  const error = phase === "failed" ? (incoming.error ?? existing.error) : undefined;
  const mergedSources =
    existing.sources || incoming.sources
      ? sanitizeServerToolSources([...(existing.sources ?? []), ...(incoming.sources ?? [])])
      : undefined;

  return {
    id: existing.id,
    tool,
    phase,
    ...(query !== undefined ? { query } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(resultCount !== undefined ? { resultCount } : {}),
    ...(mergedSources !== undefined ? { sources: mergedSources } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

function serverToolSourcesEqual(
  a: readonly ServerToolSourceRef[] | undefined,
  b: readonly ServerToolSourceRef[] | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const sa = a[i];
    const sb = b[i];
    if (
      !sa ||
      !sb ||
      sa.url !== sb.url ||
      sa.title !== sb.title ||
      sa.pageAge !== sb.pageAge ||
      sa.snippet !== sb.snippet
    ) {
      return false;
    }
  }
  return true;
}

function serverToolActivityEquals(a: ServerToolActivity, b: ServerToolActivity): boolean {
  return (
    a.id === b.id &&
    a.tool === b.tool &&
    a.phase === b.phase &&
    a.query === b.query &&
    a.url === b.url &&
    a.resultCount === b.resultCount &&
    a.error === b.error &&
    serverToolSourcesEqual(a.sources, b.sources)
  );
}

export class StreamAccumulator {
  private readonly textParts: string[] = [];
  private readonly reasoningParts: string[] = [];
  private readonly opaqueReasoningBlocks: Readonly<Record<string, unknown>>[] = [];
  private readonly serverActivities: ServerToolActivity[] = [];
  private readonly serverActivityIndexById = new Map<string, number>();
  private readonly toolBuffers = new Map<number, MutableToolCallBuffer>();
  private usage: LlmUsage = emptyUsage();
  private stopReason: LlmStopReason | null = null;

  push(chunk: LlmStreamChunk): ServerToolActivity | null {
    switch (chunk.type) {
      case "text_delta":
        this.textParts.push(chunk.text);
        return null;
      case "reasoning_delta":
        this.reasoningParts.push(chunk.text);
        return null;
      case "reasoning_opaque":
        this.opaqueReasoningBlocks.push(chunk.block);
        return null;
      case "server_tool_activity": {
        const sanitized = sanitizeServerToolActivity(chunk.activity);
        if (!sanitized) return null;
        const existingIdx = this.serverActivityIndexById.get(sanitized.id);
        if (existingIdx !== undefined) {
          const prev = this.serverActivities[existingIdx]!;
          const merged = mergeServerToolActivity(prev, sanitized);
          if (serverToolActivityEquals(prev, merged)) {
            return null;
          }
          this.serverActivities[existingIdx] = merged;
          return merged;
        }
        if (this.serverActivities.length >= MAX_SERVER_ACTIVITIES_PER_TURN) {
          return null;
        }
        this.serverActivityIndexById.set(sanitized.id, this.serverActivities.length);
        this.serverActivities.push(sanitized);
        return sanitized;
      }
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
        return null;
      }
      case "usage":
        this.usage = addUsage(this.usage, chunk.usage);
        return null;
      case "finish":
        this.stopReason = chunk.stopReason;
        return null;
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
      serverActivities: [...this.serverActivities],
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
