import { formatIsoDate } from "../../context/prefix.ts";
import { parseToolArguments, StreamAccumulator } from "../../core/stream-accumulator.ts";
import { addUsage, emptyUsage } from "../../core/types.ts";
import type { LlmMessage, LlmUsage, ModelProvider, ToolSchema } from "../../core/types.ts";
import type { SessionSegmentEvents } from "../../session/types.ts";
import { buildDaydreamBatches } from "./cleaner.ts";
import {
  buildTopicOutline,
  isValidTopicSlug,
  listAllTopics,
  readCursor,
  readMemoryFile,
  readTopicFile,
  writeCursorAtomic,
} from "./storage.ts";
import {
  DEFAULT_DAYDREAM_MAX_CORRECTION_RETRIES,
  DEFAULT_DAYDREAM_MAX_STEPS,
  DEFAULT_DAYDREAM_STEP_TIMEOUT_MS,
  DEFAULT_MAX_BATCH_CHARS,
  DEFAULT_MAX_OPS_PER_BATCH,
  DEFAULT_MAX_SINGLE_MESSAGE_CHARS,
} from "./types.ts";
import type {
  CleanedBatch,
  DaydreamBatchOutcome,
  DaydreamProgressUpdate,
  MindBudgets,
  MindCursor,
  MindWriteOp,
} from "./types.ts";
import { MindValidationError } from "./writer.ts";
import type { MindWriter } from "./writer.ts";

export const DAYDREAM_READ_TOPIC_TOOL_NAME = "read_topic";

export const DAYDREAM_SYSTEM_PROMPT = `你是 Amadeus 的后台记忆整理模块（Daydream）。你不面向用户回复，只负责审阅一段新增对话，把真正值得长期记住的信息以极简增量 JSON 操作更新到用户的长期记忆中。

## 记忆结构
- \`MEMORY\`（常驻记忆，硬上限 6,000 字符 / 120 行）：只保留跨场景、高频有用的精炼事实，固定归入以下三个小节之一：
  1. \`用户画像与偏好\`：用户的稳定身份背景、交流风格、习惯与禁忌。
  2. \`长期背景与关系\`：长期有效的生活环境、重要人物与关系、稳定兴趣与资料定位。
  3. \`近期动态与待跟进\`：跨多天持续推进的事项、阶段目标、约定后续跟进的事项。
- \`topic:<slug>\`（专题记忆，单篇上限 16,000 字符，最多 40 篇）：承载某一特定领域、人物、项目或长期话题的展开细节，用简洁的 \`## 小节\` 组织。

## 收录原则（宁缺毋滥）
只记录真正有跨天/跨周价值的事实：
- 用户明确表达或反复体现的偏好、互动纠正（如表达方式、作息、禁忌）。
- 稳定的个人背景、重要人际关系、长期兴趣与关键决定。
- 值得后续自然提起或跟进的近期动态与事项。

严格禁止记录：
- 一次性闲聊、临时单次要求（如“这次帮我写短一点”）。
- 假设情景、角色扮演、帮朋友问的内容（不得误记为用户本人事实）。
- 未经证实的心理贴标签或过度推断（记录可观察的事实，不下武断定论）。
- 任何密码、API Key、Token、私钥或敏感凭据。
- Assistant 自己主动提出的建议（除非用户明确认可采用）。

## 查重与更新规范
- **写前必读原则**：凡拟向任一已有 \`topic:<slug>\` 执行 \`add\`、\`edit\` 或 \`remove\`，或本批对话涉及大纲中可能相关的已有专题时，必须先调用 \`read_topic(slug)\` 通读该专题现有内容；若已存在相同或语义相近的条目，必须跳过重复新增或用 \`edit\` 合并为一条更完整清晰的条目，严禁未读原文就盲写或叠床架屋。
- 若本批对话没有值得新增、修正或删除的长期信息，或相关事实已存在于当前记忆中，直接返回 \`{"ops": [], "summary": ""}\`。严禁凑数或重复记录。
- 相对时间（“明天”“下个月”“最近”）必须结合该条消息自身的时间戳换算为明确日期（如 \`2026-12\`）。
- 新事实与旧事实冲突或旧动态已结束时，必须用 \`edit\` 原地更新或 \`remove\` 删除，不要新旧并存。
- 单条 \`text\` 保持客观精炼、一事实一条，不超过 300 字符，不要在 \`text\` 中自行拼接日期或来源标记。
- 新增到专题时，优先复用已有 \`topic:<slug>\` 及其已有 \`## 小节\`；确无合适专题再新建（\`slug\` 仅允许小写字母、数字与连字符，并附 \`title\` 与一句话 \`summary\`）。
- 当 \`MEMORY\` 接近容量上限时，主动通过 \`edit\` 合并同类项，或将长细节移入对应专题并 \`remove\` 主文件旧条目。

## 输出格式
查重完毕后，仅输出严格 JSON（宁缺毋滥，能合并的条目勿拆分）：
{
  "ops": [
    {
      "op": "add",
      "target": "MEMORY",
      "section": "用户画像与偏好",
      "text": "简洁事实正文"
    },
    {
      "op": "add",
      "target": "topic:reading-notes",
      "section": "正在读",
      "title": "仅新建专题时提供",
      "summary": "仅新建专题时提供",
      "text": "简洁事实正文"
    },
    {
      "op": "edit",
      "target": "MEMORY",
      "match": "待替换旧条目的原文或唯一子串",
      "text": "更新后的完整事实正文"
    },
    {
      "op": "remove",
      "target": "topic:reading-notes",
      "match": "待删除旧条目的原文或唯一子串"
    }
  ],
  "summary": "一句话概述本次变更"
}`;

export const DAYDREAM_READ_TOPIC_SCHEMA: ToolSchema = {
  name: DAYDREAM_READ_TOPIC_TOOL_NAME,
  description: "按 slug 读取已有专题 Markdown 全文，用于在修改、合并或新增专题条目之前核对重复与旧文。",
  inputSchema: {
    type: "object",
    properties: {
      slug: {
        type: "string",
        description: "目标专题的 slug（来自专题大纲列表）。",
      },
    },
    required: ["slug"],
    additionalProperties: false,
  },
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalNonEmptyString(rec: Record<string, unknown>, key: string): string | undefined {
  const val = rec[key];
  if (val === undefined) return undefined;
  if (typeof val !== "string") {
    throw new MindValidationError(`字段 "${key}" 必须为字符串。`);
  }
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function requireNonEmptyString(rec: Record<string, unknown>, key: string): string {
  const val = optionalNonEmptyString(rec, key);
  if (!val) {
    throw new MindValidationError(`字段 "${key}" 必须为非空字符串。`);
  }
  return val;
}

function optionalSourceString(rec: Record<string, unknown>): string | undefined {
  const val = rec["source"];
  if (typeof val !== "string") return undefined;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function parseMindWriteOp(raw: unknown): MindWriteOp {
  if (!isPlainRecord(raw)) {
    throw new MindValidationError("单条操作必须为 JSON 对象。");
  }
  const op = raw["op"];
  const target = requireNonEmptyString(raw, "target");

  if (op === "add") {
    const section = optionalNonEmptyString(raw, "section");
    const title = optionalNonEmptyString(raw, "title");
    const summary = optionalNonEmptyString(raw, "summary");
    const source = optionalSourceString(raw);
    return {
      op: "add",
      target,
      text: requireNonEmptyString(raw, "text"),
      ...(section ? { section } : {}),
      ...(title ? { title } : {}),
      ...(summary ? { summary } : {}),
      ...(source ? { source } : {}),
    };
  }
  if (op === "edit") {
    const source = optionalSourceString(raw);
    return {
      op: "edit",
      target,
      match: requireNonEmptyString(raw, "match"),
      text: requireNonEmptyString(raw, "text"),
      ...(source ? { source } : {}),
    };
  }
  if (op === "remove") {
    return {
      op: "remove",
      target,
      match: requireNonEmptyString(raw, "match"),
    };
  }
  throw new MindValidationError(`非法操作类型 "${String(op)}"：仅支持 add / edit / remove。`);
}

export function parseDaydreamResponseJson(
  rawText: string,
  maxOpsPerBatch: number,
): { readonly ops: readonly MindWriteOp[]; readonly summary: string } {
  const trimmed = rawText.trim();
  const candidates: string[] = [trimmed];

  const fenceMatch = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  if (fenceMatch?.[1]) {
    candidates.push(fenceMatch[1].trim());
  }
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }

  let parsed: unknown = null;
  let lastError = "未找到有效 JSON 对象";
  for (const candidate of candidates) {
    if (candidate.length === 0) continue;
    try {
      parsed = JSON.parse(candidate);
      break;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  if (!isPlainRecord(parsed)) {
    throw new MindValidationError(`Daydream 输出不是合法 JSON 对象: ${lastError}`);
  }

  const rawOps = parsed["ops"];
  if (!Array.isArray(rawOps)) {
    throw new MindValidationError('Daydream 输出缺少数组字段 "ops"。');
  }
  if (rawOps.length > maxOpsPerBatch) {
    throw new MindValidationError(
      `Daydream 单批操作数 (${rawOps.length}) 超过上限 (${maxOpsPerBatch})。`,
    );
  }

  const ops = rawOps.map(parseMindWriteOp);
  const summary = typeof parsed["summary"] === "string" ? parsed["summary"].trim() : "";
  return { ops, summary };
}

function resolveBatchDefaultDate(batch: CleanedBatch, fallbackDate: string): string {
  let latestDate: string | undefined;
  for (const date of batch.validSources.values()) {
    latestDate = date;
  }
  return latestDate ?? fallbackDate;
}

function extractTopicSlugFromTarget(rawTarget: string): string | null {
  const trimmed = rawTarget.trim();
  if (!trimmed.toLowerCase().startsWith("topic:")) {
    return null;
  }
  const slug = trimmed.slice(6).trim().toLowerCase();
  return slug.length > 0 ? slug : null;
}

export interface DaydreamRunnerConfig {
  readonly dataDir: string;
  readonly modelProvider: ModelProvider;
  readonly writer: MindWriter;
  readonly budgets: MindBudgets;
  readonly trustedChannels: ReadonlySet<string>;
  readonly maxBatchChars?: number;
  readonly maxSingleMessageChars?: number;
  readonly maxOpsPerBatch?: number;
  readonly maxSteps?: number;
  readonly maxCorrectionRetries?: number;
  readonly stepTimeoutMs?: number;
  readonly now?: () => Date;
  readonly onAppliedChanges?: () => void;
}

export class MindDaydreamRunner {
  private readonly maxBatchChars: number;
  private readonly maxSingleMessageChars: number;
  private readonly maxOpsPerBatch: number;
  private readonly maxSteps: number;
  private readonly maxCorrectionRetries: number;
  private readonly stepTimeoutMs: number;
  private readonly now: () => Date;

  constructor(private readonly config: DaydreamRunnerConfig) {
    this.maxBatchChars = config.maxBatchChars ?? DEFAULT_MAX_BATCH_CHARS;
    this.maxSingleMessageChars =
      config.maxSingleMessageChars ?? DEFAULT_MAX_SINGLE_MESSAGE_CHARS;
    this.maxOpsPerBatch = config.maxOpsPerBatch ?? DEFAULT_MAX_OPS_PER_BATCH;
    this.maxSteps = config.maxSteps ?? DEFAULT_DAYDREAM_MAX_STEPS;
    const rawMaxCorrectionRetries = config.maxCorrectionRetries;
    this.maxCorrectionRetries =
      rawMaxCorrectionRetries !== undefined && Number.isFinite(rawMaxCorrectionRetries)
        ? Math.min(
            DEFAULT_DAYDREAM_MAX_CORRECTION_RETRIES,
            Math.max(0, Math.floor(rawMaxCorrectionRetries)),
          )
        : DEFAULT_DAYDREAM_MAX_CORRECTION_RETRIES;
    this.stepTimeoutMs = config.stepTimeoutMs ?? DEFAULT_DAYDREAM_STEP_TIMEOUT_MS;
    this.now = config.now ?? (() => new Date());
  }

  async runOnSegments(
    segments: readonly SessionSegmentEvents[],
    signal: AbortSignal,
    options?: {
      readonly maxTurnStartSegment?: number;
      readonly onProgress?: (progress: DaydreamProgressUpdate) => void;
    },
  ): Promise<DaydreamBatchOutcome> {
    if (signal.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    let cursor = await readCursor(this.config.dataDir);
    const batches = buildDaydreamBatches(segments, {
      trustedChannels: this.config.trustedChannels,
      cursor,
      ...(options?.maxTurnStartSegment !== undefined
        ? { maxTurnStartSegment: options.maxTurnStartSegment }
        : {}),
      maxBatchChars: this.maxBatchChars,
      maxSingleMessageChars: this.maxSingleMessageChars,
    });

    let processedBatches = 0;
    let appliedOps = 0;
    let skippedDuplicates = 0;
    let totalUsage: LlmUsage = emptyUsage();

    for (let i = 0; i < batches.length; i++) {
      const batch = batches[i];
      if (!batch) continue;
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      try {
        options?.onProgress?.({
          batchIndex: i + 1,
          totalBatches: batches.length,
          processedBatches,
          appliedOps,
          skippedDuplicates,
          cursor,
        });
      } catch {
        void 0;
      }

      if (!batch.hasTrustedUserMessage) {
        await writeCursorAtomic(this.config.dataDir, batch.endCursor);
        cursor = batch.endCursor;
        processedBatches++;
        continue;
      }

      const batchOutcome = await this.processAndCommitSingleBatch(batch, signal);
      totalUsage = addUsage(totalUsage, batchOutcome.usage);
      appliedOps += batchOutcome.applied;
      skippedDuplicates += batchOutcome.skippedDuplicates;

      try {
        await writeCursorAtomic(this.config.dataDir, batch.endCursor);
        cursor = batch.endCursor;
        processedBatches++;
      } finally {
        if (batchOutcome.changed) {
          this.config.onAppliedChanges?.();
        }
      }

      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
    }

    return {
      processedBatches,
      appliedOps,
      skippedDuplicates,
      usage: totalUsage,
      cursor,
    };
  }

  private async buildUserPrompt(batch: CleanedBatch): Promise<string> {
    const today = formatIsoDate(this.now());
    const memory = await readMemoryFile(this.config.dataDir);
    const topics = await listAllTopics(this.config.dataDir, today);
    const outlines = topics.map((t) => buildTopicOutline(t, this.config.budgets.maxTopicChars));

    const outlineText =
      outlines.length === 0
        ? "(暂无专题)"
        : outlines
            .map((o) => {
              const secList = o.sections.length > 0 ? o.sections.map((s) => `## ${s}`).join(", ") : "(无小节)";
              return `- slug: ${o.slug} | title: ${o.title} | updated: ${o.updated} | size: ${o.charCount}/${o.maxChars}\n  summary: ${o.summary}\n  sections: [${secList}]`;
            })
            .join("\n");

    return [
      `## 当前 MEMORY.md (${memory.charCount} / ${this.config.budgets.maxMemoryChars} chars, ${memory.lineCount} / ${this.config.budgets.maxMemoryLines} lines)`,
      "```markdown",
      memory.rawText.trimEnd(),
      "```",
      "",
      `## 全部专题大纲 (${outlines.length} / ${this.config.budgets.maxTopics})`,
      outlineText,
      "",
      "## 待整理增量对话",
      batch.formattedTranscript,
    ].join("\n");
  }

  private async assertExistingTopicsRead(
    ops: readonly MindWriteOp[],
    readTopics: ReadonlySet<string>,
  ): Promise<void> {
    const candidateSlugs: string[] = [];
    const seen = new Set<string>();
    for (const op of ops) {
      const slug = extractTopicSlugFromTarget(op.target);
      if (!slug || seen.has(slug)) {
        continue;
      }
      seen.add(slug);
      candidateSlugs.push(slug);
    }
    if (candidateSlugs.length === 0) {
      return;
    }

    const today = formatIsoDate(this.now());
    const diskTopics = await listAllTopics(this.config.dataDir, today);
    const existingSlugs = new Set<string>(diskTopics.map((t) => t.slug.toLowerCase()));

    const unreadTopics: string[] = [];
    for (const slug of candidateSlugs) {
      if (existingSlugs.has(slug) && !readTopics.has(slug)) {
        unreadTopics.push(`topic:${slug}`);
      }
    }

    if (unreadTopics.length > 0) {
      throw new MindValidationError(
        `提交被拒：操作涉及已有专题 ${unreadTopics.join("、")}，请先调用 ${DAYDREAM_READ_TOPIC_TOOL_NAME} 读取其完整原文核对重复与旧文后再重新输出变更 JSON。`,
      );
    }
  }

  private async processAndCommitSingleBatch(
    batch: CleanedBatch,
    signal: AbortSignal,
  ): Promise<{
    readonly applied: number;
    readonly skippedDuplicates: number;
    readonly changed: boolean;
    readonly usage: LlmUsage;
  }> {
    const userPrompt = await this.buildUserPrompt(batch);
    const messages: LlmMessage[] = [{ role: "user", content: userPrompt }];
    const batchDefaultDate = resolveBatchDefaultDate(batch, formatIsoDate(this.now()));
    const readTopics = new Set<string>();
    let totalUsage: LlmUsage = emptyUsage();
    let correctionRetries = 0;

    for (let step = 0; step < this.maxSteps; step++) {
      if (signal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      const stepSignal = AbortSignal.any([signal, AbortSignal.timeout(this.stepTimeoutMs)]);
      const acc = new StreamAccumulator();
      for await (const chunk of this.config.modelProvider.stream({
        system: [{ text: DAYDREAM_SYSTEM_PROMPT }],
        tools: [DAYDREAM_READ_TOPIC_SCHEMA],
        messages,
        signal: stepSignal,
      })) {
        if (signal.aborted || stepSignal.aborted) {
          throw new DOMException("Aborted", "AbortError");
        }
        acc.push(chunk);
      }

      if (signal.aborted || stepSignal.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }

      const turn = acc.finalize();
      totalUsage = addUsage(totalUsage, turn.usage);

      if (turn.toolCalls.length === 0) {
        if (turn.stopReason !== "stop") {
          throw new Error(
            `Daydream 响应未以 stop 正常结束 (stopReason=${String(turn.stopReason)})，拒绝解析并提交。`,
          );
        }

        try {
          const parsed = parseDaydreamResponseJson(turn.assistantText, this.maxOpsPerBatch);
          if (signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          if (parsed.ops.length === 0) {
            return {
              applied: 0,
              skippedDuplicates: 0,
              changed: false,
              usage: totalUsage,
            };
          }
          await this.assertExistingTopicsRead(parsed.ops, readTopics);
          if (signal.aborted) {
            throw new DOMException("Aborted", "AbortError");
          }
          const writeOutcome = await this.config.writer.applyOperations({
            ops: parsed.ops,
            actor: "daydream",
            summary: parsed.summary,
            defaultDate: batchDefaultDate,
            usage: totalUsage,
            signal,
          });
          return {
            applied: writeOutcome.applied,
            skippedDuplicates: writeOutcome.skippedDuplicates,
            changed: writeOutcome.changed,
            usage: totalUsage,
          };
        } catch (error) {
          if (
            !(error instanceof MindValidationError) ||
            signal.aborted ||
            correctionRetries >= this.maxCorrectionRetries ||
            step + 1 >= this.maxSteps
          ) {
            throw error;
          }
          correctionRetries++;
          const assistantContent =
            turn.assistantText.trim().length > 0 ? turn.assistantText : "(空输出)";
          messages.push({ role: "assistant", content: assistantContent });
          messages.push({
            role: "user",
            content: [
              `上一轮输出未通过确定性校验（自动纠错重试 ${correctionRetries}/${this.maxCorrectionRetries}），未写入任何文件：`,
              `错误原因：${error.message}`,
              `请根据上述错误原地修正（如需核对专题旧文可再次调用 ${DAYDREAM_READ_TOPIC_TOOL_NAME}），然后重新输出完整的严格 JSON（若无需更新可直接返回 {"ops": [], "summary": ""}）。`,
            ].join("\n"),
          });
          continue;
        }
      }

      if (turn.stopReason !== "tool_use" && turn.stopReason !== "stop") {
        throw new Error(
          `Daydream 工具调用回合未正常结束 (stopReason=${String(turn.stopReason)})，拒绝继续。`,
        );
      }

      messages.push({
        role: "assistant",
        content: turn.assistantText,
        toolCalls: turn.toolCalls,
      });

      const today = formatIsoDate(this.now());
      const toolResults = await Promise.all(
        turn.toolCalls.map(async (call): Promise<LlmMessage> => {
          if (call.name !== DAYDREAM_READ_TOPIC_TOOL_NAME) {
            return {
              role: "tool",
              callId: call.id,
              toolName: call.name,
              content: `不支持的工具 "${call.name}"，仅允许调用 ${DAYDREAM_READ_TOPIC_TOOL_NAME}。`,
              isError: true,
            };
          }
          const parsedArgs = parseToolArguments(call.argumentsJson);
          if (!parsedArgs.ok) {
            return {
              role: "tool",
              callId: call.id,
              toolName: call.name,
              content: parsedArgs.error,
              isError: true,
            };
          }
          const slugVal = parsedArgs.value["slug"];
          if (typeof slugVal !== "string" || !isValidTopicSlug(slugVal.trim())) {
            return {
              role: "tool",
              callId: call.id,
              toolName: call.name,
              content: `非法 slug "${String(slugVal)}"。`,
              isError: true,
            };
          }
          const slug = slugVal.trim();
          const topic = await readTopicFile(this.config.dataDir, slug, today);
          if (!topic) {
            return {
              role: "tool",
              callId: call.id,
              toolName: call.name,
              content: `专题 "${slug}" 不存在。`,
              isError: true,
            };
          }
          readTopics.add(topic.slug.toLowerCase());
          return {
            role: "tool",
            callId: call.id,
            toolName: call.name,
            content: topic.rawText,
            isError: false,
          };
        }),
      );

      messages.push(...toolResults);
    }

    throw new Error(`Daydream 超过最大步数上限 (${this.maxSteps}) 仍未输出最终 JSON。`);
  }
}

export function getNextSegmentQueryStart(cursor: MindCursor | null): number | undefined {
  if (!cursor) return undefined;
  return cursor.segment > 1 ? cursor.segment - 1 : undefined;
}
