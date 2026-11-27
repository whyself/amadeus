import { randomUUID } from "node:crypto";
import type { Stats } from "node:fs";
import {
  appendFile,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { formatIsoDate } from "../../context/prefix.ts";
import {
  DEFAULT_LOCK_POLL_MS,
  DEFAULT_LOCK_TIMEOUT_MS,
  DEFAULT_MAX_ENTRY_CHARS,
  DEFAULT_MAX_MEMORY_CHARS,
  DEFAULT_MAX_MEMORY_LINES,
  DEFAULT_MAX_TOPIC_CHARS,
  DEFAULT_MAX_TOPICS,
  MEMORY_SECTIONS,
  MindValidationError,
} from "./types.ts";
import type {
  CuratedSearchHit,
  MemorySectionName,
  MindBudgets,
  MindCursor,
  MindEntry,
  MindJournalRecord,
  ParsedMemoryFile,
  ParsedTopicFile,
  TopicOutline,
  TopicSectionBlock,
} from "./types.ts";

const TOPIC_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,48}$/;
const ENTRY_META_RE =
  /\s*\[(\d{4}-\d{2}-\d{2})(?:\s*\|\s*src:\s*([^\]]+))?\]\s*$/;
const ENTRY_SOURCE_ONLY_RE = /\s*\[src:\s*([^\]]+)\]\s*$/;
const WORD_TOKEN_RE = /[\p{L}\p{N}_]/u;
const FENCE_RE = /^(`{3,}|~{3,})/;

function hasControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (
      code <= 0x08 ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      code === 0x7f
    ) {
      return true;
    }
  }
  return false;
}

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function lstatOptional(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT") || isErrnoCode(error, "ENOTDIR")) {
      return null;
    }
    throw error;
  }
}

export class MindLockError extends Error {
  constructor(
    message: string,
    readonly lockPath: string,
  ) {
    super(message);
    this.name = "MindLockError";
  }
}

export function resolveDefaultMindDataDir(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const configured = env["AMADEUS_DATA_DIR"]?.trim();
  if (configured && configured.length > 0) {
    return path.resolve(configured);
  }
  return path.join(os.homedir(), ".amadeus");
}

export function resolveMindBudgets(partial?: Partial<MindBudgets>): MindBudgets {
  return {
    maxMemoryLines: partial?.maxMemoryLines ?? DEFAULT_MAX_MEMORY_LINES,
    maxMemoryChars: partial?.maxMemoryChars ?? DEFAULT_MAX_MEMORY_CHARS,
    maxTopicChars: partial?.maxTopicChars ?? DEFAULT_MAX_TOPIC_CHARS,
    maxTopics: partial?.maxTopics ?? DEFAULT_MAX_TOPICS,
    maxEntryChars: partial?.maxEntryChars ?? DEFAULT_MAX_ENTRY_CHARS,
  };
}

export function unicodeLength(text: string): number {
  let count = 0;
  for (const _ of text) {
    count++;
  }
  return count;
}

export function isValidTopicSlug(slug: string): boolean {
  return TOPIC_SLUG_RE.test(slug);
}

export function isMemorySectionName(name: string): name is MemorySectionName {
  return (MEMORY_SECTIONS as readonly string[]).includes(name);
}

export function stripEntryMetadataSuffix(raw: string): string {
  let text = raw.trim();
  while (true) {
    const next = text
      .replace(ENTRY_META_RE, "")
      .replace(ENTRY_SOURCE_ONLY_RE, "")
      .trim();
    if (next === text) {
      return text;
    }
    text = next;
  }
}

export function sanitizeSingleLineText(raw: string, fieldName: string): string {
  const cleaned = raw.replace(/\r?\n/g, " ").trim();
  if (cleaned.length === 0) {
    throw new Error(`${fieldName} 不能为空。`);
  }
  if (hasControlChar(cleaned)) {
    throw new Error(`${fieldName} 包含非法控制字符。`);
  }
  return cleaned;
}

export function normalizeEntryKey(text: string): string {
  return stripEntryMetadataSuffix(text).replace(/\s+/g, " ").trim().toLowerCase();
}

export function formatEntryLine(text: string, date?: string, source?: string): string {
  const body = stripEntryMetadataSuffix(text);
  if (date && source) {
    return `- ${body} [${date} | src: ${source}]`;
  }
  if (date) {
    return `- ${body} [${date}]`;
  }
  if (source) {
    return `- ${body} [src: ${source}]`;
  }
  return `- ${body}`;
}

export function parseEntryLine(
  rawLine: string,
  section: string,
  lineIndex?: number,
): MindEntry | null {
  if (/^\s/.test(rawLine)) {
    return null;
  }
  const trimmed = rawLine.trim();
  if (!trimmed.startsWith("- ")) {
    return null;
  }
  const rest = trimmed.slice(2).trim();
  if (rest.length === 0) {
    return null;
  }
  const metaMatch = ENTRY_META_RE.exec(rest);
  if (metaMatch) {
    const date = metaMatch[1];
    const source = metaMatch[2]?.trim();
    const text = rest.slice(0, metaMatch.index).trim();
    if (text.length === 0) {
      return null;
    }
    return {
      rawLine: trimmed,
      text,
      ...(date ? { date } : {}),
      ...(source && source.length > 0 ? { source } : {}),
      section,
      ...(lineIndex !== undefined ? { lineIndex } : {}),
    };
  }
  const sourceOnlyMatch = ENTRY_SOURCE_ONLY_RE.exec(rest);
  if (sourceOnlyMatch) {
    const source = sourceOnlyMatch[1]?.trim();
    const text = rest.slice(0, sourceOnlyMatch.index).trim();
    if (text.length === 0) {
      return null;
    }
    return {
      rawLine: trimmed,
      text,
      ...(source && source.length > 0 ? { source } : {}),
      section,
      ...(lineIndex !== undefined ? { lineIndex } : {}),
    };
  }
  return {
    rawLine: trimmed,
    text: rest,
    section,
    ...(lineIndex !== undefined ? { lineIndex } : {}),
  };
}

export function tokenizeZhEn(text: string): string[] {
  const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
  const tokens: string[] = [];
  for (const seg of segmenter.segment(text)) {
    const piece = seg.segment.trim().toLowerCase();
    if (piece.length === 0) continue;
    if (!WORD_TOKEN_RE.test(piece)) continue;
    tokens.push(piece);
  }
  return tokens;
}

function isWithinDirectory(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function updateFenceState(
  trimmedLine: string,
  fence: { char: string; len: number } | null,
): { char: string; len: number } | null {
  const match = FENCE_RE.exec(trimmedLine);
  if (!match?.[1]) {
    return fence;
  }
  const marker = match[1];
  const ch = marker[0] ?? "";
  if (!fence) {
    return { char: ch, len: marker.length };
  }
  if (fence.char === ch && marker.length >= fence.len && trimmedLine.slice(marker.length).trim().length === 0) {
    return null;
  }
  return fence;
}

export async function assertSafeManagedPath(rootDir: string, targetPath: string): Promise<string> {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isWithinDirectory(resolvedRoot, resolvedTarget)) {
    throw new Error(`受管路径越界: "${targetPath}" 不在 "${resolvedRoot}" 之内。`);
  }

  let nearestRoot = resolvedRoot;
  let nearestRootStat = await lstatOptional(nearestRoot);
  while (!nearestRootStat) {
    const parent = path.dirname(nearestRoot);
    if (parent === nearestRoot) break;
    nearestRoot = parent;
    nearestRootStat = await lstatOptional(nearestRoot);
  }

  if (nearestRootStat?.isSymbolicLink()) {
    throw new Error(`拒绝使用符号链接或 junction 作为记忆根目录祖先: "${nearestRoot}"。`);
  }

  const rootAncestors: string[] = [];
  let walk = nearestRoot;
  while (true) {
    rootAncestors.push(walk);
    const parent = path.dirname(walk);
    if (parent === walk) break;
    walk = parent;
  }
  rootAncestors.reverse();
  const resolvedTmpDir = path.resolve(os.tmpdir());
  for (const anc of rootAncestors) {
    const st = await lstatOptional(anc);
    if (st?.isSymbolicLink()) {
      if (!isWithinDirectory(anc, resolvedTmpDir)) {
        throw new Error(`拒绝在符号链接或 junction 下建立记忆根目录: "${anc}"。`);
      }
    }
  }

  let canonicalRoot: string | null = null;
  const exactRootStat = await lstatOptional(resolvedRoot);
  if (exactRootStat) {
    if (exactRootStat.isSymbolicLink()) {
      throw new Error(`拒绝使用符号链接或 junction 作为记忆根目录: "${resolvedRoot}"。`);
    }
    canonicalRoot = await realpath(resolvedRoot);
  }

  const relative = path.relative(resolvedRoot, resolvedTarget);
  if (relative.length === 0) {
    return resolvedTarget;
  }

  const segments = relative.split(path.sep).filter((part) => part.length > 0);
  let cursor = resolvedRoot;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const st = await lstatOptional(cursor);
    if (!st) {
      continue;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`拒绝访问受管目录内的符号链接或 junction: "${cursor}"。`);
    }
    if (canonicalRoot) {
      const realCursor = await realpath(cursor);
      if (!isWithinDirectory(canonicalRoot, realCursor)) {
        throw new Error(`真实路径越出受管根目录: "${cursor}" -> "${realCursor}"。`);
      }
    }
  }

  return resolvedTarget;
}

export function getSoulPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "SOUL.md");
}

export function getMemoryPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), "MEMORY.md");
}

export function getTopicsDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), "topics");
}

export function getTopicPath(dataDir: string, slug: string): string {
  if (!isValidTopicSlug(slug)) {
    throw new Error(`非法专题 slug "${slug}"：仅允许 2~49 位小写字母、数字与连字符。`);
  }
  return path.join(getTopicsDir(dataDir), `${slug}.md`);
}

export function getRuntimeDir(dataDir: string): string {
  return path.join(path.resolve(dataDir), "runtime");
}

export function getCursorPath(dataDir: string): string {
  return path.join(getRuntimeDir(dataDir), "cursor.json");
}

export function getJournalPath(dataDir: string): string {
  return path.join(getRuntimeDir(dataDir), "journal.jsonl");
}

export function getLockPath(dataDir: string): string {
  return path.join(getRuntimeDir(dataDir), "mind.lock");
}

export function getHistoryDbPath(dataDir: string): string {
  return path.join(getRuntimeDir(dataDir), "history.sqlite");
}

export async function writeFileAtomic(
  rootDir: string,
  targetPath: string,
  content: string,
): Promise<void> {
  const safeTarget = await assertSafeManagedPath(rootDir, targetPath);
  const dir = path.dirname(safeTarget);
  await assertSafeManagedPath(rootDir, dir);
  await mkdir(dir, { recursive: true });
  await assertSafeManagedPath(rootDir, dir);

  const tmpPath = path.join(
    dir,
    `.${path.basename(safeTarget)}.tmp.${process.pid}.${randomUUID().slice(0, 8)}`,
  );
  try {
    await writeFile(tmpPath, content, "utf8");
    await rename(tmpPath, safeTarget);
  } catch (error) {
    await unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export async function ensureMindLayout(dataDir: string): Promise<void> {
  const resolvedRoot = path.resolve(dataDir);
  await assertSafeManagedPath(resolvedRoot, resolvedRoot);
  await mkdir(resolvedRoot, { recursive: true });
  await assertSafeManagedPath(resolvedRoot, resolvedRoot);

  const topicsDir = getTopicsDir(resolvedRoot);
  const runtimeDir = getRuntimeDir(resolvedRoot);
  await assertSafeManagedPath(resolvedRoot, topicsDir);
  await assertSafeManagedPath(resolvedRoot, runtimeDir);
  await mkdir(topicsDir, { recursive: true });
  await mkdir(runtimeDir, { recursive: true });
  await assertSafeManagedPath(resolvedRoot, topicsDir);
  await assertSafeManagedPath(resolvedRoot, runtimeDir);

  const soulPath = await assertSafeManagedPath(resolvedRoot, getSoulPath(resolvedRoot));
  try {
    const handle = await open(soulPath, "wx");
    await handle.close();
  } catch (error) {
    if (!isErrnoCode(error, "EEXIST")) {
      throw error;
    }
  }

  const memoryPath = await assertSafeManagedPath(resolvedRoot, getMemoryPath(resolvedRoot));
  const memStat = await lstatOptional(memoryPath);
  if (!memStat) {
    const initial = renderMemoryMarkdown(createEmptyMemorySections(), []);
    let created = false;
    try {
      const handle = await open(memoryPath, "wx");
      created = true;
      try {
        await handle.writeFile(initial, "utf8");
      } finally {
        await handle.close();
      }
    } catch (error) {
      if (created) {
        await unlink(memoryPath).catch(() => undefined);
      }
      if (!isErrnoCode(error, "EEXIST")) {
        throw error;
      }
    }
  }
}

export function createEmptyMemorySections(): Map<MemorySectionName, MindEntry[]> {
  const map = new Map<MemorySectionName, MindEntry[]>();
  for (const name of MEMORY_SECTIONS) {
    map.set(name, []);
  }
  return map;
}

export function parseMemoryMarkdown(raw: string): ParsedMemoryFile {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const sections = createEmptyMemorySections();
  const lines = normalized.split("\n");
  let currentSection: MemorySectionName | null = null;
  let inTopics = false;
  let fence: { char: string; len: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    const nextFence = updateFenceState(trimmed, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      continue;
    }
    if (fence) {
      continue;
    }
    if (trimmed.startsWith("## ")) {
      const heading = trimmed.slice(3).trim();
      if (heading === "Topics") {
        currentSection = null;
        inTopics = true;
      } else if (isMemorySectionName(heading)) {
        currentSection = heading;
        inTopics = false;
      } else {
        currentSection = null;
        inTopics = false;
      }
      continue;
    }
    if (inTopics || !currentSection) {
      continue;
    }
    const entry = parseEntryLine(line, currentSection, i);
    if (entry) {
      sections.get(currentSection)?.push(entry);
    }
  }

  const lineCount = normalized.trim().length === 0 ? 0 : normalized.trimEnd().split("\n").length;
  return {
    sections,
    rawText: normalized,
    lineCount,
    charCount: unicodeLength(normalized),
  };
}

export function renderTopicsIndexLines(topics: readonly TopicOutline[]): string[] {
  const sortedTopics = [...topics].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return sortedTopics.map(
    (topic) =>
      `- [${topic.slug}](topics/${topic.slug}.md) — ${topic.summary || topic.title} (updated: ${topic.updated})`,
  );
}

export function renderMemoryMarkdown(
  sections: ReadonlyMap<MemorySectionName, readonly MindEntry[]>,
  topics: readonly TopicOutline[],
): string {
  const parts: string[] = ["# Memory", ""];
  for (const sectionName of MEMORY_SECTIONS) {
    parts.push(`## ${sectionName}`);
    const entries = sections.get(sectionName) ?? [];
    for (const entry of entries) {
      parts.push(entry.rawLine);
    }
    parts.push("");
  }

  parts.push("## Topics");
  parts.push(...renderTopicsIndexLines(topics));
  parts.push("");
  return parts.join("\n");
}

function findHeadingRangeOutsideFence(
  lines: readonly string[],
  headingName: string,
  startIndex = 0,
): { readonly start: number; readonly end: number } | null {
  let fence: { char: string; len: number } | null = null;
  let foundStart = -1;
  for (let i = startIndex; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    const nextFence = updateFenceState(trimmed, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      continue;
    }
    if (fence) continue;
    if (trimmed.startsWith("# ") || trimmed.startsWith("## ")) {
      if (foundStart >= 0) {
        return { start: foundStart, end: i };
      }
      if (trimmed.startsWith("## ")) {
        const heading = trimmed.slice(3).trim();
        if (heading === headingName) {
          foundStart = i;
        }
      }
    }
  }
  if (foundStart >= 0) {
    return { start: foundStart, end: lines.length };
  }
  return null;
}

export function replaceTopicsSectionInMemoryRaw(
  raw: string,
  topics: readonly TopicOutline[],
): string {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const topicLines = renderTopicsIndexLines(topics);
  const range = findHeadingRangeOutsideFence(lines, "Topics", 0);

  if (!range) {
    const base = normalized.trimEnd();
    const prefix = base.length > 0 ? `${base}\n\n` : "# Memory\n\n";
    return `${prefix}## Topics\n${topicLines.length > 0 ? `${topicLines.join("\n")}\n` : ""}`;
  }

  const before = lines.slice(0, range.start);
  const after = lines.slice(range.end);
  const replacement: string[] = ["## Topics", ...topicLines];
  if (after.length > 0) {
    replacement.push("");
  }
  const combined = [...before, ...replacement, ...after].join("\n").replace(/\n+$/, "\n");
  return combined;
}

export function hasContinuationLineAfter(lines: readonly string[], lineIndex: number): boolean {
  const next = lines[lineIndex + 1];
  if (next === undefined) return false;
  if (next.trim().length === 0) return false;
  if (/^\s+/.test(next)) return true;
  if (!next.startsWith("- ") && !next.startsWith("## ") && !next.startsWith("# ") && !FENCE_RE.test(next.trim())) {
    return true;
  }
  return false;
}

export function insertLineIntoSectionRaw(
  raw: string,
  sectionHeading: string,
  newLine: string,
  startIndex = 0,
): string {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const range = findHeadingRangeOutsideFence(lines, sectionHeading, startIndex);

  if (!range) {
    const base = normalized.trimEnd();
    const prefix = base.length > 0 ? `${base}\n\n` : "";
    return `${prefix}## ${sectionHeading}\n${newLine}\n`;
  }

  let insertAt = range.end;
  while (insertAt > range.start + 1 && (lines[insertAt - 1] ?? "").trim().length === 0) {
    insertAt--;
  }
  lines.splice(insertAt, 0, newLine);
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

export function replaceLineInRaw(
  raw: string,
  lineIndex: number,
  expectedRawLine: string,
  nextLine: string,
  targetLabel: string,
): string {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const current = lines[lineIndex];
  if (current === undefined || current.trim() !== expectedRawLine) {
    throw new Error(`目标 ${targetLabel} 原文行已变化，无法安全就地修改。`);
  }
  if (hasContinuationLineAfter(lines, lineIndex)) {
    throw new MindValidationError(
      `目标 ${targetLabel} 匹配条目包含手工续行，为防止丢失人工内容已拒绝自动修改。`,
    );
  }
  lines[lineIndex] = nextLine;
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

export function removeLineInRaw(
  raw: string,
  lineIndex: number,
  expectedRawLine: string,
  targetLabel: string,
): string {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const current = lines[lineIndex];
  if (current === undefined || current.trim() !== expectedRawLine) {
    throw new Error(`目标 ${targetLabel} 原文行已变化，无法安全就地删除。`);
  }
  if (hasContinuationLineAfter(lines, lineIndex)) {
    throw new MindValidationError(
      `目标 ${targetLabel} 匹配条目包含手工续行，为防止丢失人工内容已拒绝自动删除。`,
    );
  }
  lines.splice(lineIndex, 1);
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

function findFrontmatterEndLine(lines: readonly string[]): number {
  if (lines[0]?.trim() !== "---") return -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i]?.trim() === "---") {
      return i;
    }
  }
  return -1;
}

export function updateTopicFrontmatterUpdated(raw: string, updatedDate: string): string {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const fmEnd = findFrontmatterEndLine(lines);
  if (fmEnd === -1) {
    return normalized;
  }
  for (let i = 1; i < fmEnd; i++) {
    if (/^updated\s*:/i.test(lines[i] ?? "")) {
      lines[i] = `updated: ${updatedDate}`;
      return `${lines.join("\n").replace(/\n+$/, "")}\n`;
    }
  }
  lines.splice(fmEnd, 0, `updated: ${updatedDate}`);
  return `${lines.join("\n").replace(/\n+$/, "")}\n`;
}

export function hasRemainingTopicUserContent(raw: string): boolean {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  const fmEnd = findFrontmatterEndLine(lines);
  if (fmEnd > 0) {
    for (let i = 1; i < fmEnd; i++) {
      const line = lines[i] ?? "";
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      if (/^\s/.test(line)) {
        return true;
      }
      const match = /^([a-zA-Z0-9_-]+)\s*:/.exec(line);
      const key = match?.[1]?.toLowerCase();
      if (key !== "title" && key !== "summary" && key !== "updated") {
        return true;
      }
    }
  }

  const bodyStart = fmEnd >= 0 ? fmEnd + 1 : 0;
  let fence: { char: string; len: number } | null = null;
  let headingCount = 0;
  for (let i = bodyStart; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed.length === 0) continue;
    const nextFence = updateFenceState(trimmed, fence);
    if (nextFence !== fence) {
      return true;
    }
    if (fence) {
      return true;
    }
    if (trimmed.startsWith("## ")) {
      headingCount++;
      if (headingCount > 1) {
        return true;
      }
      continue;
    }
    return true;
  }
  return false;
}

function stripOptionalQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseTopicMarkdown(slug: string, raw: string, fallbackDate: string): ParsedTopicFile {
  const normalized = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  let title = slug;
  let summary = "";
  let updated = fallbackDate;
  const fmEnd = findFrontmatterEndLine(lines);
  const bodyStart = fmEnd >= 0 ? fmEnd + 1 : 0;

  if (fmEnd > 0) {
    for (let i = 1; i < fmEnd; i++) {
      const trimmed = (lines[i] ?? "").trim();
      const match = /^([a-zA-Z0-9_-]+)\s*:\s*(.*)$/.exec(trimmed);
      if (!match) continue;
      const key = match[1]?.toLowerCase();
      const val = stripOptionalQuotes(match[2] ?? "");
      if (key === "title" && val.length > 0) title = val;
      if (key === "summary") summary = val;
      if (key === "updated" && /^\d{4}-\d{2}-\d{2}$/.test(val)) updated = val;
    }
  }

  const sectionOrder: string[] = [];
  const sectionMap = new Map<string, MindEntry[]>();
  let currentHeading = "记录";
  let fence: { char: string; len: number } | null = null;

  const ensureSection = (heading: string): MindEntry[] => {
    let list = sectionMap.get(heading);
    if (!list) {
      list = [];
      sectionMap.set(heading, list);
      sectionOrder.push(heading);
    }
    return list;
  };

  for (let i = bodyStart; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    const nextFence = updateFenceState(trimmed, fence);
    if (nextFence !== fence) {
      fence = nextFence;
      continue;
    }
    if (fence) {
      continue;
    }
    if (trimmed.startsWith("## ")) {
      const heading = trimmed.slice(3).trim();
      if (heading.length > 0) {
        currentHeading = heading;
        ensureSection(currentHeading);
      }
      continue;
    }
    const entry = parseEntryLine(line, currentHeading, i);
    if (entry) {
      ensureSection(currentHeading).push(entry);
    }
  }

  const sections: TopicSectionBlock[] = sectionOrder.map((heading) => ({
    heading,
    entries: sectionMap.get(heading) ?? [],
  }));

  return {
    slug,
    title,
    summary,
    updated,
    sections,
    rawText: normalized,
    charCount: unicodeLength(normalized),
  };
}

export function renderTopicMarkdown(topic: {
  readonly title: string;
  readonly summary: string;
  readonly updated: string;
  readonly sections: readonly TopicSectionBlock[];
}): string {
  const parts: string[] = [
    "---",
    `title: ${topic.title}`,
    `summary: ${topic.summary}`,
    `updated: ${topic.updated}`,
    "---",
    "",
  ];
  for (const section of topic.sections) {
    if (section.entries.length === 0) continue;
    parts.push(`## ${section.heading}`);
    for (const entry of section.entries) {
      parts.push(entry.rawLine);
    }
    parts.push("");
  }
  return parts.join("\n");
}

export function buildTopicOutline(topic: ParsedTopicFile, maxChars: number): TopicOutline {
  return {
    slug: topic.slug,
    title: topic.title,
    summary: topic.summary,
    updated: topic.updated,
    sections: topic.sections.map((s) => s.heading),
    charCount: topic.charCount,
    maxChars,
  };
}

export async function readSoulText(dataDir: string): Promise<{ readonly exists: boolean; readonly text: string }> {
  const soulPath = await assertSafeManagedPath(dataDir, getSoulPath(dataDir));
  const st = await lstatOptional(soulPath);
  if (!st) {
    return { exists: false, text: "" };
  }
  const text = await readFile(soulPath, "utf8");
  return { exists: true, text };
}

export async function readMemoryFile(dataDir: string): Promise<ParsedMemoryFile> {
  const memoryPath = await assertSafeManagedPath(dataDir, getMemoryPath(dataDir));
  const st = await lstatOptional(memoryPath);
  if (!st) {
    const empty = renderMemoryMarkdown(createEmptyMemorySections(), []);
    return parseMemoryMarkdown(empty);
  }
  const raw = await readFile(memoryPath, "utf8");
  return parseMemoryMarkdown(raw);
}

export async function readTopicFile(
  dataDir: string,
  slug: string,
  fallbackDate: string,
): Promise<ParsedTopicFile | null> {
  const topicPath = await assertSafeManagedPath(dataDir, getTopicPath(dataDir, slug));
  const st = await lstatOptional(topicPath);
  if (!st) {
    return null;
  }
  const raw = await readFile(topicPath, "utf8");
  return parseTopicMarkdown(slug, raw, fallbackDate);
}

export async function findCaseInsensitiveTopicAlias(
  dataDir: string,
  slug: string,
): Promise<string | null> {
  const topicsDir = await assertSafeManagedPath(dataDir, getTopicsDir(dataDir));
  const st = await lstatOptional(topicsDir);
  if (!st) {
    return null;
  }
  const expectedName = `${slug}.md`;
  const expectedLower = expectedName.toLowerCase();
  const entries = await readdir(topicsDir);
  for (const name of entries) {
    if (name !== expectedName && name.toLowerCase() === expectedLower) {
      return name;
    }
  }
  return null;
}

export async function listAllTopics(
  dataDir: string,
  fallbackDate: string,
): Promise<ParsedTopicFile[]> {
  const topicsDir = await assertSafeManagedPath(dataDir, getTopicsDir(dataDir));
  const st = await lstatOptional(topicsDir);
  if (!st) {
    return [];
  }
  const entries = await readdir(topicsDir, { withFileTypes: true });
  const results: ParsedTopicFile[] = [];
  for (const dirent of entries) {
    if (!dirent.isFile() || !dirent.name.endsWith(".md")) continue;
    const slug = dirent.name.slice(0, -3);
    if (!isValidTopicSlug(slug)) continue;
    const topicPath = await assertSafeManagedPath(dataDir, path.join(topicsDir, dirent.name));
    const raw = await readFile(topicPath, "utf8");
    results.push(parseTopicMarkdown(slug, raw, fallbackDate));
  }
  results.sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  return results;
}

export async function searchCuratedMemory(
  dataDir: string,
  query: string,
  fallbackDate: string,
  limit = 12,
): Promise<CuratedSearchHit[]> {
  const queryTokens = [...new Set(tokenizeZhEn(query))];
  if (queryTokens.length === 0) {
    return [];
  }
  const normalizedQuery = query.trim().toLowerCase();
  const memory = await readMemoryFile(dataDir);
  const topics = await listAllTopics(dataDir, fallbackDate);
  const hits: CuratedSearchHit[] = [];

  const scoreCandidate = (
    target: string,
    title: string,
    section: string,
    entry: MindEntry,
  ): void => {
    const haystack = `${title} ${section} ${entry.text}`.toLowerCase();
    const hayTokens = new Set(tokenizeZhEn(haystack));
    let matchedTokens = 0;
    for (const token of queryTokens) {
      if (hayTokens.has(token) || haystack.includes(token)) {
        matchedTokens++;
      }
    }
    if (matchedTokens === 0) return;
    const fullMatchBonus = matchedTokens === queryTokens.length ? 3 : 0;
    const exactPhraseBonus =
      normalizedQuery.length >= 2 && entry.text.toLowerCase().includes(normalizedQuery) ? 2 : 0;
    const score = matchedTokens + fullMatchBonus + exactPhraseBonus;
    hits.push({ target, title, section, entry, score });
  };

  for (const [sectionName, entries] of memory.sections) {
    for (const entry of entries) {
      scoreCandidate("MEMORY", "Memory", sectionName, entry);
    }
  }
  for (const topic of topics) {
    for (const section of topic.sections) {
      for (const entry of section.entries) {
        scoreCandidate(`topic:${topic.slug}`, topic.title, section.heading, entry);
      }
    }
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const dateA = a.entry.date ?? "";
    const dateB = b.entry.date ?? "";
    if (dateB !== dateA) return dateB > dateA ? 1 : -1;
    return a.target.localeCompare(b.target);
  });

  const clampedLimit = Math.max(1, Math.min(50, Math.floor(limit)));
  return hits.slice(0, clampedLimit);
}

export async function readCursor(dataDir: string): Promise<MindCursor | null> {
  const cursorPath = await assertSafeManagedPath(dataDir, getCursorPath(dataDir));
  const st = await lstatOptional(cursorPath);
  if (!st) {
    return null;
  }
  const raw = await readFile(cursorPath, "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`损坏的游标文件: "${cursorPath}"。`);
  }
  const rec = parsed as Record<string, unknown>;
  const segment = rec["segment"];
  const lastSeq = rec["lastSeq"];
  if (
    typeof segment !== "number" ||
    !Number.isInteger(segment) ||
    segment < 1 ||
    typeof lastSeq !== "number" ||
    !Number.isInteger(lastSeq) ||
    lastSeq < 0
  ) {
    throw new Error(`游标文件字段非法: "${cursorPath}"。`);
  }
  return { version: 1, segment, lastSeq };
}

export async function writeCursorAtomic(dataDir: string, cursor: MindCursor): Promise<void> {
  await writeFileAtomic(dataDir, getCursorPath(dataDir), `${JSON.stringify(cursor, null, 2)}\n`);
}

export async function appendJournalRecords(
  dataDir: string,
  records: readonly MindJournalRecord[],
): Promise<void> {
  if (records.length === 0) return;
  const journalPath = await assertSafeManagedPath(dataDir, getJournalPath(dataDir));
  await assertSafeManagedPath(dataDir, path.dirname(journalPath));
  await mkdir(path.dirname(journalPath), { recursive: true });
  const lines = records.map((r) => JSON.stringify(r)).join("\n") + "\n";
  await appendFile(journalPath, lines, "utf8");
}

export class MindFileLock {
  private readonly lockPath: string;

  constructor(
    private readonly dataDir: string,
    private readonly timeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  ) {
    this.lockPath = getLockPath(dataDir);
  }

  async withLock<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const token = randomUUID();
    const safeLockPath = await assertSafeManagedPath(this.dataDir, this.lockPath);
    await assertSafeManagedPath(this.dataDir, path.dirname(safeLockPath));
    await mkdir(path.dirname(safeLockPath), { recursive: true });

    const deadline = Date.now() + this.timeoutMs;
    const payload = JSON.stringify({
      pid: process.pid,
      token,
      acquiredAt: new Date().toISOString(),
    });

    while (true) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      try {
        const handle = await open(safeLockPath, "wx");
        try {
          await handle.writeFile(payload, "utf8");
        } catch (writeError) {
          await handle.close().catch(() => undefined);
          await unlink(safeLockPath).catch(() => undefined);
          throw writeError;
        }
        await handle.close();
        break;
      } catch (error) {
        if (!isErrnoCode(error, "EEXIST")) {
          throw error;
        }
        if (Date.now() >= deadline) {
          let holder = "unknown";
          try {
            holder = (await readFile(safeLockPath, "utf8")).trim();
          } catch {
            void 0;
          }
          throw new MindLockError(
            `获取记忆文件锁超时 (${this.timeoutMs}ms): "${safeLockPath}"，当前持有者=${holder}；若确认无活跃进程可手动清理残锁。`,
            safeLockPath,
          );
        }
        await new Promise((resolve) => setTimeout(resolve, DEFAULT_LOCK_POLL_MS));
      }
    }

    try {
      return await fn();
    } finally {
      try {
        const raw = await readFile(safeLockPath, "utf8");
        const parsed: unknown = JSON.parse(raw);
        if (
          typeof parsed === "object" &&
          parsed !== null &&
          !Array.isArray(parsed) &&
          (parsed as Record<string, unknown>)["token"] === token
        ) {
          await unlink(safeLockPath);
        }
      } catch {
        void 0;
      }
    }
  }
}

export async function reconcileTopicsIndex(
  dataDir: string,
  budgets: MindBudgets,
  now: () => Date,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
): Promise<boolean> {
  const lock = new MindFileLock(dataDir, lockTimeoutMs);
  return lock.withLock(async () => {
    const fallbackDate = formatIsoDate(now());
    const memory = await readMemoryFile(dataDir);
    const topics = await listAllTopics(dataDir, fallbackDate);
    const outlines = topics.map((t) => buildTopicOutline(t, budgets.maxTopicChars));
    const expected = replaceTopicsSectionInMemoryRaw(memory.rawText, outlines);
    if (expected === memory.rawText) {
      return false;
    }
    await writeFileAtomic(dataDir, getMemoryPath(dataDir), expected);
    return true;
  });
}
