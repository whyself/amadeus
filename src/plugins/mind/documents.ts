import { createHash } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { formatIsoDate } from "../../context/prefix.ts";
import {
  assertSafeManagedPath,
  buildTopicOutline,
  ensureMindLayout,
  findCaseInsensitiveTopicAlias,
  getMemoryPath,
  getSoulPath,
  getTopicPath,
  isValidTopicSlug,
  listAllTopics,
  MindFileLock,
  parseMemoryMarkdown,
  parseTopicMarkdown,
  replaceTopicsSectionInMemoryRaw,
  unicodeLength,
  writeFileAtomic,
} from "./storage.ts";
import { DEFAULT_LOCK_TIMEOUT_MS } from "./types.ts";
import type {
  MindBudgets,
  MindDocumentContent,
  MindDocumentKind,
  MindDocumentSaveInput,
  MindDocumentSaveResult,
  MindDocumentSummary,
  ParsedTopicFile,
} from "./types.ts";

export const DEFAULT_MAX_SOUL_CHARS = 32_000;

const TOPIC_DOC_ID_RE = /^topics\/([a-z0-9][a-z0-9_-]{0,63})\.md$/;

export interface ResolvedMindDocumentTarget {
  readonly id: string;
  readonly kind: MindDocumentKind;
  readonly title: string;
  readonly slug?: string;
  readonly filePath: string;
}

export interface SaveMindDocumentParams extends MindDocumentSaveInput {
  readonly dataDir: string;
  readonly budgets: MindBudgets;
  readonly lockTimeoutMs?: number;
  readonly maxSoulChars?: number;
  readonly now?: () => Date;
}

function normalizeLineEndings(raw: string): string {
  return raw.replace(/\r\n?/g, "\n");
}

function hasForbiddenControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 0x09 || code === 0x0a) continue;
    if (code < 0x20 || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function hasUnclosedMarkdownFence(normalized: string): boolean {
  let fence: { readonly char: string; readonly len: number } | null = null;
  for (const line of normalized.split("\n")) {
    const trimmed = line.trim();
    const match = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (!match) continue;
    const marker = match[1] ?? "";
    const rest = (match[2] ?? "").trim();
    const ch = marker[0] ?? "`";
    if (!fence) {
      fence = { char: ch, len: marker.length };
    } else if (ch === fence.char && marker.length >= fence.len && rest.length === 0) {
      fence = null;
    }
  }
  return fence !== null;
}

function sanitizeSummaryLine(raw: string, maxChars = 72): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    out += code < 0x20 || code === 0x7f ? " " : raw[i];
  }
  const single = out.replace(/\s+/g, " ").trim();
  if (single.length === 0) return "";
  if (single.length <= maxChars) return single;
  return `${single.slice(0, Math.max(1, maxChars - 1))}…`;
}

function countContentLines(normalized: string): number {
  if (normalized.length === 0) return 0;
  return normalized.split("\n").length;
}

function extractFirstMeaningfulLine(normalized: string): string {
  for (const line of normalized.split("\n")) {
    const trimmed = line.replace(/^#+\s*/, "").replace(/^[-*]\s*/, "").trim();
    if (trimmed.length > 0) {
      return sanitizeSummaryLine(trimmed);
    }
  }
  return "";
}

export function computeMindDocumentVersion(content: string, exists = true): string {
  const prefix = exists ? "present:" : "missing:";
  return createHash("sha256")
    .update(`${prefix}${normalizeLineEndings(content)}`, "utf8")
    .digest("hex");
}

export function resolveMindDocumentTarget(
  dataDir: string,
  docId: string,
): ResolvedMindDocumentTarget {
  if (docId === "SOUL.md") {
    return {
      id: "SOUL.md",
      kind: "soul",
      title: "SOUL.md",
      filePath: getSoulPath(dataDir),
    };
  }
  if (docId === "MEMORY.md") {
    return {
      id: "MEMORY.md",
      kind: "memory",
      title: "MEMORY.md",
      filePath: getMemoryPath(dataDir),
    };
  }
  const match = TOPIC_DOC_ID_RE.exec(docId);
  const slug = match?.[1];
  if (slug && isValidTopicSlug(slug)) {
    return {
      id: `topics/${slug}.md`,
      kind: "topic",
      title: slug,
      slug,
      filePath: getTopicPath(dataDir, slug),
    };
  }
  throw new Error("不允许访问该文档路径，仅支持 SOUL.md、MEMORY.md 与 topics/<slug>.md。");
}

async function readManagedDocumentFile(
  dataDir: string,
  filePath: string,
): Promise<{
  readonly exists: boolean;
  readonly rawContent: string;
  readonly content: string;
}> {
  await assertSafeManagedPath(dataDir, filePath);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const st = await handle.stat();
    if (!st.isFile()) {
      throw new Error("目标路径不是普通文件，已拒绝读取。");
    }
    const raw = await handle.readFile("utf8");
    return { exists: true, rawContent: raw, content: normalizeLineEndings(raw) };
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error as NodeJS.ErrnoException).code === "ENOENT"
    ) {
      return { exists: false, rawContent: "", content: "" };
    }
    throw error;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function buildDocumentContent(params: {
  readonly target: ResolvedMindDocumentTarget;
  readonly exists: boolean;
  readonly content: string;
  readonly budgets: MindBudgets;
  readonly maxSoulChars: number;
  readonly fallbackDate: string;
  readonly topicParsed?: ParsedTopicFile;
}): MindDocumentContent {
  const { target, exists, content, budgets, maxSoulChars, fallbackDate } = params;
  const bytes = Buffer.byteLength(content, "utf8");
  const lines = countContentLines(content);
  const chars = unicodeLength(content);
  const version = computeMindDocumentVersion(content, exists);

  let summary = "";
  let maxChars = maxSoulChars;
  let maxLines: number | undefined;

  if (target.kind === "soul") {
    maxChars = maxSoulChars;
    summary =
      exists && content.trim().length > 0 ? extractFirstMeaningfulLine(content) : "未编写人格设定";
  } else if (target.kind === "memory") {
    maxChars = budgets.maxMemoryChars;
    maxLines = budgets.maxMemoryLines;
    const parsed = parseMemoryMarkdown(content);
    let entryCount = 0;
    for (const entries of parsed.sections.values()) {
      entryCount += entries.length;
    }
    summary =
      entryCount > 0
        ? `${entryCount} 条记忆 · ${parsed.lineCount}/${budgets.maxMemoryLines} 行`
        : exists
          ? `0 条记忆 · ${parsed.lineCount}/${budgets.maxMemoryLines} 行`
          : "尚未写入长期记忆";
  } else {
    maxChars = budgets.maxTopicChars;
    const parsedTopic =
      params.topicParsed ?? parseTopicMarkdown(target.slug ?? target.title, content, fallbackDate);
    let entryCount = 0;
    for (const section of parsedTopic.sections) {
      entryCount += section.entries.length;
    }
    const briefText =
      parsedTopic.summary.trim().length > 0
        ? parsedTopic.summary.trim()
        : parsedTopic.title !== parsedTopic.slug
          ? parsedTopic.title
          : extractFirstMeaningfulLine(content);
    summary =
      entryCount > 0
        ? sanitizeSummaryLine(briefText ? `${entryCount} 条 · ${briefText}` : `${entryCount} 条记录`)
        : exists && briefText.length > 0
          ? sanitizeSummaryLine(briefText)
          : "空白专题";
  }

  return {
    id: target.id,
    kind: target.kind,
    title: target.title,
    exists,
    bytes,
    lines,
    chars,
    summary,
    version,
    maxChars,
    ...(maxLines !== undefined ? { maxLines } : {}),
    content,
  };
}

function toSummary(doc: MindDocumentContent): MindDocumentSummary {
  return {
    id: doc.id,
    kind: doc.kind,
    title: doc.title,
    exists: doc.exists,
    bytes: doc.bytes,
    lines: doc.lines,
    chars: doc.chars,
    summary: doc.summary,
    version: doc.version,
    maxChars: doc.maxChars,
    ...(doc.maxLines !== undefined ? { maxLines: doc.maxLines } : {}),
  };
}

export async function listMindDocuments(
  dataDir: string,
  budgets: MindBudgets,
  maxSoulChars = DEFAULT_MAX_SOUL_CHARS,
  now: () => Date = () => new Date(),
): Promise<readonly MindDocumentSummary[]> {
  await ensureMindLayout(dataDir);
  const fallbackDate = formatIsoDate(now());

  const soulTarget = resolveMindDocumentTarget(dataDir, "SOUL.md");
  const memoryTarget = resolveMindDocumentTarget(dataDir, "MEMORY.md");
  const [soulFile, memoryFile, topics] = await Promise.all([
    readManagedDocumentFile(dataDir, soulTarget.filePath),
    readManagedDocumentFile(dataDir, memoryTarget.filePath),
    listAllTopics(dataDir, fallbackDate),
  ]);

  const results: MindDocumentSummary[] = [
    toSummary(
      buildDocumentContent({
        target: soulTarget,
        exists: soulFile.exists,
        content: soulFile.content,
        budgets,
        maxSoulChars,
        fallbackDate,
      }),
    ),
    toSummary(
      buildDocumentContent({
        target: memoryTarget,
        exists: memoryFile.exists,
        content: memoryFile.content,
        budgets,
        maxSoulChars,
        fallbackDate,
      }),
    ),
  ];

  for (const topic of topics) {
    const topicTarget = resolveMindDocumentTarget(dataDir, `topics/${topic.slug}.md`);
    results.push(
      toSummary(
        buildDocumentContent({
          target: topicTarget,
          exists: true,
          content: normalizeLineEndings(topic.rawText),
          budgets,
          maxSoulChars,
          fallbackDate,
          topicParsed: topic,
        }),
      ),
    );
  }

  return results;
}

export async function readMindDocument(
  dataDir: string,
  budgets: MindBudgets,
  docId: string,
  maxSoulChars = DEFAULT_MAX_SOUL_CHARS,
  now: () => Date = () => new Date(),
): Promise<MindDocumentContent> {
  await ensureMindLayout(dataDir);
  const fallbackDate = formatIsoDate(now());
  const target = resolveMindDocumentTarget(dataDir, docId);
  const file = await readManagedDocumentFile(dataDir, target.filePath);
  return buildDocumentContent({
    target,
    exists: file.exists,
    content: file.content,
    budgets,
    maxSoulChars,
    fallbackDate,
  });
}

export async function saveMindDocument(
  params: SaveMindDocumentParams,
): Promise<MindDocumentSaveResult> {
  const { dataDir, budgets, docId, expectedVersion } = params;
  const maxSoulChars = params.maxSoulChars ?? DEFAULT_MAX_SOUL_CHARS;
  const now = params.now ?? (() => new Date());
  const target = resolveMindDocumentTarget(dataDir, docId);
  const normalized = normalizeLineEndings(params.content);

  if (hasForbiddenControlChars(normalized)) {
    throw new Error("文档内容包含不允许的控制字符，已拒绝保存。");
  }

  const lock = new MindFileLock(dataDir, params.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS);
  return lock.withLock(async () => {
    const fallbackDate = formatIsoDate(now());
    const current = await readManagedDocumentFile(dataDir, target.filePath);
    const currentVersion = computeMindDocumentVersion(current.content, current.exists);
    if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
      throw new Error("文档已被外部或后台记忆整理更新，请重新打开后再保存。");
    }
    await ensureMindLayout(dataDir);

    if (target.kind === "soul") {
      const charCount = unicodeLength(normalized);
      if (charCount > maxSoulChars) {
        throw new Error(`SOUL.md 超出字符上限（当前 ${charCount}，上限 ${maxSoulChars}）。`);
      }
      const changed = !current.exists || normalized !== current.content;
      if (changed) {
        await writeFileAtomic(dataDir, target.filePath, normalized);
      }
      return {
        document: buildDocumentContent({
          target,
          exists: true,
          content: normalized,
          budgets,
          maxSoulChars,
          fallbackDate,
        }),
        changed,
        memoryIndexSynced: false,
      };
    }

    if (target.kind === "memory") {
      if (hasUnclosedMarkdownFence(normalized)) {
        throw new Error("MEMORY.md 包含未闭合的代码块围栏，请先补全闭合围栏后再保存。");
      }
      const topics = await listAllTopics(dataDir, fallbackDate);
      const outlines = topics.map((t) => buildTopicOutline(t, budgets.maxTopicChars));
      const syncedRaw = normalizeLineEndings(
        replaceTopicsSectionInMemoryRaw(normalized, outlines),
      );
      const parsed = parseMemoryMarkdown(syncedRaw);
      if (parsed.lineCount > budgets.maxMemoryLines) {
        throw new Error(
          `MEMORY.md 超出行数预算（当前 ${parsed.lineCount} 行，上限 ${budgets.maxMemoryLines} 行）。`,
        );
      }
      if (parsed.charCount > budgets.maxMemoryChars) {
        throw new Error(
          `MEMORY.md 超出字符预算（当前 ${parsed.charCount} 字，上限 ${budgets.maxMemoryChars} 字）。`,
        );
      }
      const changed = !current.exists || syncedRaw !== current.content;
      if (changed) {
        await writeFileAtomic(dataDir, target.filePath, syncedRaw);
      }
      return {
        document: buildDocumentContent({
          target,
          exists: true,
          content: syncedRaw,
          budgets,
          maxSoulChars,
          fallbackDate,
        }),
        changed,
        memoryIndexSynced: syncedRaw !== normalized,
      };
    }

    const slug = target.slug ?? target.title;
    if (normalized.trim().length === 0) {
      throw new Error("专题文档内容不能为空。");
    }
    const topicChars = unicodeLength(normalized);
    if (topicChars > budgets.maxTopicChars) {
      throw new Error(
        `专题 ${slug} 超出字符预算（当前 ${topicChars} 字，上限 ${budgets.maxTopicChars} 字）。`,
      );
    }

    const alias = await findCaseInsensitiveTopicAlias(dataDir, slug);
    if (alias) {
      throw new Error(`专题名与现有文件 "${alias}" 仅大小写不同，已拒绝写入。`);
    }

    const existingTopics = await listAllTopics(dataDir, fallbackDate);
    const alreadyExists = existingTopics.some((t) => t.slug === slug);
    if (!alreadyExists && existingTopics.length >= budgets.maxTopics) {
      throw new Error(`专题数量已达上限（${budgets.maxTopics}），无法创建新专题。`);
    }

    const nextTopic = parseTopicMarkdown(slug, normalized, fallbackDate);
    const nextTopics = [
      ...existingTopics.filter((t) => t.slug !== slug),
      nextTopic,
    ].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
    const nextOutlines = nextTopics.map((t) => buildTopicOutline(t, budgets.maxTopicChars));

    const memoryPath = getMemoryPath(dataDir);
    const memoryFile = await readManagedDocumentFile(dataDir, memoryPath);
    if (hasUnclosedMarkdownFence(memoryFile.content)) {
      throw new Error("当前 MEMORY.md 包含未闭合的代码块围栏，请先修复 MEMORY.md 后再保存专题。");
    }
    const nextMemoryRaw = normalizeLineEndings(
      replaceTopicsSectionInMemoryRaw(memoryFile.content, nextOutlines),
    );
    const memoryIndexSynced = nextMemoryRaw !== memoryFile.content;

    if (memoryIndexSynced) {
      const parsedMemory = parseMemoryMarkdown(nextMemoryRaw);
      if (parsedMemory.lineCount > budgets.maxMemoryLines) {
        throw new Error(
          `同步 MEMORY.md 专题索引后超出行数预算（${parsedMemory.lineCount}/${budgets.maxMemoryLines}），请先精简 MEMORY.md。`,
        );
      }
      if (parsedMemory.charCount > budgets.maxMemoryChars) {
        throw new Error(
          `同步 MEMORY.md 专题索引后超出字符预算（${parsedMemory.charCount}/${budgets.maxMemoryChars}），请先精简 MEMORY.md。`,
        );
      }
    }

    const topicChanged = !current.exists || normalized !== current.content;
    const changed = topicChanged || memoryIndexSynced;
    if (topicChanged) {
      await writeFileAtomic(dataDir, target.filePath, normalized);
    }
    if (memoryIndexSynced) {
      try {
        await writeFileAtomic(dataDir, memoryPath, nextMemoryRaw);
      } catch (memoryError) {
        let rollbackMessage: string | null = null;
        if (topicChanged) {
          try {
            if (current.exists) {
              await writeFileAtomic(dataDir, target.filePath, current.rawContent);
            } else {
              await assertSafeManagedPath(dataDir, target.filePath);
              await unlink(target.filePath);
            }
          } catch (rbErr) {
            rollbackMessage = rbErr instanceof Error ? rbErr.message : String(rbErr);
          }
        }
        if (rollbackMessage !== null) {
          const memMsg = memoryError instanceof Error ? memoryError.message : String(memoryError);
          throw new Error(
            `同步 MEMORY.md 专题索引失败（${memMsg}），且回滚专题文件失败（${rollbackMessage}），请重新打开文档核对磁盘状态。`,
          );
        }
        throw memoryError;
      }
    }

    return {
      document: buildDocumentContent({
        target,
        exists: true,
        content: normalized,
        budgets,
        maxSoulChars,
        fallbackDate,
        topicParsed: nextTopic,
      }),
      changed,
      memoryIndexSynced,
    };
  });
}
