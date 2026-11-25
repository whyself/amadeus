import { StreamAccumulator } from "../core/stream-accumulator.ts";
import type {
  LlmMessage,
  LlmUsage,
  ModelProvider,
  SystemBlock,
  ToolSchema,
} from "../core/types.ts";
import { projectToLlmMessages } from "../session/projector.ts";
import type { SegmentedSessionStore } from "../session/store.ts";
import type { SessionEvent } from "../session/types.ts";
import { estimateEventTokens, estimateMessageTokens, estimateTokens } from "./tokens.ts";

export const COMPACTION_SUMMARY_OPEN_TAG = "<compacted-summary>";
export const COMPACTION_SUMMARY_CLOSE_TAG = "</compacted-summary>";

export const REQUIRED_SUMMARY_HEADINGS: readonly string[] = [
  "当前目标与意图",
  "已确认决策、约束与背景",
  "关键事实与指针",
  "已完成进展与修复",
  "待办事项",
  "当前正在进行",
  "下一步",
];

export const COMPACTION_CHECKPOINT_PREAMBLE =
  "以下是系统自动生成的历史上下文交接检查点，用于释放上下文窗口。请直接将其中的信息视为已确认的背景继续工作，不要复述摘要内容，也不要提及上下文刚刚被压缩。";

export const COMPACTION_INSTRUCTION = [
  "你现在需要把上方历史对话浓缩为一份结构化交接检查点，让后续轮次在不丢失关键上下文的前提下无缝继续工作。",
  "",
  "请严格按以下 7 个 Markdown 二级标题顺序输出；使用简短条目，不要写冗长散文；若某节暂无内容请写 \"(none)\"，严禁删节：",
  "",
  "## 当前目标与意图",
  "- [用户原始诉求与演进方向，关键措辞原样保留]",
  "",
  "## 已确认决策、约束与背景",
  "- [用户明确要求、禁止事项、偏好、格式/架构红线与关键上下文背景]",
  "",
  "## 关键事实与指针",
  "- [精确文件路径、URL、截止时间、落盘 offloadPath、外部任务标识与关键数据]",
  "",
  "## 已完成进展与修复",
  "- [已完成的事项、遇到过的错误及解决方式、用户纠偏反馈]",
  "",
  "## 待办事项",
  "- [明确要求但尚未完成的事项]",
  "",
  "## 当前正在进行",
  "- [检查点当下正在推进的具体工作]",
  "",
  "## 下一步",
  "- [紧贴最新诉求的唯一明确下一步动作，无则写 \"(none)\"]",
  "",
  "规则：",
  "- 默认使用简明中文条目，原样保留精确的英文路径、标识符、命令、URL 与报错字符串。",
  "- 忠实保留用户的明确指示与纠偏。",
  "- 不要提及本次压缩指令或上下文刚被压缩。",
  "- 仅输出交接摘要正文，不要调用任何工具。",
  `- 若历史中已存在 ${COMPACTION_SUMMARY_OPEN_TAG} 块，请将其与新进展合并去重，保留仍有效的事实、丢弃过期内容，输出单一完整检查点。`,
].join("\n");

export interface ContextPressureConfig {
  readonly contextWindow: number;
  readonly maxOutputTokens?: number;
  readonly triggerRatio?: number;
  readonly reliefRatio?: number;
  readonly outputReserveBuffer?: number;
  readonly keepRecentTurns?: number;
  readonly minTokensToClear?: number;
  readonly protectedTools?: readonly string[];
  readonly retainRatio?: number;
}

export interface ResolvedPressureBudgets {
  readonly triggerTokens: number;
  readonly reliefTargetTokens: number;
  readonly retainTokens: number;
  readonly keepRecentTurns: number;
  readonly minTokensToClear: number;
  readonly protectedTools: readonly string[];
}

export const DEFAULT_TRIGGER_RATIO = 0.7;
export const DEFAULT_RELIEF_RATIO = 0.55;
export const DEFAULT_RETAIN_RATIO = 0.16;
export const DEFAULT_OUTPUT_RESERVE_BUFFER = 16_000;
export const DEFAULT_KEEP_RECENT_TURNS = 3;
export const DEFAULT_MIN_TOKENS_TO_CLEAR = 300;
export const DEFAULT_PROTECTED_TOOLS: readonly string[] = [];

export function computePressureBudgets(config: ContextPressureConfig): ResolvedPressureBudgets {
  const maxOutputTokens = config.maxOutputTokens ?? 4_096;
  const triggerRatio = config.triggerRatio ?? DEFAULT_TRIGGER_RATIO;
  const reliefRatio = config.reliefRatio ?? DEFAULT_RELIEF_RATIO;
  const retainRatio = config.retainRatio ?? DEFAULT_RETAIN_RATIO;
  const outputReserveBuffer = config.outputReserveBuffer ?? DEFAULT_OUTPUT_RESERVE_BUFFER;
  const keepRecentTurns = config.keepRecentTurns ?? DEFAULT_KEEP_RECENT_TURNS;
  const minTokensToClear = config.minTokensToClear ?? DEFAULT_MIN_TOKENS_TO_CLEAR;
  const protectedTools = config.protectedTools ?? DEFAULT_PROTECTED_TOOLS;

  if (!Number.isInteger(config.contextWindow) || config.contextWindow <= 0) {
    throw new Error(
      `Invalid ContextPressureConfig: contextWindow (${config.contextWindow}) must be a positive integer.`,
    );
  }
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 0) {
    throw new Error(
      `Invalid ContextPressureConfig: maxOutputTokens (${maxOutputTokens}) must be a non-negative integer.`,
    );
  }
  if (!Number.isInteger(outputReserveBuffer) || outputReserveBuffer < 0) {
    throw new Error(
      `Invalid ContextPressureConfig: outputReserveBuffer (${outputReserveBuffer}) must be a non-negative integer.`,
    );
  }
  if (!(reliefRatio > 0 && reliefRatio < triggerRatio && triggerRatio <= 1)) {
    throw new Error(
      `Invalid ContextPressureConfig: require 0 < reliefRatio (${reliefRatio}) < triggerRatio (${triggerRatio}) <= 1.`,
    );
  }

  const messageBudget = config.contextWindow - maxOutputTokens;
  if (messageBudget <= 0) {
    throw new Error(
      `Invalid ContextPressureConfig: contextWindow (${config.contextWindow}) must exceed maxOutputTokens (${maxOutputTokens}).`,
    );
  }
  const pressureCap = messageBudget - outputReserveBuffer;
  if (pressureCap <= 0) {
    throw new Error(
      `Invalid ContextPressureConfig: contextWindow (${config.contextWindow}) leaves no pressure budget after maxOutputTokens (${maxOutputTokens}) and outputReserveBuffer (${outputReserveBuffer}); reduce outputReserveBuffer/maxOutputTokens or increase contextWindow.`,
    );
  }

  const triggerTokens = Math.floor(Math.min(config.contextWindow * triggerRatio, pressureCap));
  const reliefTargetTokens = Math.floor(
    Math.min(config.contextWindow * reliefRatio, triggerTokens - 1),
  );
  if (reliefTargetTokens <= 0) {
    throw new Error(
      `Invalid ContextPressureConfig: resolved reliefTargetTokens (${reliefTargetTokens}) must be positive.`,
    );
  }

  const retainTokens = Math.floor(messageBudget * retainRatio);
  if (retainTokens >= triggerTokens) {
    throw new Error(
      `Invalid ContextPressureConfig: retainTokens (${retainTokens}) must be less than triggerTokens (${triggerTokens}).`,
    );
  }

  return {
    triggerTokens,
    reliefTargetTokens,
    retainTokens,
    keepRecentTurns,
    minTokensToClear,
    protectedTools,
  };
}

type ToolClearedCheckpointEvent = Extract<SessionEvent, { type: "tool_cleared_checkpoint" }>;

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

export interface ToolClearingPlan {
  readonly shouldClear: boolean;
  readonly clearedUpToSeq: number;
  readonly clearableCount: number;
  readonly savedTokens: number;
  readonly projectedTokens: number;
}

export function planToolClearing(
  events: readonly SessionEvent[],
  currentInputTokens: number,
  config: ContextPressureConfig,
): ToolClearingPlan {
  const budgets = computePressureBudgets(config);
  const alreadyClearedSeq = findLastToolClearedCheckpoint(events)?.clearedUpToSeq ?? 0;
  const protectedSet = new Set(budgets.protectedTools);

  const userIndices: number[] = [];
  for (let i = 0; i < events.length; i++) {
    if (events[i]?.type === "user_message") userIndices.push(i);
  }

  if (userIndices.length <= budgets.keepRecentTurns) {
    return {
      shouldClear: false,
      clearedUpToSeq: 0,
      clearableCount: 0,
      savedTokens: 0,
      projectedTokens: currentInputTokens,
    };
  }

  const protectFromIndex = userIndices[userIndices.length - budgets.keepRecentTurns] ?? 0;
  const candidateSlice = events.slice(0, protectFromIndex);
  const lastCandidate = candidateSlice[candidateSlice.length - 1];
  if (!lastCandidate) {
    return {
      shouldClear: false,
      clearedUpToSeq: 0,
      clearableCount: 0,
      savedTokens: 0,
      projectedTokens: currentInputTokens,
    };
  }

  let clearableCount = 0;
  let savedTokens = 0;

  for (const ev of candidateSlice) {
    if (ev.type !== "tool_result") continue;
    if (ev.seq <= alreadyClearedSeq) continue;
    if (protectedSet.has(ev.toolName)) continue;

    const textTokens = estimateTokens(ev.content);
    const hasImages = ev.images !== undefined && ev.images.length > 0;
    if (!hasImages && textTokens < budgets.minTokensToClear) continue;

    const totalEvTokens = estimateEventTokens(ev);
    const placeholderTokens = 30;
    const netSaving = Math.max(0, totalEvTokens - placeholderTokens);
    if (netSaving > 0) {
      clearableCount++;
      savedTokens += netSaving;
    }
  }

  const projectedTokens = Math.max(0, currentInputTokens - savedTokens);
  const shouldClear = clearableCount > 0 && projectedTokens <= budgets.reliefTargetTokens;

  return {
    shouldClear,
    clearedUpToSeq: lastCandidate.seq,
    clearableCount,
    savedTokens,
    projectedTokens,
  };
}

export interface CompactionSplit {
  readonly middleEvents: readonly SessionEvent[];
  readonly retainedEvents: readonly SessionEvent[];
  readonly coveredUpToSeq: number;
  readonly middleTokens: number;
}

function estimateActiveEventTokens(
  ev: SessionEvent,
  toolCleared: ToolClearedCheckpointEvent | null,
  protectedTools: ReadonlySet<string>,
): number {
  if (
    ev.type === "tool_result" &&
    toolCleared !== null &&
    ev.seq <= toolCleared.clearedUpToSeq &&
    !protectedTools.has(ev.toolName) &&
    ((ev.images !== undefined && ev.images.length > 0) ||
      estimateTokens(ev.content) >= toolCleared.minTokensToClear)
  ) {
    return 30;
  }
  return estimateEventTokens(ev);
}

export function selectCompactionSplit(
  events: readonly SessionEvent[],
  config: ContextPressureConfig,
): CompactionSplit | null {
  const budgets = computePressureBudgets(config);
  const toolCleared = findLastToolClearedCheckpoint(events);
  const clearedProtected = new Set(toolCleared?.protectedTools ?? []);

  const userIndices: number[] = [];
  for (let i = 0; i < events.length; i++) {
    if (events[i]?.type === "user_message") userIndices.push(i);
  }

  if (userIndices.length <= budgets.keepRecentTurns) {
    return null;
  }

  let tailTokens = 0;
  let splitIndex = userIndices[userIndices.length - budgets.keepRecentTurns] ?? 0;

  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i];
    if (!ev) continue;
    tailTokens += estimateActiveEventTokens(ev, toolCleared, clearedProtected);
    if (ev.type === "user_message") {
      const remainingUsers = userIndices.filter((idx) => idx >= i).length;
      if (remainingUsers >= budgets.keepRecentTurns && tailTokens >= budgets.retainTokens) {
        splitIndex = i;
        break;
      }
    }
  }

  if (splitIndex <= 0) return null;

  const middleEvents = events.slice(0, splitIndex);
  const lastMiddle = middleEvents[middleEvents.length - 1];
  if (!lastMiddle) return null;

  const middleTokens = middleEvents.reduce(
    (sum, ev) => sum + estimateActiveEventTokens(ev, toolCleared, clearedProtected),
    0,
  );
  if (middleTokens <= 0) return null;

  const retainedEvents = events
    .slice(splitIndex)
    .filter(
      (ev) =>
        ev.type === "user_message" ||
        ev.type === "assistant_message" ||
        ev.type === "tool_result",
    );

  return {
    middleEvents,
    retainedEvents,
    coveredUpToSeq: lastMiddle.seq,
    middleTokens,
  };
}

function extractSummaryBody(rawText: string): string {
  const trimmed = rawText.trim();
  const openIdx = trimmed.indexOf(COMPACTION_SUMMARY_OPEN_TAG);
  const closeIdx = trimmed.indexOf(COMPACTION_SUMMARY_CLOSE_TAG);
  if (openIdx !== -1 || closeIdx !== -1) {
    if (
      openIdx === -1 ||
      closeIdx === -1 ||
      closeIdx < openIdx ||
      trimmed.indexOf(COMPACTION_SUMMARY_OPEN_TAG, openIdx + 1) !== -1 ||
      trimmed.indexOf(COMPACTION_SUMMARY_CLOSE_TAG, closeIdx + 1) !== -1
    ) {
      throw new Error("Compaction failed closed: malformed <compacted-summary> tag pair.");
    }
    return trimmed.slice(openIdx + COMPACTION_SUMMARY_OPEN_TAG.length, closeIdx).trim();
  }
  return trimmed;
}

function validateSummarySections(body: string): void {
  const lines = body.split(/\r?\n/);
  const headingPositions: number[] = [];
  let cursor = 0;

  for (const heading of REQUIRED_SUMMARY_HEADINGS) {
    const expected = `## ${heading}`;
    let found = -1;
    for (let i = cursor; i < lines.length; i++) {
      if ((lines[i] ?? "").trim() === expected) {
        found = i;
        break;
      }
    }
    if (found === -1) {
      throw new Error(`Compaction failed closed: missing required section "${expected}".`);
    }
    headingPositions.push(found);
    cursor = found + 1;
  }

  for (let i = 0; i < headingPositions.length; i++) {
    const start = (headingPositions[i] ?? 0) + 1;
    const end =
      i + 1 < headingPositions.length ? (headingPositions[i + 1] ?? lines.length) : lines.length;
    const hasContent = lines.slice(start, end).some((line) => line.trim().length > 0);
    if (!hasContent) {
      throw new Error(
        `Compaction failed closed: section "## ${REQUIRED_SUMMARY_HEADINGS[i]}" must not be empty.`,
      );
    }
  }
}

export function frameCompactionSummary(summaryBody: string): string {
  const body = extractSummaryBody(summaryBody);
  const wrapped = `${COMPACTION_SUMMARY_OPEN_TAG}\n${body}\n${COMPACTION_SUMMARY_CLOSE_TAG}`;
  return `${COMPACTION_CHECKPOINT_PREAMBLE}\n\n${wrapped}`;
}

export interface RunCompactionSummaryParams {
  readonly provider: ModelProvider;
  readonly system: readonly SystemBlock[];
  readonly tools: readonly ToolSchema[];
  readonly middleMessages: readonly LlmMessage[];
  readonly middleTokens: number;
  readonly signal: AbortSignal;
}

export async function runCompactionSummary(
  params: RunCompactionSummaryParams,
): Promise<{ readonly framedSummary: string; readonly usage: LlmUsage }> {
  const accumulator = new StreamAccumulator();
  const messages: LlmMessage[] = [
    ...params.middleMessages,
    { role: "user", content: COMPACTION_INSTRUCTION },
  ];

  for await (const chunk of params.provider.stream({
    system: params.system,
    tools: params.tools,
    messages,
    signal: params.signal,
  })) {
    accumulator.push(chunk);
  }

  if (params.signal.aborted) {
    throw new Error("Compaction failed closed: operation was aborted.");
  }

  const finalized = accumulator.finalize();
  if (finalized.stopReason !== "stop") {
    throw new Error(
      `Compaction failed closed: expected stopReason "stop", got "${finalized.stopReason ?? "stream_incomplete"}".`,
    );
  }
  if (finalized.toolCalls.length > 0) {
    throw new Error("Compaction failed closed: summary response must not emit tool calls.");
  }

  const rawText = finalized.assistantText.trim();
  if (rawText.length === 0) {
    throw new Error("Compaction failed closed: model produced empty summary.");
  }

  const summaryBody = extractSummaryBody(rawText);
  validateSummarySections(summaryBody);

  const framedSummary = frameCompactionSummary(summaryBody);
  const projectedSummaryTokens = estimateMessageTokens({
    role: "user",
    content: `[Compaction Handoff Summary]\n${framedSummary}`,
  });
  if (projectedSummaryTokens >= params.middleTokens) {
    throw new Error(
      `Compaction failed closed: summary (${projectedSummaryTokens} tokens) did not shrink middle span (${params.middleTokens} tokens).`,
    );
  }

  return {
    framedSummary,
    usage: finalized.usage,
  };
}

export class CompactionWriteError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "CompactionWriteError";
  }
}

export type PressureReliefResult =
  | { readonly action: "none" }
  | {
      readonly action: "tool_cleared";
      readonly clearedUpToSeq: number;
      readonly savedTokens: number;
    }
  | {
      readonly action: "compacted";
      readonly coveredUpToSeq: number;
      readonly summaryTokens: number;
      readonly usage: LlmUsage;
      readonly previousSegment: number;
      readonly nextSegment: number;
      readonly nextFile: string;
    }
  | { readonly action: "skipped"; readonly reason: string };

export interface RelieveContextPressureParams {
  readonly store: SegmentedSessionStore;
  readonly provider: ModelProvider;
  readonly system: readonly SystemBlock[];
  readonly tools: readonly ToolSchema[];
  readonly lastActualInputTokens: number;
  readonly config: ContextPressureConfig;
  readonly signal: AbortSignal;
  readonly mode?: "auto" | "manual";
}

export async function relieveContextPressure(
  params: RelieveContextPressureParams,
): Promise<PressureReliefResult> {
  const mode = params.mode ?? "auto";
  const budgets = computePressureBudgets(params.config);
  if (mode === "auto" && params.lastActualInputTokens < budgets.triggerTokens) {
    return { action: "none" };
  }

  if (params.signal.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const events = await params.store.loadAll();

  if (mode === "auto") {
    const clearingPlan = planToolClearing(events, params.lastActualInputTokens, params.config);
    if (clearingPlan.shouldClear) {
      if (params.signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      try {
        await params.store.append({
          type: "tool_cleared_checkpoint",
          clearedUpToSeq: clearingPlan.clearedUpToSeq,
          minTokensToClear: budgets.minTokensToClear,
          protectedTools: budgets.protectedTools,
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new CompactionWriteError(`Failed to append tool_cleared_checkpoint: ${detail}`, error);
      }
      return {
        action: "tool_cleared",
        clearedUpToSeq: clearingPlan.clearedUpToSeq,
        savedTokens: clearingPlan.savedTokens,
      };
    }
  }

  const split = selectCompactionSplit(events, params.config);
  if (!split) {
    return { action: "skipped", reason: "Not enough turns outside protected tail to compact." };
  }

  const prefixEvents = events.filter(
    (ev) => ev.seq <= split.coveredUpToSeq || ev.type === "tool_cleared_checkpoint",
  );
  const middleMessages = projectToLlmMessages(prefixEvents);
  const activeMiddleTokens = middleMessages.reduce(
    (sum, msg) => sum + estimateMessageTokens(msg),
    0,
  );
  const minimalFramed = frameCompactionSummary(
    REQUIRED_SUMMARY_HEADINGS.map((h) => `## ${h}\n- (none)`).join("\n\n"),
  );
  const minimalSummaryTokens = estimateMessageTokens({
    role: "user",
    content: `[Compaction Handoff Summary]\n${minimalFramed}`,
  });
  if (activeMiddleTokens <= minimalSummaryTokens) {
    return {
      action: "skipped",
      reason: `Active middle span (${activeMiddleTokens} tokens) is too small to shrink via compaction.`,
    };
  }
  const { framedSummary, usage } = await runCompactionSummary({
    provider: params.provider,
    system: params.system,
    tools: params.tools,
    middleMessages,
    middleTokens: activeMiddleTokens,
    signal: params.signal,
  });

  if (params.signal.aborted) {
    throw new DOMException("Aborted", "AbortError");
  }

  const toolCleared = findLastToolClearedCheckpoint(events);
  let rotated;
  try {
    rotated = await params.store.rotateSegment({
      coveredUpToSeq: split.coveredUpToSeq,
      handoffSummary: framedSummary,
      compactionModel: params.provider.modelId,
      compactionUsage: usage,
      retainedEvents: split.retainedEvents,
      ...(toolCleared !== null
        ? {
            retainedToolCleared: {
              clearedUpToSeq: toolCleared.clearedUpToSeq,
              minTokensToClear: toolCleared.minTokensToClear,
              protectedTools: toolCleared.protectedTools,
            },
          }
        : {}),
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CompactionWriteError(`Failed to rotate compacted session segment: ${detail}`, error);
  }

  return {
    action: "compacted",
    coveredUpToSeq: split.coveredUpToSeq,
    summaryTokens: estimateTokens(framedSummary),
    usage,
    previousSegment: rotated.previousSegment,
    nextSegment: rotated.nextSegment,
    nextFile: rotated.nextFile,
  };
}
