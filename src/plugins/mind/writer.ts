import { unlink } from "node:fs/promises";
import { formatIsoDate } from "../../context/prefix.ts";
import type { LlmUsage } from "../../core/types.ts";
import {
  appendJournalRecords,
  assertSafeManagedPath,
  buildTopicOutline,
  findCaseInsensitiveTopicAlias,
  formatEntryLine,
  getMemoryPath,
  getTopicPath,
  hasRemainingTopicUserContent,
  insertLineIntoSectionRaw,
  isMemorySectionName,
  isValidTopicSlug,
  listAllTopics,
  MindFileLock,
  normalizeEntryKey,
  parseMemoryMarkdown,
  parseTopicMarkdown,
  readMemoryFile,
  removeLineInRaw,
  renderTopicMarkdown,
  replaceLineInRaw,
  replaceTopicsSectionInMemoryRaw,
  sanitizeSingleLineText,
  stripEntryMetadataSuffix,
  unicodeLength,
  updateTopicFrontmatterUpdated,
  writeFileAtomic,
} from "./storage.ts";
import { DEFAULT_LOCK_TIMEOUT_MS, DEFAULT_MAX_OPS_PER_BATCH, MEMORY_SECTIONS } from "./types.ts";
import type {
  MindBudgets,
  MindEntry,
  MindJournalRecord,
  MindWriteActor,
  MindWriteOp,
  MindWriteResult,
} from "./types.ts";

export interface ApplyMindOpsInput {
  readonly ops: readonly MindWriteOp[];
  readonly actor: MindWriteActor;
  readonly summary?: string;
  readonly defaultSource?: string;
  readonly defaultDate?: string;
  readonly allowOpSource?: boolean;
  readonly validSources?: ReadonlyMap<string, string>;
  readonly usage?: LlmUsage;
  readonly signal?: AbortSignal;
}

interface MutableTopicState {
  readonly slug: string;
  rawText: string;
  updated: string;
  dirty: boolean;
  hadRemove: boolean;
  isNew: boolean;
}

function isEnoent(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function parseTarget(
  rawTarget: string,
): { readonly kind: "memory" } | { readonly kind: "topic"; readonly slug: string } {
  const trimmed = rawTarget.trim();
  if (trimmed === "MEMORY") {
    return { kind: "memory" };
  }
  if (trimmed.toUpperCase() === "SOUL" || trimmed.toUpperCase() === "SOUL.MD") {
    throw new Error("SOUL.md 为只读人格文件，禁止任何工具或后台写入。");
  }
  if (trimmed.startsWith("topic:")) {
    const slug = trimmed.slice(6).trim();
    if (!isValidTopicSlug(slug)) {
      throw new Error(`非法专题目标 "${rawTarget}"：slug 仅允许 2~49 位小写字母、数字与连字符。`);
    }
    return { kind: "topic", slug };
  }
  throw new Error(`非法写入目标 "${rawTarget}"：仅支持 "MEMORY" 或 "topic:<slug>"。`);
}

function findSingleMatchEntry(
  entries: readonly MindEntry[],
  rawMatch: string,
  targetLabel: string,
): MindEntry {
  const matchKey = normalizeEntryKey(rawMatch);
  if (matchKey.length === 0) {
    throw new Error(`目标 ${targetLabel} 的 match 不能为空。`);
  }

  const exact: MindEntry[] = [];
  for (const entry of entries) {
    if (normalizeEntryKey(entry.text) === matchKey) {
      exact.push(entry);
    }
  }
  if (exact.length === 1) {
    return exact[0]!;
  }
  if (exact.length > 1) {
    throw new Error(
      `目标 ${targetLabel} 中精确匹配 "${rawMatch}" 命中 ${exact.length} 条，请提供更具体的文本。`,
    );
  }

  const substr: MindEntry[] = [];
  for (const entry of entries) {
    if (normalizeEntryKey(entry.text).includes(matchKey)) {
      substr.push(entry);
    }
  }
  if (substr.length === 1) {
    return substr[0]!;
  }
  if (substr.length === 0) {
    throw new Error(`目标 ${targetLabel} 中未找到匹配条目 "${rawMatch}"。`);
  }
  throw new Error(
    `目标 ${targetLabel} 中子串 "${rawMatch}" 命中 ${substr.length} 条存在歧义，请提供更长且唯一的片段。`,
  );
}

export class MindWriter {
  private queue: Promise<void> = Promise.resolve();
  private readonly lock: MindFileLock;

  constructor(
    private readonly dataDir: string,
    private readonly budgets: MindBudgets,
    private readonly maxOpsPerBatch = DEFAULT_MAX_OPS_PER_BATCH,
    private readonly now: () => Date = () => new Date(),
    lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
    private readonly onPartialCommit?: () => void,
  ) {
    this.lock = new MindFileLock(dataDir, lockTimeoutMs);
  }

  applyOperations(input: ApplyMindOpsInput): Promise<MindWriteResult> {
    if (input.ops.length === 0) {
      return Promise.resolve({
        applied: 0,
        skippedDuplicates: 0,
        changed: false,
        touchedTargets: [],
        removedTopics: [],
      });
    }
    if (input.ops.length > this.maxOpsPerBatch) {
      return Promise.reject(
        new Error(`单批操作数 (${input.ops.length}) 超过上限 (${this.maxOpsPerBatch})。`),
      );
    }

    const run = this.queue.then(() =>
      this.lock.withLock(() => this.executeLocked(input), input.signal),
    );
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async executeLocked(input: ApplyMindOpsInput): Promise<MindWriteResult> {
    if (input.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    const today = input.defaultDate ?? formatIsoDate(this.now());
    let memoryRaw = (await readMemoryFile(this.dataDir)).rawText;
    const existingTopics = await listAllTopics(this.dataDir, today);

    const topicStates = new Map<string, MutableTopicState>();
    for (const topic of existingTopics) {
      topicStates.set(topic.slug, {
        slug: topic.slug,
        rawText: topic.rawText,
        updated: topic.updated,
        dirty: false,
        hadRemove: false,
        isNew: false,
      });
    }

    const collectAllEntries = (): {
      readonly memoryEntries: MindEntry[];
      readonly topicEntries: Map<string, MindEntry[]>;
    } => {
      const parsedMem = parseMemoryMarkdown(memoryRaw);
      const memoryEntries: MindEntry[] = [];
      for (const sec of MEMORY_SECTIONS) {
        memoryEntries.push(...(parsedMem.sections.get(sec) ?? []));
      }
      const topicEntries = new Map<string, MindEntry[]>();
      for (const state of topicStates.values()) {
        const parsed = parseTopicMarkdown(state.slug, state.rawText, today);
        const flat: MindEntry[] = [];
        for (const sec of parsed.sections) {
          flat.push(...sec.entries);
        }
        topicEntries.set(state.slug, flat);
      }
      return { memoryEntries, topicEntries };
    };

    const collectAllKeys = (exclude?: { readonly target: string; readonly lineIndex: number }): Set<string> => {
      const { memoryEntries, topicEntries } = collectAllEntries();
      const keys = new Set<string>();
      for (const entry of memoryEntries) {
        if (exclude && exclude.target === "MEMORY" && entry.lineIndex === exclude.lineIndex) continue;
        keys.add(normalizeEntryKey(entry.text));
      }
      for (const [slug, entries] of topicEntries) {
        for (const entry of entries) {
          if (exclude && exclude.target === `topic:${slug}` && entry.lineIndex === exclude.lineIndex) {
            continue;
          }
          keys.add(normalizeEntryKey(entry.text));
        }
      }
      return keys;
    };

    const resolveSourceAndDate = (
      rawSource: string | undefined,
    ): { readonly date: string; readonly source?: string } => {
      if (input.allowOpSource) {
        const trimmed = rawSource?.trim();
        if (input.validSources && input.validSources.size > 0) {
          if (!trimmed || !input.validSources.has(trimmed)) {
            throw new Error(`无效来源锚点 "${rawSource ?? ""}"：必须引用本批对话真实存在的锚点。`);
          }
          return { date: input.validSources.get(trimmed) ?? today, source: trimmed };
        }
        const chosen = trimmed && trimmed.length > 0 ? trimmed : input.defaultSource;
        return {
          date: today,
          ...(chosen ? { source: chosen } : {}),
        };
      }
      return {
        date: today,
        ...(input.defaultSource ? { source: input.defaultSource } : {}),
      };
    };

    const validateEntryText = (rawText: string): string => {
      const clean = stripEntryMetadataSuffix(sanitizeSingleLineText(rawText, "记忆正文"));
      if (clean.length === 0) {
        throw new Error("剥离元信息后缀后记忆正文为空。");
      }
      const len = unicodeLength(clean);
      if (len > this.budgets.maxEntryChars) {
        throw new Error(`单条记忆长度 (${len}) 超过上限 (${this.budgets.maxEntryChars})。`);
      }
      return clean;
    };

    const journalEntries: MindJournalRecord[] = [];
    const touchedTargets = new Set<string>();
    const nowIso = this.now().toISOString();
    let applied = 0;
    let skippedDuplicates = 0;
    let memoryDirty = false;

    for (const op of input.ops) {
      const target = parseTarget(op.target);

      if (op.op === "add") {
        const cleanText = validateEntryText(op.text);
        const entryKey = normalizeEntryKey(cleanText);
        if (collectAllKeys().has(entryKey)) {
          skippedDuplicates++;
          continue;
        }
        const { date, source } = resolveSourceAndDate(op.source);
        const rawLine = formatEntryLine(cleanText, date, source);

        if (target.kind === "memory") {
          const sectionRaw = op.section?.trim() ?? "";
          if (!isMemorySectionName(sectionRaw)) {
            throw new Error(
              `MEMORY 新增操作必须指定合法区块之一 (${MEMORY_SECTIONS.join(" / ")})，收到 "${sectionRaw}"。`,
            );
          }
          memoryRaw = insertLineIntoSectionRaw(memoryRaw, sectionRaw, rawLine, 0);
          memoryDirty = true;
          touchedTargets.add("MEMORY");
          applied++;
          journalEntries.push({
            ts: nowIso,
            actor: input.actor,
            op: "add",
            target: "MEMORY",
            section: sectionRaw,
            after: rawLine,
            ...(source ? { source } : {}),
            ...(input.summary ? { summary: input.summary } : {}),
          });
        } else {
          let state = topicStates.get(target.slug);
          if (!state) {
            const alias = await findCaseInsensitiveTopicAlias(this.dataDir, target.slug);
            if (alias) {
              throw new Error(
                `专题目录下已存在大小写别名文件 "${alias}"，拒绝新建 "${target.slug}.md" 以免覆盖现有文件。`,
              );
            }
            if (topicStates.size >= this.budgets.maxTopics) {
              throw new Error(`专题总数已达上限 (${this.budgets.maxTopics})，无法新建 "${target.slug}"。`);
            }
            const title = sanitizeSingleLineText(op.title ?? target.slug, "专题标题");
            const summary = sanitizeSingleLineText(op.summary ?? title, "专题摘要");
            const heading = sanitizeSingleLineText(op.section ?? "记录", "专题小节名");
            const initialRaw = renderTopicMarkdown({
              title,
              summary,
              updated: date,
              sections: [
                {
                  heading,
                  entries: [
                    {
                      rawLine,
                      text: cleanText,
                      date,
                      ...(source ? { source } : {}),
                      section: heading,
                    },
                  ],
                },
              ],
            });
            state = {
              slug: target.slug,
              rawText: initialRaw,
              updated: date,
              dirty: true,
              hadRemove: false,
              isNew: true,
            };
            topicStates.set(target.slug, state);
          } else {
            const heading = sanitizeSingleLineText(op.section ?? "记录", "专题小节名");
            const lines = state.rawText.split("\n");
            const fmEnd = lines[0]?.trim() === "---" ? lines.indexOf("---", 1) : -1;
            const bodyStart = fmEnd >= 0 ? fmEnd + 1 : 0;
            state.rawText = updateTopicFrontmatterUpdated(
              insertLineIntoSectionRaw(state.rawText, heading, rawLine, bodyStart),
              date,
            );
            state.updated = date;
            state.dirty = true;
          }
          memoryDirty = true;
          touchedTargets.add(`topic:${target.slug}`);
          applied++;
          journalEntries.push({
            ts: nowIso,
            actor: input.actor,
            op: "add",
            target: `topic:${target.slug}`,
            section: sanitizeSingleLineText(op.section ?? "记录", "专题小节名"),
            after: rawLine,
            ...(source ? { source } : {}),
            ...(input.summary ? { summary: input.summary } : {}),
          });
        }
        continue;
      }

      if (op.op === "edit") {
        const cleanText = validateEntryText(op.text);
        const { date, source } = resolveSourceAndDate(op.source);

        if (target.kind === "memory") {
          const { memoryEntries } = collectAllEntries();
          const matched = findSingleMatchEntry(memoryEntries, op.match, "MEMORY");
          if (matched.lineIndex === undefined) {
            throw new Error("无法定位 MEMORY 目标条目行号。");
          }
          if (
            collectAllKeys({ target: "MEMORY", lineIndex: matched.lineIndex }).has(
              normalizeEntryKey(cleanText),
            )
          ) {
            throw new Error(`MEMORY 修改后的条目与已有记忆重复: "${cleanText}"。`);
          }
          const rawLine = formatEntryLine(cleanText, date, source);
          memoryRaw = replaceLineInRaw(memoryRaw, matched.lineIndex, matched.rawLine, rawLine, "MEMORY");
          memoryDirty = true;
          touchedTargets.add("MEMORY");
          applied++;
          journalEntries.push({
            ts: nowIso,
            actor: input.actor,
            op: "edit",
            target: "MEMORY",
            section: matched.section,
            before: matched.rawLine,
            after: rawLine,
            ...(source ? { source } : {}),
            ...(input.summary ? { summary: input.summary } : {}),
          });
        } else {
          const state = topicStates.get(target.slug);
          if (!state) {
            throw new Error(`专题 "topic:${target.slug}" 不存在，无法执行 edit。`);
          }
          const { topicEntries } = collectAllEntries();
          const matched = findSingleMatchEntry(
            topicEntries.get(target.slug) ?? [],
            op.match,
            `topic:${target.slug}`,
          );
          if (matched.lineIndex === undefined) {
            throw new Error(`无法定位专题 "topic:${target.slug}" 目标条目行号。`);
          }
          if (
            collectAllKeys({ target: `topic:${target.slug}`, lineIndex: matched.lineIndex }).has(
              normalizeEntryKey(cleanText),
            )
          ) {
            throw new Error(`专题 "topic:${target.slug}" 修改后的条目与已有记忆重复: "${cleanText}"。`);
          }
          const rawLine = formatEntryLine(cleanText, date, source);
          state.rawText = updateTopicFrontmatterUpdated(
            replaceLineInRaw(
              state.rawText,
              matched.lineIndex,
              matched.rawLine,
              rawLine,
              `topic:${target.slug}`,
            ),
            date,
          );
          state.updated = date;
          state.dirty = true;
          memoryDirty = true;
          touchedTargets.add(`topic:${target.slug}`);
          applied++;
          journalEntries.push({
            ts: nowIso,
            actor: input.actor,
            op: "edit",
            target: `topic:${target.slug}`,
            section: matched.section,
            before: matched.rawLine,
            after: rawLine,
            ...(source ? { source } : {}),
            ...(input.summary ? { summary: input.summary } : {}),
          });
        }
        continue;
      }

      if (op.op === "remove") {
        if (target.kind === "memory") {
          const { memoryEntries } = collectAllEntries();
          const matched = findSingleMatchEntry(memoryEntries, op.match, "MEMORY");
          if (matched.lineIndex === undefined) {
            throw new Error("无法定位 MEMORY 待删除条目行号。");
          }
          memoryRaw = removeLineInRaw(memoryRaw, matched.lineIndex, matched.rawLine, "MEMORY");
          memoryDirty = true;
          touchedTargets.add("MEMORY");
          applied++;
          journalEntries.push({
            ts: nowIso,
            actor: input.actor,
            op: "remove",
            target: "MEMORY",
            section: matched.section,
            before: matched.rawLine,
            ...(input.summary ? { summary: input.summary } : {}),
          });
        } else {
          const state = topicStates.get(target.slug);
          if (!state) {
            throw new Error(`专题 "topic:${target.slug}" 不存在，无法执行 remove。`);
          }
          const { topicEntries } = collectAllEntries();
          const matched = findSingleMatchEntry(
            topicEntries.get(target.slug) ?? [],
            op.match,
            `topic:${target.slug}`,
          );
          if (matched.lineIndex === undefined) {
            throw new Error(`无法定位专题 "topic:${target.slug}" 待删除条目行号。`);
          }
          state.rawText = updateTopicFrontmatterUpdated(
            removeLineInRaw(state.rawText, matched.lineIndex, matched.rawLine, `topic:${target.slug}`),
            today,
          );
          state.updated = today;
          state.dirty = true;
          state.hadRemove = true;
          memoryDirty = true;
          touchedTargets.add(`topic:${target.slug}`);
          applied++;
          journalEntries.push({
            ts: nowIso,
            actor: input.actor,
            op: "remove",
            target: `topic:${target.slug}`,
            section: matched.section,
            before: matched.rawLine,
            ...(input.summary ? { summary: input.summary } : {}),
          });
        }
      }
    }

    if (applied === 0) {
      return {
        applied: 0,
        skippedDuplicates,
        changed: false,
        touchedTargets: [],
        removedTopics: [],
      };
    }

    const topicsToWrite = new Map<string, string>();
    const removedTopics: string[] = [];
    const activeOutlines = [];

    for (const state of topicStates.values()) {
      const parsed = parseTopicMarkdown(state.slug, state.rawText, today);
      const entryCount = parsed.sections.reduce((acc, s) => acc + s.entries.length, 0);
      if (state.hadRemove && entryCount === 0 && !hasRemainingTopicUserContent(state.rawText)) {
        removedTopics.push(state.slug);
        continue;
      }
      if (state.dirty) {
        const charCount = unicodeLength(state.rawText);
        if (charCount > this.budgets.maxTopicChars) {
          throw new Error(
            `专题 "topic:${state.slug}" 写入后长度 (${charCount}) 超过上限 (${this.budgets.maxTopicChars})，请先合并或精简旧条目。`,
          );
        }
        topicsToWrite.set(state.slug, state.rawText);
      }
      activeOutlines.push(buildTopicOutline(parsed, this.budgets.maxTopicChars));
    }

    const nextMemoryRaw = replaceTopicsSectionInMemoryRaw(memoryRaw, activeOutlines);
    const parsedNextMemory = parseMemoryMarkdown(nextMemoryRaw);
    if (memoryDirty) {
      if (parsedNextMemory.lineCount > this.budgets.maxMemoryLines) {
        throw new Error(
          `MEMORY.md 写入后行数 (${parsedNextMemory.lineCount}) 超过上限 (${this.budgets.maxMemoryLines})，请先合并或下沉条目到专题。`,
        );
      }
      if (parsedNextMemory.charCount > this.budgets.maxMemoryChars) {
        throw new Error(
          `MEMORY.md 写入后长度 (${parsedNextMemory.charCount}) 超过上限 (${this.budgets.maxMemoryChars})，请先合并或下沉条目到专题。`,
        );
      }
    }

    if (input.signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }

    for (const slug of topicsToWrite.keys()) {
      await assertSafeManagedPath(this.dataDir, getTopicPath(this.dataDir, slug));
    }
    for (const slug of removedTopics) {
      await assertSafeManagedPath(this.dataDir, getTopicPath(this.dataDir, slug));
    }
    if (memoryDirty) {
      await assertSafeManagedPath(this.dataDir, getMemoryPath(this.dataDir));
    }

    let anyDiskMutation = false;
    try {
      for (const [slug, content] of topicsToWrite) {
        await writeFileAtomic(this.dataDir, getTopicPath(this.dataDir, slug), content);
        anyDiskMutation = true;
      }
      for (const slug of removedTopics) {
        const targetPath = await assertSafeManagedPath(this.dataDir, getTopicPath(this.dataDir, slug));
        try {
          await unlink(targetPath);
          anyDiskMutation = true;
        } catch (error) {
          if (!isEnoent(error)) {
            throw error;
          }
        }
      }
      if (memoryDirty) {
        await writeFileAtomic(this.dataDir, getMemoryPath(this.dataDir), nextMemoryRaw);
        anyDiskMutation = true;
      }

      if (input.usage && journalEntries.length > 0) {
        const last = journalEntries[journalEntries.length - 1]!;
        journalEntries[journalEntries.length - 1] = { ...last, usage: input.usage };
      }
      await appendJournalRecords(this.dataDir, journalEntries);
    } catch (error) {
      if (anyDiskMutation) {
        try {
          const currentTopics = await listAllTopics(this.dataDir, today);
          const outlines = currentTopics.map((t) => buildTopicOutline(t, this.budgets.maxTopicChars));
          const latestMem = await readMemoryFile(this.dataDir);
          const syncedMem = replaceTopicsSectionInMemoryRaw(latestMem.rawText, outlines);
          if (syncedMem !== latestMem.rawText) {
            await writeFileAtomic(this.dataDir, getMemoryPath(this.dataDir), syncedMem);
          }
        } catch {
          void 0;
        }
        this.onPartialCommit?.();
      }
      throw error;
    }

    return {
      applied,
      skippedDuplicates,
      changed: true,
      touchedTargets: [...touchedTargets],
      removedTopics,
    };
  }
}
