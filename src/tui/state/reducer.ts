import {
  mergeServerToolActivity,
  sanitizeServerToolActivity,
} from "../../core/stream-accumulator.ts";
import { totalInputTokens } from "../../core/types.ts";
import type { ServerToolActivity } from "../../core/types.ts";
import type { ApprovalRequestView, HostEvent, HostState } from "../../host/types.ts";
import type { SessionEvent } from "../../session/types.ts";
import type { BrandRunTone } from "../brand/logo.ts";
import { DEFAULT_TUI_THEME_ID, TUI_LAYOUT } from "../design/tokens.ts";
import type { TuiThemeId } from "../design/tokens.ts";
import { getHerdrStatusMeta, reduceHerdrSessionSlice } from "./herdr-session.ts";
import { reduceMindDocState, selectMindDocFooterLabel } from "./mind-doc.ts";
import {
  buildApprovalMemoryKey,
  extractApprovalMemoryDirectory,
  sanitizeSingleLine,
  sanitizeThinkingSummary,
  sanitizeUntrustedText,
  summarizeToolArgs,
  summarizeToolOutput,
} from "./sanitize.ts";
import type {
  TuiFocusLayer,
  TuiFooterViewModel,
  TuiLocalAction,
  TuiMessageItem,
  TuiOverlayKind,
  TuiOverlayState,
  TuiState,
} from "./types.ts";

let seqId = 0;

function makeId(prefix: string): string {
  seqId += 1;
  return `${prefix}-${seqId}`;
}

export function createOverlayState(kind: TuiOverlayKind, state: TuiState): TuiOverlayState {
  return {
    kind,
    selectedIndex: 0,
    inputMode: null,
    inputText: "",
    statusLine: null,
    modelProfiles: [],
    selectedModelEffort: state.activeModel.reasoningEffort ?? null,
    mindOverview: null,
    mindDocuments: [],
    mcpServers: [],
    mcpAuthPrompt: state.mcpAuthPrompt,
    herdrOverview: null,
    schedulerRules: [],
    schedulerRuns: [],
    schedulerDetailRule: null,
  };
}

export function createInitialTuiState(params: {
  readonly hostState: HostState;
  readonly themeId?: TuiThemeId;
  readonly reducedMotion?: boolean;
}): TuiState {
  const activeModel = params.hostState.activeModel ?? {
    profileId: "default",
    label: params.hostState.modelId,
    modelId: params.hostState.modelId,
    supportedEfforts: [],
    contextWindow: 128_000,
    maxOutputTokens: 4_096,
    nativeWebSearch: false,
  };
  return {
    themeId: params.themeId ?? DEFAULT_TUI_THEME_ID,
    reducedMotion: params.reducedMotion === true,
    modelId: params.hostState.modelId,
    activeModel,
    lastInputTokens: 0,
    hostStatus: params.hostState.status,
    hostQueuedTurns: params.hostState.queuedTurns,
    permissionMode: params.hostState.permissionMode,
    activeTurnId: null,
    isStreamingText: false,
    thinkingLine: null,
    thinkingSummary: null,
    thinkingStartedAtMs: null,
    thinkingBuffer: "",
    messages: [],
    pendingApprovals: params.hostState.pendingApprovals,
    approvalExpanded: false,
    approvalReasonDraft: "",
    sessionAllowKeys: new Set<string>(),
    sessionAllowDirs: new Set<string>(),
    localQueue: [],
    attachments: [],
    foldedPastes: [],
    inputHistory: [],
    inputHistoryCursor: -1,
    inputHistoryStash: "",
    suggestMode: null,
    suggestQuery: "",
    suggestItems: [],
    suggestSelectedIndex: 0,
    focusLayer: params.hostState.pendingApprovals.length > 0 ? "approval" : "composer",
    overlay: null,
    mindDoc: null,
    herdrSession: null,
    herdrQueues: {},
    savedMainComposer: null,
    commands: params.hostState.commands,
    plugins: params.hostState.plugins,
    mcpAuthPrompt: null,
    mcpAlertCount: 0,
    herdrBlockedCount: 0,
    schedulerBrokenCount: 0,
    scrollPinnedBottom: true,
    hasUnreadBelow: false,
    exitArmedUntilMs: null,
    pendingLinkConfirm: null,
    transientFooterNote: null,
    transientFooterUntilMs: null,
    splashDismissed: false,
    splashDismissedAtMs: null,
    lifecycleStage: "ready",
    hostReady: true,
    stageStartedAtMs: 0,
    toolDetailsExpanded: false,
    hasSavedTheme: false,
    desktopNotificationsEnabled: true,
    autoscroll: null,
  };
}

function buildServerToolItem(
  id: string,
  rawActivity: ServerToolActivity,
  finalizeIncomplete: boolean,
  turnId?: string,
): Extract<TuiMessageItem, { readonly kind: "tool" }> {
  const activity = sanitizeServerToolActivity(rawActivity) ?? rawActivity;
  const status: "running" | "success" | "error" | "incomplete" =
    activity.phase === "completed"
      ? "success"
      : activity.phase === "failed"
        ? "error"
        : finalizeIncomplete
          ? "incomplete"
          : "running";
  const rawArg =
    activity.tool === "web_fetch"
      ? (activity.url ?? activity.query ?? "")
      : (activity.query ?? activity.url ?? "");
  const argsSummary = rawArg.length > 0 ? sanitizeSingleLine(rawArg, 120) : "";

  let resultSummary = "";
  if (status === "success") {
    if (activity.resultCount !== undefined) {
      resultSummary = `命中 ${activity.resultCount} 条`;
    } else if (activity.tool === "web_fetch") {
      const firstTitle = activity.sources?.[0]?.title;
      resultSummary = firstTitle ? sanitizeSingleLine(firstTitle, 110) : "已读取网页";
    } else if (activity.sources && activity.sources.length > 0) {
      resultSummary = `${activity.sources.length} 条来源`;
    } else {
      resultSummary = "已完成";
    }
  }
  const errorLine =
    status === "error"
      ? sanitizeSingleLine(activity.error ?? "云端请求失败", 110)
      : undefined;

  return {
    id,
    kind: "tool",
    ...(turnId !== undefined ? { turnId } : {}),
    callId: activity.id,
    name: activity.tool,
    status,
    isServerTool: true,
    serverActivity: activity,
    ...(activity.sources && activity.sources.length > 0
      ? { serverSources: activity.sources }
      : {}),
    ...(argsSummary.length > 0 ? { argsSummary } : {}),
    ...(resultSummary.length > 0 ? { resultSummary } : {}),
    ...(errorLine !== undefined ? { errorLine } : {}),
  };
}

function finalizeRunningServerTools(
  messages: readonly TuiMessageItem[],
): readonly TuiMessageItem[] {
  let changed = false;
  const next = messages.map((item) => {
    if (item.kind === "tool" && item.isServerTool && item.status === "running") {
      changed = true;
      return { ...item, status: "incomplete" as const };
    }
    return item;
  });
  return changed ? next : messages;
}

export function hydrateHistoryIntoState(
  state: TuiState,
  events: readonly SessionEvent[],
): TuiState {
  const messages: TuiMessageItem[] = [];
  const toolArgsByCallId = new Map<string, string>();
  const pendingHookBlocked: Array<{
    readonly id: string;
    readonly toolName: string;
    readonly reason: string;
    matched: boolean;
  }> = [];

  for (const event of events) {
    if (event.type === "usage_recorded") {
      continue;
    }
    if (event.type === "user_message") {
      if (event.origin === "system_trigger") {
        const triggers = event.attachedTriggers ?? [];
        const count = triggers.length > 0 ? triggers.length : 1;
        const triggerDetail =
          triggers.length > 0
            ? triggers
                .map((tr) => {
                  const title = sanitizeSingleLine(tr.ruleName, 64);
                  const body = sanitizeUntrustedText(tr.prompt).trim();
                  return body.length > 0 ? `${title}：${body}` : title;
                })
                .join("\n")
            : sanitizeUntrustedText(event.content).trim();
        const boundedDetail =
          triggerDetail.length > 1_000 ? `${triggerDetail.slice(0, 999)}…` : triggerDetail;
        messages.push({
          id: `hist-${event.id}`,
          kind: "trigger",
          summary:
            count > 1
              ? `定时唤醒 · ${count} 条信号`
              : triggers[0]?.ruleName
                ? `定时唤醒 · ${sanitizeSingleLine(triggers[0].ruleName, 48)}`
                : "定时唤醒",
          ...(boundedDetail.length > 0 ? { detail: boundedDetail } : {}),
          expanded: true,
        });
        continue;
      }
      const labels: string[] = [];
      if (event.attachedPaths) {
        for (const p of event.attachedPaths) {
          const base = p.split(/[/\\]/).pop() ?? p;
          labels.push(base);
        }
      }
      if (event.images && event.images.length > 0) {
        for (let i = 0; i < event.images.length; i++) {
          labels.push(`截图 ${i + 1}`);
        }
      }
      messages.push({
        id: `hist-${event.id}`,
        kind: "human",
        text: sanitizeUntrustedText(event.content),
        attachmentLabels: labels,
      });
      continue;
    }
    if (event.type === "assistant_message") {
      if (event.reasoning) {
        const cleanReasoning = sanitizeUntrustedText(event.reasoning).trim();
        if (cleanReasoning.length > 0) {
          messages.push({
            id: `hist-${event.id}-think`,
            kind: "thinking",
            content: cleanReasoning,
          });
        }
      }
      if (event.serverActivities && event.serverActivities.length > 0) {
        for (let i = 0; i < event.serverActivities.length; i++) {
          const act = event.serverActivities[i];
          if (!act) continue;
          messages.push(buildServerToolItem(`hist-${event.id}-srv-${i}`, act, true));
        }
      }
      if (event.toolCalls) {
        for (const call of event.toolCalls) {
          const argsSummary = summarizeToolArgs(call.argumentsJson);
          if (argsSummary.length > 0) {
            toolArgsByCallId.set(call.id, argsSummary);
          }
        }
      }
      const clean = sanitizeUntrustedText(event.content);
      if (clean.trim().length > 0) {
        messages.push({
          id: `hist-${event.id}`,
          kind: "assistant",
          content: clean,
          streaming: false,
        });
      }
      continue;
    }
    if (event.type === "tool_result") {
      const cleanName = sanitizeSingleLine(event.toolName, 48);
      if (event.isError) {
        const matchedBlock = pendingHookBlocked.find(
          (entry) => !entry.matched && entry.toolName === cleanName,
        );
        if (matchedBlock) {
          matchedBlock.matched = true;
        }
      }
      const argsSummary = toolArgsByCallId.get(event.callId);
      const resultSummary = !event.isError ? summarizeToolOutput(event.content) : "";
      messages.push({
        id: `hist-${event.id}`,
        kind: "tool",
        callId: event.callId,
        name: cleanName,
        status: event.isError ? "error" : "success",
        ...(argsSummary ? { argsSummary } : {}),
        ...(resultSummary.length > 0 ? { resultSummary } : {}),
        ...(event.isError ? { errorLine: sanitizeSingleLine(event.content, 110) } : {}),
      });
      continue;
    }
    if (event.type === "hook_blocked") {
      pendingHookBlocked.push({
        id: event.id,
        toolName: sanitizeSingleLine(event.toolName, 48),
        reason: sanitizeSingleLine(event.reason, 110),
        matched: false,
      });
    }
  }

  for (const unmatched of pendingHookBlocked) {
    if (unmatched.matched) continue;
    messages.push({
      id: `hist-${unmatched.id}`,
      kind: "tool",
      callId: `blocked-${unmatched.id}`,
      name: unmatched.toolName,
      status: "error",
      errorLine: unmatched.reason,
    });
  }

  let lastInputTokens = events.length > 0 ? 0 : state.lastInputTokens;
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev) continue;
    if (ev.type === "segment_started" || ev.type === "tool_cleared_checkpoint") {
      lastInputTokens = 0;
      break;
    }
    if (ev.type === "usage_recorded") {
      if (ev.source === "compaction") continue;
      lastInputTokens = totalInputTokens(ev.usage);
      break;
    }
  }

  const liveTransient = state.messages.filter(
    (item) => item.kind === "mind_sync" || item.kind === "notice",
  );
  const combinedMessages = liveTransient.length > 0 ? [...messages, ...liveTransient] : messages;

  return {
    ...state,
    lastInputTokens,
    messages: combinedMessages,
    splashDismissed: combinedMessages.length > 0,
  };
}

export function shouldAutoAllowApproval(
  state: TuiState,
  request: ApprovalRequestView,
): boolean {
  if (request.forced || !request.sessionMemoryAllowed) return false;
  const key = buildApprovalMemoryKey(
    request.toolName,
    request.targetToolName,
    request.targetDigest,
  );
  if (state.sessionAllowKeys.has(key)) return true;
  const dir = extractApprovalMemoryDirectory(request.args);
  if (dir && state.sessionAllowDirs.has(`${request.toolName}:${dir}`)) return true;
  return false;
}

function finalizeStreamingMessages(
  messages: readonly TuiMessageItem[],
): readonly TuiMessageItem[] {
  let changed = false;
  const next = messages.map((item) => {
    if (item.kind === "assistant" && item.streaming) {
      changed = true;
      return { ...item, streaming: false };
    }
    return item;
  });
  return changed ? next : messages;
}

const MAX_THINKING_BUFFER_CHARS = 64_000;

function appendThinkingBuffer(existing: string, rawDelta: string): string {
  const clean = sanitizeUntrustedText(rawDelta);
  if (clean.length === 0) return existing;
  if (existing.length >= MAX_THINKING_BUFFER_CHARS) return existing;
  const combined = existing + clean;
  if (combined.length <= MAX_THINKING_BUFFER_CHARS) return combined;
  return `${combined.slice(0, MAX_THINKING_BUFFER_CHARS - 1)}…`;
}

function flushThinkingBufferIntoMessages(
  messages: readonly TuiMessageItem[],
  thinkingBuffer: string,
): readonly TuiMessageItem[] {
  const trimmed = thinkingBuffer.trim();
  if (trimmed.length === 0) {
    return messages;
  }
  return [
    ...messages,
    {
      id: makeId("think"),
      kind: "thinking",
      content: trimmed,
    },
  ];
}

function extractFirstLineSummary(raw: string, maxChars = 120): string {
  const clean = sanitizeUntrustedText(raw);
  const firstNonEmpty =
    clean
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? clean;
  return sanitizeSingleLine(firstNonEmpty, maxChars);
}

function markUnreadIfScrolled(state: TuiState): boolean {
  return state.scrollPinnedBottom ? state.hasUnreadBelow : true;
}

type MindSyncMessageItem = Extract<TuiMessageItem, { readonly kind: "mind_sync" }>;

function parseNonNegativeIntField(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

function parseMindSyncProgressPayload(
  payload: Readonly<Record<string, unknown>> | undefined,
): Omit<MindSyncMessageItem, "id" | "kind" | "startedAtMs"> | null {
  if (!payload) return null;
  const rawSyncId = payload["syncId"];
  const rawMode = payload["mode"];
  const rawPhase = payload["phase"];
  if (typeof rawSyncId !== "string" || rawSyncId.trim().length === 0) return null;
  if (rawMode !== "manual" && rawMode !== "sealed_auto") return null;
  if (
    rawPhase !== "daydream" &&
    rawPhase !== "external_sync" &&
    rawPhase !== "completed" &&
    rawPhase !== "failed"
  ) {
    return null;
  }
  const processedBatches = parseNonNegativeIntField(payload["processedBatches"]) ?? 0;
  const appliedOps = parseNonNegativeIntField(payload["appliedOps"]) ?? 0;
  const skippedDuplicates = parseNonNegativeIntField(payload["skippedDuplicates"]) ?? 0;
  const batchIndex = parseNonNegativeIntField(payload["batchIndex"]);
  const totalBatches = parseNonNegativeIntField(payload["totalBatches"]);
  const externalIndexed = parseNonNegativeIntField(payload["externalIndexed"]);
  const rawCursor = payload["cursor"];
  const cursor =
    typeof rawCursor === "string" && rawCursor.trim().length > 0
      ? sanitizeSingleLine(rawCursor, 48)
      : null;
  const rawError = payload["error"];
  const error =
    typeof rawError === "string" && rawError.trim().length > 0
      ? sanitizeSingleLine(rawError, 120)
      : undefined;
  return {
    syncId: sanitizeSingleLine(rawSyncId, 64),
    mode: rawMode,
    phase: rawPhase,
    ...(batchIndex !== undefined ? { batchIndex } : {}),
    ...(totalBatches !== undefined ? { totalBatches } : {}),
    processedBatches,
    appliedOps,
    skippedDuplicates,
    cursor,
    ...(externalIndexed !== undefined ? { externalIndexed } : {}),
    ...(error !== undefined ? { error } : {}),
  };
}

export function buildMindSyncProgressBar(
  completedUnits: number,
  totalBatches: number,
  width = 16,
): string {
  const safeWidth = Math.max(4, width);
  if (totalBatches <= 1 || completedUnits <= 0) {
    return "─".repeat(safeWidth);
  }
  const clamped = Math.max(0, Math.min(totalBatches, completedUnits));
  const filled =
    clamped >= totalBatches
      ? safeWidth
      : Math.max(1, Math.min(safeWidth - 1, Math.round((clamped / totalBatches) * safeWidth)));
  return `${"━".repeat(filled)}${"─".repeat(safeWidth - filled)}`;
}

export function formatMindSyncMessageText(item: MindSyncMessageItem, nowMs?: number): string {
  const prefix = item.mode === "sealed_auto" ? "后台记忆整理" : "记忆整理";
  const elapsedSec =
    nowMs !== undefined ? Math.max(0, Math.floor((nowMs - item.startedAtMs) / 1000)) : null;
  if (item.phase === "daydream") {
    const completed = Math.max(
      0,
      item.processedBatches,
      item.batchIndex !== undefined ? item.batchIndex - 1 : 0,
    );
    const bar = buildMindSyncProgressBar(completed, item.totalBatches ?? 0, 16);
    const countPart =
      item.totalBatches !== undefined &&
      item.totalBatches > 0 &&
      item.batchIndex !== undefined &&
      item.batchIndex > 0
        ? `${item.batchIndex}/${item.totalBatches}`
        : "";
    const metaParts = [countPart, elapsedSec !== null ? `${elapsedSec}s` : ""].filter(
      (part) => part.length > 0,
    );
    const suffix = metaParts.length > 0 ? `   ${metaParts.join(" · ")}` : "";
    return `${prefix}中   ${bar}${suffix}`;
  }
  if (item.phase === "external_sync") {
    const label = item.mode === "sealed_auto" ? "后台核对外部历史中" : "核对外部历史中";
    const bar = buildMindSyncProgressBar(0, 0, 16);
    const suffix = elapsedSec !== null ? `   ${elapsedSec}s` : "";
    return `${label}   ${bar}${suffix}`;
  }
  if (item.phase === "completed") {
    const cursorPart = item.cursor ? `，游标 ${item.cursor}` : "";
    const externalPart =
      item.externalIndexed !== undefined ? `，外部同步 ${item.externalIndexed} 篇` : "";
    return `${prefix}完成 · 处理 ${item.processedBatches} 批，应用 ${item.appliedOps} 项变更${cursorPart}${externalPart}`;
  }
  return `${prefix}失败 · ${item.error ?? "未知错误"}`;
}

export function hasRunningMindSync(state: TuiState): boolean {
  return state.messages.some(
    (item) =>
      item.kind === "mind_sync" &&
      (item.phase === "daydream" || item.phase === "external_sync"),
  );
}

export function reduceHostEvent(
  state: TuiState,
  event: HostEvent,
  nowMs: number,
  options?: { readonly latestHostState?: HostState; readonly composerEmpty?: boolean },
): TuiState {
  const latest = options?.latestHostState;
  const base: TuiState = latest
    ? {
        ...state,
        modelId: latest.modelId,
        activeModel: latest.activeModel ?? state.activeModel,
        hostStatus: latest.status,
        hostQueuedTurns: latest.queuedTurns,
        permissionMode: latest.permissionMode,
        pendingApprovals: latest.pendingApprovals,
        commands: latest.commands,
        plugins: latest.plugins,
      }
    : state;

  switch (event.type) {
    case "state_changed":
      return {
        ...base,
        hostStatus: event.next,
        ...(event.next === "ready"
          ? {
              thinkingLine: null,
              thinkingSummary: null,
              thinkingStartedAtMs: null,
              thinkingBuffer: "",
              isStreamingText: false,
              messages: finalizeRunningServerTools(
                flushThinkingBufferIntoMessages(
                  finalizeStreamingMessages(base.messages),
                  base.thinkingBuffer,
                ),
              ),
            }
          : {}),
      };

    case "turn_started": {
      const isTrigger = event.origin === "system_trigger";
      const nextMessages: readonly TuiMessageItem[] = isTrigger
        ? [
            ...base.messages,
            {
              id: makeId("trigger"),
              kind: "trigger",
              summary:
                event.deliveryIds && event.deliveryIds.length > 1
                  ? `定时唤醒 · ${event.deliveryIds.length} 条信号`
                  : "定时唤醒",
              expanded: true,
            },
          ]
        : base.messages;
      return {
        ...base,
        activeTurnId: event.turnId,
        thinkingLine: "思考中",
        thinkingSummary: null,
        thinkingStartedAtMs: nowMs,
        thinkingBuffer: "",
        isStreamingText: false,
        messages: nextMessages,
        hasUnreadBelow: isTrigger ? markUnreadIfScrolled(base) : base.hasUnreadBelow,
        splashDismissed: true,
        splashDismissedAtMs: base.splashDismissedAtMs ?? nowMs,
      };
    }

    case "turn_finished": {
      let nextMessages = finalizeRunningServerTools(
        flushThinkingBufferIntoMessages(
          finalizeStreamingMessages(base.messages),
          base.thinkingBuffer,
        ),
      );
      if (event.outcome === "failed" && event.error) {
        nextMessages = [
          ...nextMessages,
          {
            id: makeId("err"),
            kind: "error",
            summary: extractFirstLineSummary(event.error, 120),
            detail: sanitizeUntrustedText(event.error),
            expanded: false,
          },
        ];
      }
      return {
        ...base,
        activeTurnId: base.activeTurnId === event.turnId ? null : base.activeTurnId,
        thinkingLine: null,
        thinkingSummary: null,
        thinkingStartedAtMs: null,
        thinkingBuffer: "",
        isStreamingText: false,
        messages: nextMessages,
        hasUnreadBelow:
          nextMessages.length !== base.messages.length
            ? markUnreadIfScrolled(base)
            : base.hasUnreadBelow,
      };
    }

    case "loop_event": {
      const ev = event.event;
      switch (ev.type) {
        case "turn_start":
          return {
            ...base,
            thinkingLine: "思考中",
            thinkingSummary: null,
            thinkingStartedAtMs: base.thinkingStartedAtMs ?? nowMs,
            thinkingBuffer: "",
            isStreamingText: false,
            messages: finalizeRunningServerTools(base.messages),
          };

        case "reasoning_delta": {
          const clean = sanitizeThinkingSummary(ev.text, 64);
          const nextSummary = clean.length > 0 ? clean : base.thinkingSummary;
          return {
            ...base,
            thinkingLine: nextSummary ? `思考中 · ${nextSummary}` : "思考中",
            thinkingSummary: nextSummary,
            thinkingStartedAtMs: base.thinkingStartedAtMs ?? nowMs,
            thinkingBuffer: appendThinkingBuffer(base.thinkingBuffer, ev.text),
          };
        }

        case "text_delta": {
          const cleanChunk = sanitizeUntrustedText(ev.text);
          if (cleanChunk.length === 0) return base;
          const withFlushedThinking = flushThinkingBufferIntoMessages(
            base.messages,
            base.thinkingBuffer,
          );
          const last = withFlushedThinking[withFlushedThinking.length - 1];
          const nextMessages: readonly TuiMessageItem[] =
            last && last.kind === "assistant" && last.streaming
              ? [
                  ...withFlushedThinking.slice(0, -1),
                  { ...last, content: last.content + cleanChunk },
                ]
              : [
                  ...withFlushedThinking,
                  {
                    id: makeId("asst"),
                    kind: "assistant",
                    turnId: event.turnId,
                    content: cleanChunk,
                    streaming: true,
                  },
                ];
          return {
            ...base,
            isStreamingText: true,
            thinkingLine: null,
            thinkingSummary: null,
            thinkingStartedAtMs: null,
            thinkingBuffer: "",
            messages: nextMessages,
            hasUnreadBelow: markUnreadIfScrolled(base),
            splashDismissed: true,
            splashDismissedAtMs: base.splashDismissedAtMs ?? nowMs,
          };
        }

        case "server_tool_activity": {
          const sanitized = sanitizeServerToolActivity(ev.activity);
          if (!sanitized) return base;
          let matchedIndex = -1;
          for (let i = base.messages.length - 1; i >= 0; i--) {
            const candidate = base.messages[i];
            if (
              candidate &&
              candidate.kind === "tool" &&
              candidate.isServerTool &&
              candidate.callId === sanitized.id &&
              candidate.turnId === event.turnId
            ) {
              matchedIndex = i;
              break;
            }
          }
          if (matchedIndex >= 0) {
            const existing = base.messages[matchedIndex] as Extract<
              TuiMessageItem,
              { readonly kind: "tool" }
            >;
            const merged = mergeServerToolActivity(existing.serverActivity, sanitized);
            const updated = buildServerToolItem(existing.id, merged, false, event.turnId);
            if (
              existing.status === updated.status &&
              existing.name === updated.name &&
              existing.argsSummary === updated.argsSummary &&
              existing.resultSummary === updated.resultSummary &&
              existing.errorLine === updated.errorLine &&
              JSON.stringify(existing.serverSources ?? []) ===
                JSON.stringify(updated.serverSources ?? [])
            ) {
              return base;
            }
            const nextMessages = [
              ...base.messages.slice(0, matchedIndex),
              updated,
              ...base.messages.slice(matchedIndex + 1),
            ];
            return {
              ...base,
              thinkingLine: null,
              thinkingSummary: null,
              thinkingStartedAtMs: null,
              thinkingBuffer: "",
              messages: nextMessages,
              hasUnreadBelow: markUnreadIfScrolled(base),
              splashDismissed: true,
              splashDismissedAtMs: base.splashDismissedAtMs ?? nowMs,
            };
          }
          const finalized = flushThinkingBufferIntoMessages(
            finalizeStreamingMessages(base.messages),
            base.thinkingBuffer,
          );
          return {
            ...base,
            thinkingLine: null,
            thinkingSummary: null,
            thinkingStartedAtMs: null,
            thinkingBuffer: "",
            isStreamingText: false,
            messages: [
              ...finalized,
              buildServerToolItem(makeId("srv"), sanitized, false, event.turnId),
            ],
            hasUnreadBelow: markUnreadIfScrolled(base),
            splashDismissed: true,
            splashDismissedAtMs: base.splashDismissedAtMs ?? nowMs,
          };
        }

        case "tool_exec_start": {
          const finalized = flushThinkingBufferIntoMessages(
            finalizeStreamingMessages(base.messages),
            base.thinkingBuffer,
          );
          const argsSummary = summarizeToolArgs(ev.call.argumentsJson);
          const item: TuiMessageItem = {
            id: makeId("tool"),
            kind: "tool",
            turnId: event.turnId,
            callId: ev.call.id,
            name: sanitizeSingleLine(ev.call.name, 48),
            status: "running",
            ...(argsSummary.length > 0 ? { argsSummary } : {}),
          };
          return {
            ...base,
            thinkingLine: null,
            thinkingSummary: null,
            thinkingStartedAtMs: null,
            thinkingBuffer: "",
            isStreamingText: false,
            messages: [...finalized, item],
            hasUnreadBelow: markUnreadIfScrolled(base),
          };
        }

        case "tool_exec_end": {
          let found = false;
          const resultSummary = !ev.isError ? summarizeToolOutput(ev.output) : "";
          const nextMessages = base.messages.map((item) => {
            if (
              item.kind === "tool" &&
              !item.isServerTool &&
              item.callId === ev.callId &&
              (item.turnId === undefined || item.turnId === event.turnId)
            ) {
              found = true;
              return {
                ...item,
                status: ev.isError ? ("error" as const) : ("success" as const),
                ...(resultSummary.length > 0 ? { resultSummary } : {}),
                ...(ev.isError ? { errorLine: sanitizeSingleLine(ev.output, 110) } : {}),
              };
            }
            return item;
          });
          if (!found) {
            nextMessages.push({
              id: makeId("tool"),
              kind: "tool",
              turnId: event.turnId,
              callId: ev.callId,
              name: sanitizeSingleLine(ev.name, 48),
              status: ev.isError ? "error" : "success",
              ...(resultSummary.length > 0 ? { resultSummary } : {}),
              ...(ev.isError ? { errorLine: sanitizeSingleLine(ev.output, 110) } : {}),
            });
          }
          return {
            ...base,
            messages: nextMessages,
            hasUnreadBelow: markUnreadIfScrolled(base),
          };
        }

        case "usage":
          return {
            ...base,
            lastInputTokens: totalInputTokens(ev.usage),
          };

        case "loop_aborted":
        case "turn_end":
          return {
            ...base,
            thinkingLine: null,
            thinkingSummary: null,
            thinkingStartedAtMs: null,
            thinkingBuffer: "",
            isStreamingText: false,
            messages: finalizeRunningServerTools(
              flushThinkingBufferIntoMessages(
                finalizeStreamingMessages(base.messages),
                base.thinkingBuffer,
              ),
            ),
          };
      }
    }

    case "approval_requested": {
      const exists = base.pendingApprovals.some((a) => a.approvalId === event.approvalId);
      const pendingApprovals = exists
        ? base.pendingApprovals
        : [
            ...base.pendingApprovals,
            {
              approvalId: event.approvalId,
              turnId: event.turnId,
              channel: event.channel,
              request: event.request,
              createdAt: new Date(nowMs).toISOString(),
            },
          ];
      const shouldFocusApproval =
        base.overlay === null &&
        base.herdrSession === null &&
        base.focusLayer === "composer" &&
        options?.composerEmpty === true;
      return {
        ...base,
        pendingApprovals,
        focusLayer: shouldFocusApproval ? "approval" : base.focusLayer,
        hasUnreadBelow: markUnreadIfScrolled(base),
      };
    }

    case "approval_resolved": {
      const remaining = base.pendingApprovals.filter((a) => a.approvalId !== event.approvalId);
      const nextFocus =
        remaining.length === 0 &&
        (base.focusLayer === "approval" || base.focusLayer === "approval_reason")
          ? "composer"
          : base.focusLayer;
      return {
        ...base,
        pendingApprovals: remaining,
        approvalExpanded: remaining.length === 0 ? false : base.approvalExpanded,
        approvalReasonDraft: remaining.length === 0 ? "" : base.approvalReasonDraft,
        focusLayer: nextFocus,
      };
    }

    case "context_relieved": {
      const summary =
        event.result.action === "tool_cleared"
          ? `已清理过期工具输出，约节省 ${Math.max(0, event.result.savedTokens)} tokens`
          : `已压缩历史上下文（摘要约 ${Math.max(0, event.result.summaryTokens)} tokens）`;
      const nextLastInputTokens =
        event.result.action === "tool_cleared"
          ? Math.max(0, base.lastInputTokens - Math.max(0, event.result.savedTokens))
          : Math.max(0, event.result.summaryTokens);
      const nextMessages: readonly TuiMessageItem[] = [
        ...base.messages,
        {
          id: makeId("compact"),
          kind: "compaction",
          summary,
        },
      ];
      return {
        ...base,
        lastInputTokens: nextLastInputTokens,
        messages: nextMessages,
        hasUnreadBelow: markUnreadIfScrolled(base),
      };
    }

    case "command_result": {
      const cleanFull = sanitizeUntrustedText(event.result.output).trim();
      const boundedBody =
        cleanFull.length > 4_000 ? `${cleanFull.slice(0, 3_999)}…` : cleanFull;
      const cleanSummary = sanitizeSingleLine(event.result.output, 220);
      const item: TuiMessageItem = event.result.ok
        ? {
            id: makeId("cmd"),
            kind: "notice",
            source: event.command,
            level: "info",
            title: `/${event.command}`,
            body: boundedBody,
            expanded: true,
          }
        : {
            id: makeId("cmd-err"),
            kind: "error",
            summary: cleanSummary,
            detail: cleanFull,
            expanded: false,
          };
      return {
        ...base,
        messages: [...base.messages, item],
        hasUnreadBelow: markUnreadIfScrolled(base),
        splashDismissed: true,
        splashDismissedAtMs: base.splashDismissedAtMs ?? nowMs,
      };
    }

    case "notification": {
      const note = event.notification;
      const url =
        note.metadata && typeof note.metadata["url"] === "string"
          ? note.metadata["url"]
          : undefined;
      const isScheduler = note.source.trim().toLowerCase() === "scheduler";
      const body = isScheduler
        ? (() => {
            const clean = sanitizeUntrustedText(note.body).trim();
            return clean.length > 1_000 ? `${clean.slice(0, 999)}…` : clean;
          })()
        : sanitizeSingleLine(note.body, 220);
      const item: TuiMessageItem = {
        id: makeId("notice"),
        kind: "notice",
        source: sanitizeSingleLine(note.source, 32),
        level: note.level,
        title: sanitizeSingleLine(note.title, 96),
        body,
        ...(url ? { url } : {}),
        expanded: note.level === "action_required" || isScheduler,
      };
      return {
        ...base,
        messages: [...base.messages, item],
        hasUnreadBelow: markUnreadIfScrolled(base),
        splashDismissed: true,
        splashDismissedAtMs: base.splashDismissedAtMs ?? nowMs,
      };
    }

    case "error": {
      const item: TuiMessageItem = {
        id: makeId("err"),
        kind: "error",
        summary: extractFirstLineSummary(event.message, 120),
        detail: sanitizeUntrustedText(event.message),
        expanded: false,
      };
      return {
        ...base,
        messages: [...base.messages, item],
        hasUnreadBelow: markUnreadIfScrolled(base),
        splashDismissed: true,
        splashDismissedAtMs: base.splashDismissedAtMs ?? nowMs,
      };
    }

    case "plugin_event": {
      if (event.topic !== "mind.sync_progress") {
        return base;
      }
      const parsed = parseMindSyncProgressPayload(event.payload);
      if (!parsed) return base;
      let updated = false;
      const nextMessages: TuiMessageItem[] = base.messages.map((item) => {
        if (item.kind === "mind_sync" && item.syncId === parsed.syncId) {
          updated = true;
          return { id: item.id, kind: "mind_sync", startedAtMs: item.startedAtMs, ...parsed };
        }
        return item;
      });
      if (!updated) {
        nextMessages.push({
          id: makeId("mind-sync"),
          kind: "mind_sync",
          startedAtMs: nowMs,
          ...parsed,
        });
      }
      return {
        ...base,
        messages: nextMessages,
        hasUnreadBelow: updated ? base.hasUnreadBelow : markUnreadIfScrolled(base),
        splashDismissed: true,
        splashDismissedAtMs: base.splashDismissedAtMs ?? nowMs,
      };
    }

    case "plugin_changed": {
      if (
        event.pluginName !== "mind" ||
        (event.action !== "disabled" && event.action !== "unloaded")
      ) {
        return base;
      }
      let settledAny = false;
      const nextMessages = base.messages.map((item) => {
        if (
          item.kind === "mind_sync" &&
          (item.phase === "daydream" || item.phase === "external_sync")
        ) {
          settledAny = true;
          return {
            ...item,
            phase: "failed" as const,
            error: "Mind 插件已停用",
          };
        }
        return item;
      });
      return settledAny ? { ...base, messages: nextMessages } : base;
    }

    case "model_changed":
      return {
        ...base,
        modelId: event.next.modelId,
        activeModel: event.next,
        overlay:
          base.overlay && base.overlay.kind === "models"
            ? {
                ...base.overlay,
                selectedModelEffort: event.next.reasoningEffort ?? base.overlay.selectedModelEffort,
              }
            : base.overlay,
      };

    case "models_reloaded":
      return {
        ...base,
        overlay:
          base.overlay && base.overlay.kind === "models"
            ? {
                ...base.overlay,
                modelProfiles: event.profiles,
                selectedIndex: Math.min(
                  base.overlay.selectedIndex,
                  Math.max(0, event.profiles.length - 1),
                ),
              }
            : base.overlay,
      };
    case "prefix_refreshed":
      return base;
  }
}

export function reduceLocalAction(state: TuiState, action: TuiLocalAction): TuiState {
  switch (action.type) {
    case "set_theme":
      return {
        ...state,
        themeId: action.themeId,
        ...(action.persisted !== undefined ? { hasSavedTheme: action.persisted } : {}),
      };

    case "set_focus":
      return { ...state, focusLayer: action.layer };

    case "add_attachment":
      return { ...state, attachments: [...state.attachments, action.item] };

    case "remove_last_attachment":
      return state.attachments.length === 0
        ? state
        : { ...state, attachments: state.attachments.slice(0, -1) };

    case "remove_attachment":
      return {
        ...state,
        attachments: state.attachments.filter((item) => item.id !== action.id),
      };

    case "clear_attachments":
      return state.attachments.length === 0 ? state : { ...state, attachments: [] };

    case "add_folded_paste":
      return { ...state, foldedPastes: [...state.foldedPastes, action.paste] };

    case "remove_folded_paste":
      return {
        ...state,
        foldedPastes: state.foldedPastes.filter((p) => p.id !== action.id),
      };

    case "clear_folded_pastes":
      return state.foldedPastes.length === 0 ? state : { ...state, foldedPastes: [] };

    case "push_history": {
      const trimmed = action.text.trim();
      if (trimmed.length === 0) return state;
      const prevLast = state.inputHistory[state.inputHistory.length - 1];
      if (prevLast === trimmed) {
        return { ...state, inputHistoryCursor: -1, inputHistoryStash: "" };
      }
      const next = [...state.inputHistory, trimmed].slice(-TUI_LAYOUT.maxInputHistory);
      return {
        ...state,
        inputHistory: next,
        inputHistoryCursor: -1,
        inputHistoryStash: "",
      };
    }

    case "set_history":
      return {
        ...state,
        inputHistory: action.entries.slice(-TUI_LAYOUT.maxInputHistory),
        inputHistoryCursor: -1,
        inputHistoryStash: "",
      };

    case "set_history_cursor":
      return {
        ...state,
        inputHistoryCursor: action.cursor,
        ...(action.stash !== undefined ? { inputHistoryStash: action.stash } : {}),
      };

    case "enqueue_local":
      return { ...state, localQueue: [...state.localQueue, action.message] };

    case "pop_last_queued":
      return state.localQueue.length === 0
        ? state
        : { ...state, localQueue: state.localQueue.slice(0, -1) };

    case "shift_first_queued":
      return state.localQueue.length === 0
        ? state
        : { ...state, localQueue: state.localQueue.slice(1) };

    case "clear_local_queue":
      return state.localQueue.length === 0 ? state : { ...state, localQueue: [] };

    case "append_human_message":
      return {
        ...state,
        messages: [
          ...state.messages,
          {
            id: makeId("human"),
            kind: "human",
            text: sanitizeUntrustedText(action.text),
            attachmentLabels: action.attachmentLabels,
          },
        ],
        splashDismissed: true,
        splashDismissedAtMs: state.splashDismissedAtMs ?? action.nowMs,
        hasUnreadBelow: markUnreadIfScrolled(state),
      };

    case "append_note": {
      const cleanBody = sanitizeUntrustedText(action.body).trim();
      const boundedBody =
        cleanBody.length > 4_000 ? `${cleanBody.slice(0, 3_999)}…` : cleanBody;
      return {
        ...state,
        messages: [
          ...state.messages,
          {
            id: makeId("note"),
            kind: "notice",
            source: sanitizeSingleLine(action.source, 32),
            level: action.level,
            title: sanitizeSingleLine(action.title, 96),
            body: boundedBody,
            ...(action.url ? { url: action.url } : {}),
            expanded: true,
          },
        ],
        splashDismissed: true,
        splashDismissedAtMs: state.splashDismissedAtMs ?? action.nowMs,
        hasUnreadBelow: markUnreadIfScrolled(state),
      };
    }

    case "append_error":
      return {
        ...state,
        messages: [
          ...state.messages,
          {
            id: makeId("err"),
            kind: "error",
            summary: sanitizeSingleLine(action.summary, 120),
            ...(action.detail ? { detail: sanitizeUntrustedText(action.detail) } : {}),
            expanded: false,
          },
        ],
        splashDismissed: true,
        splashDismissedAtMs: state.splashDismissedAtMs ?? action.nowMs,
        hasUnreadBelow: markUnreadIfScrolled(state),
      };

    case "toggle_approval_expand":
      return { ...state, approvalExpanded: !state.approvalExpanded };

    case "set_approval_reason":
      return { ...state, approvalReasonDraft: action.text };

    case "remember_approval": {
      const nextKeys = new Set(state.sessionAllowKeys);
      const nextDirs = new Set(state.sessionAllowDirs);
      if (action.key) nextKeys.add(action.key);
      if (action.dir) nextDirs.add(action.dir);
      return {
        ...state,
        sessionAllowKeys: nextKeys,
        sessionAllowDirs: nextDirs,
      };
    }

    case "open_suggest":
      return {
        ...state,
        suggestMode: action.mode,
        suggestQuery: action.query,
        suggestItems: action.items,
        suggestSelectedIndex: 0,
        focusLayer: action.items.length > 0 ? "suggest" : "composer",
      };

    case "update_suggest": {
      const maxIndex = Math.max(0, action.items.length - 1);
      return {
        ...state,
        suggestQuery: action.query,
        suggestItems: action.items,
        suggestSelectedIndex: Math.min(state.suggestSelectedIndex, maxIndex),
        focusLayer: action.items.length > 0 && state.suggestMode ? "suggest" : "composer",
      };
    }

    case "move_suggest": {
      if (state.suggestItems.length === 0) return state;
      const len = state.suggestItems.length;
      const next = (state.suggestSelectedIndex + action.delta + len) % len;
      return { ...state, suggestSelectedIndex: next };
    }

    case "close_suggest":
      return {
        ...state,
        suggestMode: null,
        suggestQuery: "",
        suggestItems: [],
        suggestSelectedIndex: 0,
        focusLayer: state.focusLayer === "suggest" ? "composer" : state.focusLayer,
      };

    case "open_overlay":
      return {
        ...state,
        overlay: createOverlayState(action.kind, state),
        suggestMode: null,
        suggestItems: [],
        autoscroll: null,
        focusLayer: "overlay",
      };

    case "patch_overlay": {
      if (!state.overlay) return state;
      const nextOverlay: TuiOverlayState = { ...state.overlay, ...action.patch };
      const nextFocus =
        nextOverlay.inputMode !== null
          ? "overlay_input"
          : state.focusLayer === "overlay_input"
            ? "overlay"
            : state.focusLayer;
      return {
        ...state,
        overlay: nextOverlay,
        focusLayer: nextFocus,
      };
    }

    case "close_overlay": {
      let nextFocus: TuiFocusLayer = "composer";
      if (state.herdrSession !== null) {
        const prompt = state.herdrSession.blockedPrompt;
        const canAutoFocus =
          prompt !== null &&
          prompt.blocked &&
          prompt.screenFingerprint !== state.herdrSession.manuallyBlurredBlockedFingerprint;
        nextFocus = canAutoFocus ? "herdr_blocked" : "composer";
      } else if (state.pendingApprovals.length > 0) {
        nextFocus = "approval";
      }
      return {
        ...state,
        overlay: null,
        focusLayer: nextFocus,
      };
    }

    case "set_mcp_auth_prompt":
      return {
        ...state,
        mcpAuthPrompt: action.prompt,
        overlay:
          state.overlay && state.overlay.kind === "mcp"
            ? { ...state.overlay, mcpAuthPrompt: action.prompt }
            : state.overlay,
      };

    case "set_alerts":
      return {
        ...state,
        ...(action.mcpAlertCount !== undefined ? { mcpAlertCount: action.mcpAlertCount } : {}),
        ...(action.herdrBlockedCount !== undefined
          ? { herdrBlockedCount: action.herdrBlockedCount }
          : {}),
        ...(action.schedulerBrokenCount !== undefined
          ? { schedulerBrokenCount: action.schedulerBrokenCount }
          : {}),
      };

    case "set_scroll_pinned":
      return {
        ...state,
        scrollPinnedBottom: action.pinned,
        hasUnreadBelow: action.pinned ? false : state.hasUnreadBelow,
      };

    case "arm_exit":
      return { ...state, exitArmedUntilMs: action.untilMs };

    case "set_link_confirm":
      return { ...state, pendingLinkConfirm: action.confirm };

    case "set_transient_note":
      return {
        ...state,
        transientFooterNote: action.text,
        transientFooterUntilMs: action.untilMs,
      };

    case "mind_doc": {
      const nextMindDoc = reduceMindDocState(state.mindDoc, action.action);
      let nextFocus: TuiFocusLayer = state.focusLayer;
      if (action.action.type === "close" && state.overlay === null) {
        nextFocus = state.pendingApprovals.length > 0 ? "approval" : "composer";
      }
      return {
        ...state,
        mindDoc: nextMindDoc,
        focusLayer: nextFocus,
      };
    }

    case "herdr_session": {
      const reduced = reduceHerdrSessionSlice(
        {
          herdrSession: state.herdrSession,
          herdrQueues: state.herdrQueues,
          savedMainComposer: state.savedMainComposer,
        },
        action.action,
      );
      let nextFocus: TuiFocusLayer = state.focusLayer;
      let nextAttachments = state.attachments;
      let nextFoldedPastes = state.foldedPastes;
      let nextHistoryCursor = state.inputHistoryCursor;
      let nextHistoryStash = state.inputHistoryStash;

      if (action.action.type === "enter_session") {
        nextFocus = "composer";
        nextAttachments = [];
        nextFoldedPastes = [];
        nextHistoryCursor = -1;
        nextHistoryStash = "";
      } else if (action.action.type === "exit_session") {
        nextAttachments = state.savedMainComposer?.attachments
          ? [...state.savedMainComposer.attachments]
          : [];
        nextFoldedPastes = state.savedMainComposer ? state.savedMainComposer.foldedPastes : [];
        if (state.savedMainComposer && state.savedMainComposer.inputHistoryCursor >= 0) {
          const savedIdx = state.savedMainComposer.inputHistoryCursor;
          const savedEntry = state.savedMainComposer.inputHistoryEntry;
          if (savedEntry !== undefined) {
            nextHistoryCursor =
              state.inputHistory[savedIdx] === savedEntry
                ? savedIdx
                : state.inputHistory.lastIndexOf(savedEntry);
          } else {
            nextHistoryCursor =
              savedIdx < state.inputHistory.length ? savedIdx : -1;
          }
        } else {
          nextHistoryCursor = -1;
        }
        nextHistoryStash =
          nextHistoryCursor >= 0 && state.savedMainComposer
            ? state.savedMainComposer.inputHistoryStash
            : "";
        nextFocus =
          state.overlay !== null
            ? state.focusLayer
            : state.pendingApprovals.length > 0
              ? "approval"
              : "composer";
      } else if (action.action.type === "enter_blocked_reply") {
        nextFocus = "herdr_blocked_reply";
      } else if (action.action.type === "cancel_blocked_reply") {
        nextFocus = reduced.herdrSession?.blockedPrompt?.blocked ? "herdr_blocked" : "composer";
      } else if (
        action.action.type === "apply_chat_refresh" ||
        action.action.type === "set_blocked_prompt" ||
        action.action.type === "clear_blocked_prompt_if_matches" ||
        action.action.type === "sync_terminal"
      ) {
        const nextPrompt = reduced.herdrSession?.blockedPrompt ?? null;
        const hasBlocked = Boolean(nextPrompt?.blocked);
        const manuallyBlurred =
          nextPrompt !== null &&
          reduced.herdrSession?.manuallyBlurredBlockedFingerprint === nextPrompt.screenFingerprint;
        if (!hasBlocked && (state.focusLayer === "herdr_blocked" || state.focusLayer === "herdr_blocked_reply")) {
          nextFocus = "composer";
        } else if (hasBlocked && reduced.blockedReplyInvalidated && state.focusLayer === "herdr_blocked_reply") {
          nextFocus = "herdr_blocked";
        } else if (
          hasBlocked &&
          !manuallyBlurred &&
          state.overlay === null &&
          state.focusLayer === "composer" &&
          action.composerEmpty === true
        ) {
          nextFocus = "herdr_blocked";
        }
      }

      return {
        ...state,
        mindDoc: action.action.type === "enter_session" ? null : state.mindDoc,
        herdrSession: reduced.herdrSession,
        herdrQueues: reduced.herdrQueues,
        savedMainComposer: reduced.savedMainComposer,
        attachments: nextAttachments,
        foldedPastes: nextFoldedPastes,
        inputHistoryCursor: nextHistoryCursor,
        inputHistoryStash: nextHistoryStash,
        focusLayer: nextFocus,
        ...(action.action.type === "enter_session" || action.action.type === "exit_session"
          ? { autoscroll: null }
          : {}),
      };
    }

    case "toggle_message_expand": {
      let changed = false;
      const nextMessages = state.messages.map((item) => {
        if (item.id !== action.id) return item;
        if (item.kind === "trigger" || item.kind === "notice" || item.kind === "error") {
          changed = true;
          return { ...item, expanded: !item.expanded };
        }
        return item;
      });
      return changed ? { ...state, messages: nextMessages } : state;
    }

    case "toggle_tool_details":
      return { ...state, toolDetailsExpanded: !state.toolDetailsExpanded };

    case "set_lifecycle_stage":
      return {
        ...state,
        lifecycleStage: action.stage,
        stageStartedAtMs: action.startedAtMs,
        ...(action.stage !== "ready" ? { autoscroll: null } : {}),
      };

    case "set_host_ready":
      return { ...state, hostReady: action.ready };

    case "set_desktop_notifications":
      return { ...state, desktopNotificationsEnabled: action.enabled };

    case "set_autoscroll":
      return { ...state, autoscroll: action.autoscroll };
  }
}

export function selectBrandRunTone(state: TuiState): BrandRunTone {
  if (state.hostStatus === "recovery_required") return "error";
  if (state.pendingApprovals.length > 0 || state.hostStatus === "awaiting_approval") {
    return "approval";
  }
  if (state.hostStatus === "running" || state.hostStatus === "compacting") {
    return "running";
  }
  return "idle";
}

export function selectFooterViewModel(state: TuiState, nowMs: number): TuiFooterViewModel {
  const statusSuffix =
    state.hostStatus === "compacting"
      ? "压缩中"
      : state.hostStatus === "recovery_required"
        ? "待恢复，请重启"
        : null;

  const alertItems: Array<{ readonly text: string; readonly tone: "warning" | "danger" }> = [];
  if (state.pendingApprovals.length > 0) {
    alertItems.push({ text: `${state.pendingApprovals.length} 待确认`, tone: "warning" });
  }
  if (state.mcpAlertCount > 0 || state.mcpAuthPrompt !== null) {
    alertItems.push({ text: "MCP 待授权", tone: "warning" });
  }
  if (state.herdrBlockedCount > 0) {
    alertItems.push({ text: `Herdr ${state.herdrBlockedCount} 卡住`, tone: "warning" });
  }
  if (state.schedulerBrokenCount > 0) {
    alertItems.push({ text: `定时 ${state.schedulerBrokenCount} 熔断`, tone: "danger" });
  }
  if (state.hostStatus === "recovery_required") {
    alertItems.push({ text: "宿主待恢复", tone: "danger" });
  }

  let transientText: string | null = null;
  if (state.autoscroll !== null) {
    transientText = "↕ 中键快滑 · 移动调速 · 点击或 Esc 退出";
  } else if (state.exitArmedUntilMs !== null && nowMs < state.exitArmedUntilMs) {
    transientText = "再按一次退出";
  } else if (state.pendingLinkConfirm !== null && nowMs < state.pendingLinkConfirm.expiresAtMs) {
    transientText = `真实目标 ${state.pendingLinkConfirm.targetUrl}（3 秒内再次 Ctrl+点击打开）`;
  } else if (
    state.transientFooterNote !== null &&
    (state.transientFooterUntilMs === null || nowMs < state.transientFooterUntilMs)
  ) {
    transientText = state.transientFooterNote;
  }

  const mindDocLabel = state.mindDoc ? selectMindDocFooterLabel(state.mindDoc) : null;
  const mindDocTone: BrandRunTone | null = state.mindDoc
    ? state.mindDoc.error
      ? "error"
      : state.mindDoc.discardConfirmArmed
        ? "approval"
        : state.mindDoc.loading || state.mindDoc.saving
          ? "running"
          : "idle"
    : null;
  const herdrMeta = state.herdrSession
    ? getHerdrStatusMeta(state.herdrSession.status, state.herdrSession.exited)
    : null;
  const herdrWorking =
    state.herdrSession !== null &&
    !state.herdrSession.exited &&
    state.herdrSession.status === "working";
  const herdrSessionLabel =
    state.herdrSession && herdrMeta
      ? herdrWorking
        ? `herdr · ${state.herdrSession.name} · ${herdrMeta.label} · Esc 打断 · Alt+B 返回`
        : `herdr · ${state.herdrSession.name} · ${herdrMeta.label} · Esc 返回`
      : null;

  return {
    brandTone: mindDocTone ?? (herdrMeta ? herdrMeta.brandTone : selectBrandRunTone(state)),
    modelLabel: state.activeModel.label || state.modelId,
    effortLabel: state.activeModel.reasoningEffort ?? null,
    statusSuffix,
    mindDocLabel,
    herdrSessionLabel,
    alertItems,
    permissionLabel: state.permissionMode === "full_access" ? "full access" : "ask",
    permissionTone: state.permissionMode === "full_access" ? "warning" : "muted",
    transientText,
  };
}

export function isHostBusy(state: TuiState): boolean {
  return (
    state.hostStatus === "running" ||
    state.hostStatus === "awaiting_approval" ||
    state.hostStatus === "compacting"
  );
}

export function estimateCurrentContextTokens(state: TuiState): number {
  if (state.lastInputTokens > 0) {
    return state.lastInputTokens;
  }
  let startIdx = 0;
  for (let i = state.messages.length - 1; i >= 0; i--) {
    if (state.messages[i]?.kind === "compaction") {
      startIdx = i + 1;
      break;
    }
  }
  let chars = 0;
  for (let i = startIdx; i < state.messages.length; i++) {
    const msg = state.messages[i];
    if (!msg) continue;
    if (msg.kind === "human") {
      chars += msg.text.length;
    } else if (msg.kind === "assistant" || msg.kind === "thinking") {
      chars += msg.content.length;
    }
  }
  return chars > 0 ? Math.ceil(chars / 3) : 0;
}
