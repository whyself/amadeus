import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { lstat, mkdtemp, open, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  HerdrChatMessage,
  HerdrChatToolCall,
  HerdrChatView,
  HerdrCoreBackend,
  HerdrTerminalInfo,
  HerdrTranscriptRootsConfig,
} from "./types.ts";

export type SupportedTranscriptAgent = "claude-code" | "codex" | "antigravity";

const MAX_TRANSCRIPT_READ_BYTES = 16 * 1024 * 1024;
const REMOTE_CHUNK_READ_BYTES = 4 * 1024 * 1024;
const MAX_SUMMARIES_DB_BYTES = 32 * 1024 * 1024;
const MAX_MESSAGE_TEXT_CHARS = 12_000;
const MAX_THINKING_CHARS = 8_000;
const MAX_TOOL_SUMMARY_CHARS = 800;
const MAX_ATTACHMENT_LABELS = 12;
const MAX_ATTACHMENT_LABEL_CHARS = 80;
const MATCH_TIME_WINDOW_MS = 10 * 60 * 1_000;
const ACTIVE_CLOCK_SKEW_MS = 30_000;
const AMBIGUITY_MARGIN_MS = 15_000;
const MAX_SCAN_FILES_PER_ROOT = 400;
const INITIAL_HEAD_SCAN_BYTES = 32 * 1024;
const MAX_HEAD_SCAN_BYTES = 512 * 1024;

interface CandidateTranscript {
  readonly agent: SupportedTranscriptAgent;
  readonly filePath: string;
  readonly fileIdentity: string;
  readonly remoteRootIndex?: number;
  readonly remoteRelPath?: string;
  readonly sessionId: string;
  readonly cwd?: string;
  readonly workspacePaths?: readonly string[];
  readonly isSubagent?: boolean;
  readonly hasNonSubagentEvidence?: boolean;
  readonly hasValidSessionMeta?: boolean;
  readonly startedMs: number;
  readonly mtimeMs: number;
}

interface CachedTranscriptBinding {
  readonly machine: string;
  readonly terminalInstanceId: string;
  readonly foregroundKey: string;
  readonly agent: SupportedTranscriptAgent;
  readonly filePath: string;
  readonly fileIdentity: string;
  readonly remoteRootIndex?: number;
  readonly remoteRelPath?: string;
  readonly sessionId: string;
  lastFileSize: number;
  lastContentHash: string;
  truncationEpoch: number;
  fileGeneration: string;
}

interface AntigravitySummaryRow {
  readonly workspacePaths: readonly string[];
  readonly isSubagent: boolean;
  readonly hasNonSubagentEvidence: boolean;
}

interface ScannedFileEntry {
  readonly path: string;
  readonly fileIdentity: string;
  readonly mtimeMs: number;
  readonly birthtimeMs: number;
}

interface ScannedFilesResult {
  readonly files: readonly ScannedFileEntry[];
  readonly truncated: boolean;
}

interface BoundedTranscriptReadResult {
  readonly text: string;
  readonly rawBytes: Uint8Array;
  readonly size: number;
  readonly fileIdentity: string;
  readonly headHash: string;
}

interface MutableToolCall {
  id?: string;
  name: string;
  summary?: string;
  resultSummary?: string;
  isError?: boolean;
}

interface MutableChatMessage {
  readonly id: string;
  readonly role: "user" | "assistant" | "system";
  textParts: string[];
  attachmentLabels: string[];
  thinkingParts: string[];
  toolCalls: MutableToolCall[];
  timestampMs: number;
  readonly groupKey?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePathKey(raw: string): string {
  const normalized = path.resolve(raw).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function normalizePosixPathKey(raw: string): string {
  const trimmed = raw.trim().replaceAll("\\", "/");
  if (trimmed.length === 0) return "";
  const normalized = path.posix.normalize(trimmed);
  if (normalized === "/") return "/";
  return normalized.replace(/\/+$/, "");
}

function normalizePathKeyForMachine(raw: string, machine: string): string {
  if (machine !== "local") {
    return normalizePosixPathKey(raw);
  }
  return normalizePathKey(raw);
}

function formatStatIdentity(st: {
  readonly dev: number;
  readonly ino: number;
  readonly birthtimeMs?: number;
}): string {
  const dev = Number.isFinite(st.dev) ? st.dev : 0;
  const ino = Number.isFinite(st.ino) ? st.ino : 0;
  if (ino !== 0) {
    return `${dev}:${ino}`;
  }
  const birth = st.birthtimeMs && Number.isFinite(st.birthtimeMs) ? Math.floor(st.birthtimeMs) : 0;
  return `${dev}:0:${birth}`;
}

function sanitizeDisplayText(raw: string, maxChars: number): string {
  let out = "";
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (
      (code >= 0x00 && code <= 0x08) ||
      code === 0x0b ||
      code === 0x0c ||
      (code >= 0x0e && code <= 0x1f) ||
      (code >= 0x7f && code <= 0x9f)
    ) {
      continue;
    }
    out += raw[i];
  }
  const trimmed = out.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 16)}\n...[truncated]`;
}

function sanitizeSingleLineLabel(raw: string, maxChars = MAX_ATTACHMENT_LABEL_CHARS): string {
  const cleaned = sanitizeDisplayText(raw, maxChars * 2)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1))}…`;
}

function pushAttachmentLabel(target: string[], raw: string): void {
  if (target.length >= MAX_ATTACHMENT_LABELS) return;
  const label = sanitizeSingleLineLabel(raw);
  if (label.length === 0) return;
  if (!target.includes(label)) {
    target.push(label);
  }
}

function formatAttachmentNameFromPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/^["'`]|["'`]$/g, "");
  if (trimmed.length === 0) return "";
  const normalized = trimmed.replaceAll("\\", "/");
  const segments = normalized.split("/").filter(Boolean);
  return segments[segments.length - 1] ?? trimmed;
}

function stripTaggedBlocks(raw: string, tags: readonly string[]): string {
  let out = raw;
  for (const tag of tags) {
    const re = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}>`, "gi");
    out = out.replace(re, "");
  }
  return out;
}

function unwrapTagContent(raw: string, re: RegExp): string | null {
  let match: RegExpExecArray | null = null;
  let last: string | null = null;
  re.lastIndex = 0;
  while ((match = re.exec(raw)) !== null) {
    if (match[1] !== undefined) {
      last = match[1];
    }
  }
  return last;
}

function extractAntigravityAttachmentLabels(
  parsed: Record<string, unknown>,
  rawContent: string,
): string[] {
  const labels: string[] = [];
  let imageCounter = 0;

  const collectFromArray = (items: unknown, fallbackPrefix: string): void => {
    if (!Array.isArray(items)) return;
    for (const entry of items) {
      if (typeof entry === "string") {
        const name = formatAttachmentNameFromPath(entry);
        pushAttachmentLabel(labels, name || `${fallbackPrefix} ${++imageCounter}`);
      } else if (isPlainRecord(entry)) {
        const nameCandidate =
          (typeof entry["name"] === "string" && entry["name"]) ||
          (typeof entry["filename"] === "string" && entry["filename"]) ||
          (typeof entry["title"] === "string" && entry["title"]) ||
          (typeof entry["path"] === "string" && formatAttachmentNameFromPath(entry["path"])) ||
          (typeof entry["uri"] === "string" && formatAttachmentNameFromPath(entry["uri"])) ||
          "";
        if (nameCandidate) {
          pushAttachmentLabel(labels, nameCandidate);
        } else {
          const mediaType =
            typeof entry["mime_type"] === "string"
              ? entry["mime_type"]
              : typeof entry["media_type"] === "string"
                ? entry["media_type"]
                : "";
          const prefix = mediaType.startsWith("image/") ? "图片" : fallbackPrefix;
          pushAttachmentLabel(labels, `${prefix} ${++imageCounter}`);
        }
      }
    }
  };

  collectFromArray(parsed["attachments"], "附件");
  collectFromArray(parsed["files"], "文件");
  collectFromArray(parsed["images"], "图片");
  collectFromArray(parsed["media"], "媒体");

  const metaBlocks = rawContent.match(/<ADDITIONAL_METADATA\b[^>]*>[\s\S]*?<\/ADDITIONAL_METADATA>/gi) ?? [];
  for (const block of metaBlocks) {
    const fileRefMatches = block.matchAll(
      /(?:attached[_\s-]*(?:image|file)|image[_\s-]*path|file[_\s-]*path)\s*[:=]\s*([^\r\n<>"']+)/gi,
    );
    for (const m of fileRefMatches) {
      if (m[1]) {
        const name = formatAttachmentNameFromPath(m[1]);
        if (name) pushAttachmentLabel(labels, name);
      }
    }
  }

  const inlineImageTags = rawContent.matchAll(/<image\b[^>]*?(?:name|path|src)=["']([^"']+)["'][^>]*>/gi);
  for (const m of inlineImageTags) {
    if (m[1]) {
      const name = formatAttachmentNameFromPath(m[1]);
      if (name) pushAttachmentLabel(labels, name);
    }
  }

  return labels;
}

function cleanAntigravityUserText(raw: string): string {
  let body = raw;
  const upper = unwrapTagContent(body, /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g);
  if (upper !== null) body = upper;
  body = stripTaggedBlocks(body, [
    "t3_code_instructions",
    "runtime_info",
    "ADDITIONAL_METADATA",
    "USER_SETTINGS_CHANGE",
    "CONTEXT_SUMMARY",
    "assistant_citations",
  ]);
  const lower = unwrapTagContent(body, /<user_request>([\s\S]*?)<\/user_request>/gi);
  if (lower !== null) body = lower;
  body = stripTaggedBlocks(body, [
    "t3_code_instructions",
    "runtime_info",
    "ADDITIONAL_METADATA",
    "USER_SETTINGS_CHANGE",
    "CONTEXT_SUMMARY",
    "assistant_citations",
  ]);
  return body.trim();
}

function isCodexSystemInjectedUserText(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0) return true;
  if (trimmed.startsWith("# AGENTS.md instructions for ")) return true;
  const stripped = stripTaggedBlocks(trimmed, [
    "permissions instructions",
    "environment_context",
    "collaboration_mode",
    "INSTRUCTIONS",
    "turn_aborted",
  ]).trim();
  return stripped.length === 0;
}

function cleanClaudeUserText(raw: string): string {
  return stripTaggedBlocks(raw, ["system-reminder"]).trim();
}

export function mapHerdrAgentToTranscriptAgent(agent: string | undefined): SupportedTranscriptAgent | null {
  if (!agent) return null;
  const lower = agent.trim().toLowerCase();
  if (lower === "claude" || lower === "claude-code" || lower === "claudecode") {
    return "claude-code";
  }
  if (lower === "codex" || lower === "codex-cli") {
    return "codex";
  }
  if (lower === "antigravity" || lower === "agy" || lower === "agy-cli") {
    return "antigravity";
  }
  return null;
}

export function buildTerminalInstanceId(terminal: HerdrTerminalInfo): string {
  return `${terminal.machine}:${terminal.address}:${terminal.createdMs}`;
}

function buildForegroundKey(terminal: HerdrTerminalInfo): string {
  return `${terminal.agent ?? ""}:${terminal.foreground?.program ?? ""}:${terminal.foreground?.pid ?? ""}`;
}

function hasResumeOrContinueArg(terminal: HerdrTerminalInfo): boolean {
  const combined = [...terminal.argv, ...(terminal.foreground?.argv ?? [])];
  for (const token of combined) {
    const lower = token.trim().toLowerCase();
    if (
      lower === "--continue" ||
      lower === "-c" ||
      lower === "--resume" ||
      lower.startsWith("--resume=")
    ) {
      return true;
    }
  }
  return false;
}

async function isInsideRealRoot(rootDir: string, targetPath: string): Promise<boolean> {
  try {
    const realRoot = await realpath(rootDir);
    const realTarget = await realpath(targetPath);
    const rel = path.relative(realRoot, realTarget);
    return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch {
    return false;
  }
}

function getSafeReadOpenFlags(): number {
  const noFollow = typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
  return fsConstants.O_RDONLY | noFollow;
}

async function openVerifiedRegularFile(
  filePath: string,
  allowedRoots: readonly string[],
  maxBytes: number,
): Promise<{
  readonly handle: Awaited<ReturnType<typeof open>>;
  readonly size: number;
  readonly fileIdentity: string;
} | null> {
  let stLink;
  try {
    stLink = await lstat(filePath);
  } catch {
    return null;
  }
  if (stLink.isSymbolicLink() || !stLink.isFile() || stLink.size > maxBytes) {
    return null;
  }

  let insideAllowedRoot = false;
  for (const root of allowedRoots) {
    if (await isInsideRealRoot(root, filePath)) {
      insideAllowedRoot = true;
      break;
    }
  }
  if (!insideAllowedRoot) {
    return null;
  }

  const linkIdentity = formatStatIdentity(stLink);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, getSafeReadOpenFlags());
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes) {
      await handle.close().catch(() => {});
      return null;
    }
    const handleIdentity = formatStatIdentity(st);
    if (stLink.ino !== 0 && st.ino !== 0 && (stLink.dev !== st.dev || stLink.ino !== st.ino)) {
      await handle.close().catch(() => {});
      return null;
    }
    const postLink = await lstat(filePath).catch(() => null);
    if (!postLink || postLink.isSymbolicLink() || !postLink.isFile()) {
      await handle.close().catch(() => {});
      return null;
    }
    if (postLink.ino !== 0 && st.ino !== 0 && (postLink.dev !== st.dev || postLink.ino !== st.ino)) {
      await handle.close().catch(() => {});
      return null;
    }
    return {
      handle,
      size: st.size,
      fileIdentity: handleIdentity || linkIdentity,
    };
  } catch {
    await handle?.close().catch(() => {});
    return null;
  }
}

async function walkAntigravityTranscripts(
  rootDir: string,
  signal?: AbortSignal,
): Promise<ScannedFilesResult> {
  let rootStat;
  try {
    rootStat = await lstat(rootDir);
  } catch {
    return { files: [], truncated: false };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { files: [], truncated: false };
  }

  let entries;
  try {
    entries = await readdir(rootDir, { withFileTypes: true });
  } catch {
    return { files: [], truncated: false };
  }

  const dirsWithTime: Array<{ readonly name: string; readonly mtimeMs: number }> = [];
  for (const entry of entries) {
    if (signal?.aborted) break;
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    const dirPath = path.join(rootDir, entry.name);
    try {
      const st = await lstat(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      dirsWithTime.push({ name: entry.name, mtimeMs: Math.floor(st.mtimeMs) });
    } catch {
    }
  }

  dirsWithTime.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const results: ScannedFileEntry[] = [];
  let truncated = false;

  for (const dir of dirsWithTime) {
    if (signal?.aborted) break;
    if (results.length >= MAX_SCAN_FILES_PER_ROOT) {
      truncated = true;
      break;
    }
    const fullPath = path.join(rootDir, dir.name, ".system_generated", "logs", "transcript.jsonl");
    try {
      const st = await lstat(fullPath);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_TRANSCRIPT_READ_BYTES) {
        continue;
      }
      if (!(await isInsideRealRoot(rootDir, fullPath))) {
        continue;
      }
      results.push({
        path: fullPath,
        fileIdentity: formatStatIdentity(st),
        mtimeMs: Math.floor(st.mtimeMs),
        birthtimeMs: Math.floor(st.birthtimeMs || st.ctimeMs || st.mtimeMs),
      });
    } catch {
    }
  }
  return { files: results, truncated };
}

async function walkJsonlFiles(
  rootDir: string,
  predicate: (fileName: string, fullPath: string) => boolean,
  skipDirs: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<ScannedFilesResult> {
  const results: ScannedFileEntry[] = [];
  let truncated = false;
  let rootStat;
  try {
    rootStat = await lstat(rootDir);
  } catch {
    return { files: results, truncated: false };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { files: results, truncated: false };
  }

  const stack: string[] = [path.resolve(rootDir)];
  while (stack.length > 0) {
    if (signal?.aborted) break;
    if (results.length >= MAX_SCAN_FILES_PER_ROOT) {
      truncated = true;
      break;
    }
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const subdirEntries: Array<{ readonly name: string; readonly mtimeMs: number }> = [];
    const fileNames: string[] = [];
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) {
          const subPath = path.join(dir, entry.name);
          try {
            const st = await lstat(subPath);
            if (!st.isSymbolicLink() && st.isDirectory()) {
              subdirEntries.push({ name: entry.name, mtimeMs: Math.floor(st.mtimeMs) });
            }
          } catch {
          }
        }
      } else if (entry.isFile()) {
        fileNames.push(entry.name);
      }
    }
    subdirEntries.sort((a, b) => {
      if (a.mtimeMs !== b.mtimeMs) return a.mtimeMs - b.mtimeMs;
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    for (const sub of subdirEntries) {
      stack.push(path.join(dir, sub.name));
    }
    fileNames.sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
    for (const name of fileNames) {
      if (results.length >= MAX_SCAN_FILES_PER_ROOT) {
        truncated = true;
        break;
      }
      const fullPath = path.join(dir, name);
      if (!predicate(name, fullPath)) continue;
      try {
        const st = await lstat(fullPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_TRANSCRIPT_READ_BYTES) {
          continue;
        }
        if (!(await isInsideRealRoot(rootDir, fullPath))) {
          continue;
        }
        results.push({
          path: fullPath,
          fileIdentity: formatStatIdentity(st),
          mtimeMs: Math.floor(st.mtimeMs),
          birthtimeMs: Math.floor(st.birthtimeMs || st.ctimeMs || st.mtimeMs),
        });
      } catch {
      }
    }
  }
  return { files: results, truncated };
}

async function readHeadLines(
  filePath: string,
  allowedRoots: readonly string[],
  maxLines = 12,
): Promise<{ readonly lines: string[]; readonly firstLineTruncated: boolean }> {
  const opened = await openVerifiedRegularFile(filePath, allowedRoots, MAX_TRANSCRIPT_READ_BYTES);
  if (!opened) {
    return { lines: [], firstLineTruncated: false };
  }
  const { handle, size } = opened;
  try {
    if (size <= 0) return { lines: [], firstLineTruncated: false };
    let readSize = Math.min(size, INITIAL_HEAD_SCAN_BYTES);
    let buf = Buffer.alloc(readSize);
    let { bytesRead } = await handle.read(buf, 0, readSize, 0);
    if (bytesRead < size && !buf.subarray(0, bytesRead).includes(0x0a) && readSize < MAX_HEAD_SCAN_BYTES) {
      readSize = Math.min(size, MAX_HEAD_SCAN_BYTES);
      buf = Buffer.alloc(readSize);
      ({ bytesRead } = await handle.read(buf, 0, readSize, 0));
    }
    const hasNewline = buf.subarray(0, bytesRead).includes(0x0a);
    const firstLineTruncated = bytesRead < size && !hasNewline;
    if (firstLineTruncated) {
      return { lines: [], firstLineTruncated: true };
    }
    const chunk = buf.subarray(0, bytesRead).toString("utf8");
    const rawLines = chunk.split(/\r?\n/);
    if (bytesRead < size && rawLines.length > 1) {
      rawLines.pop();
    }
    return { lines: rawLines.slice(0, maxLines), firstLineTruncated: false };
  } catch {
    return { lines: [], firstLineTruncated: false };
  } finally {
    await handle.close().catch(() => {});
  }
}

async function readBoundedFileBytes(
  filePath: string,
  allowedRoots: readonly string[],
  maxBytes: number,
): Promise<Uint8Array | null> {
  const opened = await openVerifiedRegularFile(filePath, allowedRoots, maxBytes);
  if (!opened) return null;
  const { handle, size } = opened;
  try {
    const buf = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(buf, offset, size - offset, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
    }
    return new Uint8Array(buf.buffer, buf.byteOffset, offset);
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}

function parseWorkspaceUriToLocalPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return fileURLToPath(trimmed);
    } catch {
      return null;
    }
  }
  return trimmed;
}

function parseWorkspaceUrisColumn(raw: string): readonly string[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];
  const items: string[] = [];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      for (const entry of parsed) {
        if (typeof entry === "string") {
          const local = parseWorkspaceUriToLocalPath(entry);
          if (local) items.push(local);
        }
      }
      return items;
    }
  } catch {
  }
  for (const part of trimmed.split(/[\r\n,]+/)) {
    const local = parseWorkspaceUriToLocalPath(part);
    if (local) items.push(local);
  }
  return items;
}

function queryAntigravitySummaries(db: Database): Map<string, AntigravitySummaryRow> {
  const map = new Map<string, AntigravitySummaryRow>();
  db.exec("PRAGMA query_only = ON;");
  db.exec("PRAGMA trusted_schema = OFF;");

  const tableRow = db
    .query<{ readonly name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'",
    )
    .get();
  if (!tableRow) return map;

  const colRows = db
    .query<{ readonly name: string }, []>("PRAGMA table_info(conversation_summaries)")
    .all();
  const cols = new Set(colRows.map((c) => c.name));
  if (!cols.has("conversation_id")) return map;

  const hasWorkspace = cols.has("workspace_uris");
  const hasParent = cols.has("parent_conversation_id");
  const hasDepth = cols.has("nesting_depth");

  const sql = `
    SELECT
      conversation_id,
      ${hasWorkspace ? "workspace_uris" : "'' AS workspace_uris"},
      ${hasParent ? "parent_conversation_id" : "'' AS parent_conversation_id"},
      ${hasDepth ? "nesting_depth" : "0 AS nesting_depth"}
    FROM conversation_summaries
  `;

  const rows = db
    .query<
      {
        readonly conversation_id: string;
        readonly workspace_uris: string;
        readonly parent_conversation_id: string;
        readonly nesting_depth: number;
      },
      []
    >(sql)
    .all();

  const hasSubagentCols = hasParent || hasDepth;
  for (const row of rows) {
    if (typeof row.conversation_id !== "string" || row.conversation_id.trim().length === 0) {
      continue;
    }
    const workspacePaths =
      typeof row.workspace_uris === "string" ? parseWorkspaceUrisColumn(row.workspace_uris) : [];
    const parentId =
      typeof row.parent_conversation_id === "string" ? row.parent_conversation_id.trim() : "";
    const depth = typeof row.nesting_depth === "number" ? row.nesting_depth : 0;
    const isSubagent = depth > 0 || parentId.length > 0;
    map.set(row.conversation_id.trim(), {
      workspacePaths,
      isSubagent,
      hasNonSubagentEvidence: hasSubagentCols && !isSubagent,
    });
  }
  return map;
}

async function loadAntigravitySummariesForBrainRoot(
  brainRoot: string,
): Promise<ReadonlyMap<string, AntigravitySummaryRow>> {
  const appDataDir = path.dirname(path.resolve(brainRoot));
  const dbPath = path.join(appDataDir, "conversation_summaries.db");
  const dbBytes = await readBoundedFileBytes(dbPath, [appDataDir], MAX_SUMMARIES_DB_BYTES);
  if (!dbBytes || dbBytes.byteLength < 100) {
    return new Map();
  }
  const walPath = `${dbPath}-wal`;
  const walBytes = await readBoundedFileBytes(walPath, [appDataDir], MAX_SUMMARIES_DB_BYTES);

  if (walBytes && walBytes.byteLength > 0) {
    let snapDir: string | null = null;
    let db: Database | null = null;
    try {
      snapDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-herdr-agy-"));
      const snapDb = path.join(snapDir, "summaries.db");
      await writeFile(snapDb, dbBytes);
      await writeFile(`${snapDb}-wal`, walBytes);
      db = new Database(snapDb, { readonly: true });
      return queryAntigravitySummaries(db);
    } catch {
      return new Map();
    } finally {
      db?.close(false);
      if (snapDir) {
        await rm(snapDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }

  const copy = new Uint8Array(dbBytes.byteLength);
  copy.set(dbBytes);
  if (copy[18] === 2 && copy[19] === 2) {
    copy[18] = 1;
    copy[19] = 1;
  }
  let db: Database | null = null;
  try {
    db = Database.deserialize(copy, { readonly: true });
    return queryAntigravitySummaries(db);
  } catch {
    return new Map();
  } finally {
    db?.close(false);
  }
}

function computeFirstLineHash(text: string): string {
  const firstNewline = text.indexOf("\n");
  const firstLine = (firstNewline === -1 ? text : text.slice(0, firstNewline)).trim();
  const sample = firstLine.slice(0, 4096);
  return createHash("sha256").update(sample, "utf8").digest("hex").slice(0, 12);
}

function computeBytesSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function readBoundedTranscriptFile(
  filePath: string,
  allowedRoots: readonly string[],
): Promise<BoundedTranscriptReadResult> {
  const opened = await openVerifiedRegularFile(filePath, allowedRoots, MAX_TRANSCRIPT_READ_BYTES);
  if (!opened) {
    throw new Error("Transcript path is invalid, escaped configured roots, or exceeds size limit.");
  }
  const { handle, fileIdentity } = opened;
  try {
    const chunks: Buffer[] = [];
    let total = 0;
    const chunkSize = 64 * 1024;
    while (true) {
      const buf = Buffer.alloc(chunkSize);
      const { bytesRead } = await handle.read(buf, 0, chunkSize, total);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > MAX_TRANSCRIPT_READ_BYTES) {
        throw new Error("Transcript file grew past size limit during read.");
      }
      chunks.push(buf.subarray(0, bytesRead));
    }
    const rawBytes = Buffer.concat(chunks, total);
    const text = rawBytes.toString("utf8");
    return {
      text,
      rawBytes,
      size: total,
      fileIdentity,
      headHash: computeFirstLineHash(text),
    };
  } finally {
    await handle.close().catch(() => {});
  }
}

function parseIsoOrMs(value: unknown, fallbackMs: number): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value > 1e12 ? Math.floor(value) : Math.floor(value * 1_000);
  }
  if (typeof value === "string") {
    const ms = Date.parse(value);
    if (!Number.isNaN(ms)) return ms;
  }
  return fallbackMs;
}

function getDefaultRoots(
  agent: SupportedTranscriptAgent,
  config?: HerdrTranscriptRootsConfig,
): readonly string[] {
  const home = config?.homeDir ?? os.homedir();
  if (agent === "claude-code") {
    return config?.claudeCode ?? [path.join(home, ".claude", "projects")];
  }
  if (agent === "codex") {
    return (
      config?.codex ?? [
        path.join(home, ".codex", "sessions"),
        path.join(home, ".codex", "archived_sessions"),
      ]
    );
  }
  return (
    config?.antigravity ?? [
      path.join(home, ".gemini", "antigravity", "brain"),
      path.join(home, ".gemini", "antigravity-cli", "brain"),
      path.join(home, ".gemini", "antigravity-ide", "brain"),
    ]
  );
}

function buildCandidateFromHeadLines(params: {
  readonly agent: SupportedTranscriptAgent;
  readonly filePath: string;
  readonly fileIdentity: string;
  readonly remoteRootIndex?: number;
  readonly remoteRelPath?: string;
  readonly mtimeMs: number;
  readonly birthtimeMs: number;
  readonly headLines: readonly string[];
  readonly firstLineTruncated: boolean;
  readonly agySummary?: AntigravitySummaryRow;
}): CandidateTranscript | null {
  const { agent, filePath, fileIdentity, headLines, firstLineTruncated, agySummary } = params;
  if (agent === "codex" && firstLineTruncated) {
    return null;
  }

  const normalizedForBasename = filePath.replaceAll("\\", "/");
  let sessionId = path.posix.basename(normalizedForBasename, ".jsonl");
  if (agent === "antigravity") {
    const parent = path.posix.basename(
      path.posix.dirname(path.posix.dirname(path.posix.dirname(normalizedForBasename))),
    );
    if (parent && parent.length > 0 && parent !== ".system_generated") {
      sessionId = parent;
    }
  }
  let cwd: string | undefined;
  let startedMs = params.birthtimeMs;
  let isSubagent = agySummary?.isSubagent === true;
  let hasNonSubagentEvidence = agySummary?.hasNonSubagentEvidence === true;
  let hasValidSessionMeta = false;

  for (const line of headLines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed)) continue;

    if (agent === "claude-code") {
      if (parsed["isSidechain"] === true) {
        isSubagent = true;
      }
      if (typeof parsed["sessionId"] === "string" && parsed["sessionId"].length > 0) {
        sessionId = parsed["sessionId"];
      }
      if (typeof parsed["cwd"] === "string" && parsed["cwd"].length > 0) {
        cwd = parsed["cwd"];
      }
      if (parsed["timestamp"] !== undefined) {
        startedMs = parseIsoOrMs(parsed["timestamp"], startedMs);
        break;
      }
    } else if (agent === "codex") {
      const payload = isPlainRecord(parsed["payload"]) ? parsed["payload"] : undefined;
      if (parsed["type"] === "session_meta" && payload) {
        hasValidSessionMeta = true;
        if (typeof payload["id"] === "string" && payload["id"].length > 0) {
          sessionId = payload["id"];
        }
        if (typeof payload["cwd"] === "string" && payload["cwd"].length > 0) {
          cwd = payload["cwd"];
        }
        startedMs = parseIsoOrMs(payload["timestamp"] ?? parsed["timestamp"], startedMs);
        break;
      }
      if (typeof parsed["cwd"] === "string" && parsed["cwd"].length > 0) {
        cwd = parsed["cwd"];
      }
    } else if (agent === "antigravity") {
      if (
        parsed["is_subagent"] === true ||
        (typeof parsed["parent_conversation_id"] === "string" &&
          parsed["parent_conversation_id"].trim().length > 0) ||
        (typeof parsed["nesting_depth"] === "number" && parsed["nesting_depth"] > 0)
      ) {
        isSubagent = true;
        hasNonSubagentEvidence = false;
      } else if (
        !isSubagent &&
        (parsed["is_subagent"] === false ||
          (typeof parsed["nesting_depth"] === "number" && parsed["nesting_depth"] === 0))
      ) {
        hasNonSubagentEvidence = true;
      }
      if (typeof parsed["cwd"] === "string" && parsed["cwd"].length > 0) {
        cwd = parsed["cwd"];
      }
      if (typeof parsed["workspace"] === "string" && parsed["workspace"].length > 0 && !cwd) {
        cwd = parsed["workspace"];
      }
      if (parsed["created_at"] !== undefined) {
        startedMs = parseIsoOrMs(parsed["created_at"], startedMs);
      }
      if (cwd && (isSubagent || hasNonSubagentEvidence)) break;
    }
  }

  if (agent === "codex" && !hasValidSessionMeta && !cwd) {
    return null;
  }

  const workspacePaths = agySummary?.workspacePaths;
  if (!cwd && workspacePaths && workspacePaths.length > 0) {
    cwd = workspacePaths[0];
  }

  return {
    agent,
    filePath,
    fileIdentity,
    ...(params.remoteRootIndex !== undefined ? { remoteRootIndex: params.remoteRootIndex } : {}),
    ...(params.remoteRelPath !== undefined ? { remoteRelPath: params.remoteRelPath } : {}),
    sessionId,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(workspacePaths && workspacePaths.length > 0 ? { workspacePaths } : {}),
    ...(isSubagent ? { isSubagent: true } : {}),
    ...(hasNonSubagentEvidence ? { hasNonSubagentEvidence: true } : {}),
    ...(hasValidSessionMeta ? { hasValidSessionMeta: true } : {}),
    startedMs,
    mtimeMs: params.mtimeMs,
  };
}

async function inspectCandidateMeta(
  agent: SupportedTranscriptAgent,
  file: ScannedFileEntry,
  allowedRoots: readonly string[],
  agySummary?: AntigravitySummaryRow,
): Promise<CandidateTranscript | null> {
  const head = await readHeadLines(file.path, allowedRoots, 10);
  return buildCandidateFromHeadLines({
    agent,
    filePath: file.path,
    fileIdentity: file.fileIdentity,
    mtimeMs: file.mtimeMs,
    birthtimeMs: file.birthtimeMs,
    headLines: head.lines,
    firstLineTruncated: head.firstLineTruncated,
    ...(agySummary ? { agySummary } : {}),
  });
}

function stringifyCompactValue(value: unknown, maxChars: number): string {
  if (typeof value === "string") {
    return sanitizeDisplayText(value, maxChars);
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return sanitizeDisplayText(String(value), maxChars);
  }
  if (value === undefined || value === null) return "";
  try {
    return sanitizeDisplayText(JSON.stringify(value), maxChars);
  } catch {
    return "";
  }
}

function extractTextFromStructuredContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (typeof item === "string") {
        parts.push(item);
      } else if (isPlainRecord(item)) {
        if (typeof item["text"] === "string") {
          parts.push(item["text"]);
        } else if (typeof item["summary_text"] === "string") {
          parts.push(item["summary_text"]);
        } else if (typeof item["content"] === "string") {
          parts.push(item["content"]);
        } else if (typeof item["url"] === "string") {
          const title = typeof item["title"] === "string" ? `${item["title"]} ` : "";
          parts.push(`${title}${item["url"]}`);
        }
      }
    }
    if (parts.length > 0) return parts.join("\n");
  }
  return stringifyCompactValue(content, MAX_TOOL_SUMMARY_CHARS);
}

function finalizeMutableMessages(items: readonly MutableChatMessage[]): HerdrChatMessage[] {
  const out: HerdrChatMessage[] = [];
  for (const item of items) {
    const text = sanitizeDisplayText(item.textParts.join("\n"), MAX_MESSAGE_TEXT_CHARS);
    const thinking = sanitizeDisplayText(item.thinkingParts.join("\n"), MAX_THINKING_CHARS);
    const toolCalls: HerdrChatToolCall[] = item.toolCalls.map((tc) => ({
      ...(tc.id !== undefined ? { id: tc.id } : {}),
      name: tc.name,
      ...(tc.summary ? { summary: tc.summary } : {}),
      ...(tc.resultSummary !== undefined ? { resultSummary: tc.resultSummary } : {}),
      ...(tc.isError !== undefined ? { isError: tc.isError } : {}),
    }));
    const attachmentLabels = item.attachmentLabels.slice(0, MAX_ATTACHMENT_LABELS);
    if (
      text.length === 0 &&
      attachmentLabels.length === 0 &&
      thinking.length === 0 &&
      toolCalls.length === 0
    ) {
      continue;
    }
    out.push({
      id: item.id,
      role: item.role,
      text,
      ...(attachmentLabels.length > 0 ? { attachmentLabels } : {}),
      ...(thinking.length > 0 ? { thinking } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      timestampMs: item.timestampMs,
    });
  }
  return out;
}

const CLAUDE_TOOL_RESULT_BLOCK_TYPES = new Set<string>([
  "tool_result",
  "web_search_tool_result",
  "web_fetch_tool_result",
  "code_execution_tool_result",
  "bash_code_execution_tool_result",
  "text_editor_code_execution_tool_result",
  "mcp_tool_result",
  "tool_search_tool_result",
]);

function detectClaudeResultIsError(block: Record<string, unknown>): boolean {
  if (block["is_error"] === true) return true;
  const content = block["content"];
  if (isPlainRecord(content)) {
    if (typeof content["type"] === "string" && content["type"].endsWith("_error")) {
      return true;
    }
    if (typeof content["error_code"] === "string" && content["error_code"].length > 0) {
      return true;
    }
    if (typeof content["return_code"] === "number" && content["return_code"] !== 0) {
      return true;
    }
  }
  return false;
}

function parseClaudeTranscriptLines(lines: readonly string[]): HerdrChatMessage[] {
  const toolResultByCallId = new Map<string, { readonly summary: string; readonly isError: boolean }>();

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed)) continue;
    const msg = isPlainRecord(parsed["message"]) ? parsed["message"] : undefined;
    if (!msg) continue;
    const content = msg["content"];
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (!isPlainRecord(block)) continue;
      const blockType = typeof block["type"] === "string" ? block["type"] : "";
      if (CLAUDE_TOOL_RESULT_BLOCK_TYPES.has(blockType) && typeof block["tool_use_id"] === "string") {
        const rawOut = extractTextFromStructuredContent(block["content"]);
        toolResultByCallId.set(block["tool_use_id"], {
          summary: sanitizeDisplayText(rawOut, MAX_TOOL_SUMMARY_CHARS),
          isError: detectClaudeResultIsError(block),
        });
      }
    }
  }

  const messages: MutableChatMessage[] = [];
  let seq = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed)) continue;
    if (parsed["isMeta"] === true) continue;
    const msgType = parsed["type"];
    if (msgType !== "user" && msgType !== "assistant") continue;
    const msg = isPlainRecord(parsed["message"]) ? parsed["message"] : undefined;
    if (!msg) continue;
    const ts = parseIsoOrMs(parsed["timestamp"], Date.now());
    const id = typeof parsed["uuid"] === "string" ? parsed["uuid"] : `claude_${++seq}`;
    const messageGroupId =
      msgType === "assistant" && typeof msg["id"] === "string" && msg["id"].length > 0
        ? msg["id"]
        : undefined;

    const textParts: string[] = [];
    const attachmentLabels: string[] = [];
    const thinkingParts: string[] = [];
    const toolCalls: MutableToolCall[] = [];
    const content = msg["content"];
    let mediaCount = 0;

    if (typeof content === "string") {
      const cleaned = msgType === "user" ? cleanClaudeUserText(content) : content;
      if (cleaned.length > 0) textParts.push(cleaned);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (!isPlainRecord(block)) continue;
        const blockType = typeof block["type"] === "string" ? block["type"] : "";
        if (blockType === "text" && typeof block["text"] === "string") {
          const cleaned = msgType === "user" ? cleanClaudeUserText(block["text"]) : block["text"];
          if (cleaned.length > 0) textParts.push(cleaned);
        } else if (blockType === "thinking" && typeof block["thinking"] === "string") {
          thinkingParts.push(block["thinking"]);
        } else if (msgType === "user" && (blockType === "image" || blockType === "document")) {
          const source = isPlainRecord(block["source"]) ? block["source"] : undefined;
          const title = typeof block["title"] === "string" ? block["title"] : "";
          const fileName =
            (source && typeof source["filename"] === "string" && source["filename"]) ||
            (source && typeof source["name"] === "string" && source["name"]) ||
            title;
          const fallback = blockType === "image" ? `图片 ${++mediaCount}` : `文档 ${++mediaCount}`;
          pushAttachmentLabel(attachmentLabels, fileName || fallback);
        } else if (
          (blockType === "tool_use" ||
            blockType === "server_tool_use" ||
            blockType === "mcp_tool_use") &&
          typeof block["name"] === "string"
        ) {
          const callId = typeof block["id"] === "string" ? block["id"] : undefined;
          const serverName =
            typeof block["server_name"] === "string" && block["server_name"].trim().length > 0
              ? block["server_name"].trim()
              : "";
          const toolName =
            serverName && !block["name"].includes("/")
              ? `${serverName}/${block["name"]}`
              : block["name"];
          const inputSummary =
            block["input"] !== undefined
              ? stringifyCompactValue(block["input"], MAX_TOOL_SUMMARY_CHARS)
              : undefined;
          const resultInfo = callId ? toolResultByCallId.get(callId) : undefined;
          toolCalls.push({
            ...(callId !== undefined ? { id: callId } : {}),
            name: toolName,
            ...(inputSummary ? { summary: inputSummary } : {}),
            ...(resultInfo
              ? { resultSummary: resultInfo.summary, isError: resultInfo.isError }
              : {}),
          });
        }
      }
    }

    if (
      textParts.length === 0 &&
      attachmentLabels.length === 0 &&
      thinkingParts.length === 0 &&
      toolCalls.length === 0
    ) {
      continue;
    }

    const last = messages[messages.length - 1];
    if (
      msgType === "assistant" &&
      messageGroupId !== undefined &&
      last &&
      last.role === "assistant" &&
      last.groupKey === messageGroupId
    ) {
      last.textParts.push(...textParts);
      for (const th of thinkingParts) {
        if (!last.thinkingParts.includes(th)) {
          last.thinkingParts.push(th);
        }
      }
      last.toolCalls.push(...toolCalls);
      last.timestampMs = ts;
      continue;
    }

    messages.push({
      id,
      role: msgType,
      textParts,
      attachmentLabels,
      thinkingParts,
      toolCalls,
      timestampMs: ts,
      ...(messageGroupId !== undefined ? { groupKey: messageGroupId } : {}),
    });
  }
  return finalizeMutableMessages(messages);
}

function detectCodexOutputError(
  payload: Record<string, unknown>,
  outputText: string,
): boolean | undefined {
  if (payload["is_error"] === true) return true;
  if (typeof payload["error"] === "string" && payload["error"].trim().length > 0) return true;
  if (isPlainRecord(payload["error"])) return true;
  const status = typeof payload["status"] === "string" ? payload["status"].toLowerCase() : "";
  if (status === "failed" || status === "error") return true;
  if (typeof payload["exit_code"] === "number") {
    return payload["exit_code"] !== 0;
  }
  if (isPlainRecord(payload["metadata"]) && typeof payload["metadata"]["exit_code"] === "number") {
    return payload["metadata"]["exit_code"] !== 0;
  }
  const trimmed = outputText.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainRecord(parsed)) {
        if (parsed["is_error"] === true) return true;
        if (typeof parsed["exit_code"] === "number") return parsed["exit_code"] !== 0;
        if (
          isPlainRecord(parsed["metadata"]) &&
          typeof parsed["metadata"]["exit_code"] === "number"
        ) {
          return parsed["metadata"]["exit_code"] !== 0;
        }
      }
    } catch {
    }
  }
  const exitCodeMatch = /(?:^|\n)(?:Process exited with code|Exit code:)\s*(-?\d+)/i.exec(outputText);
  if (exitCodeMatch && exitCodeMatch[1] !== undefined) {
    const code = Number.parseInt(exitCodeMatch[1], 10);
    if (!Number.isNaN(code)) return code !== 0;
  }
  if (status === "completed" || status === "ok" || status === "success") return false;
  return false;
}

function extractCodexReasoningText(payload: Record<string, unknown>): string {
  const parts: string[] = [];
  if (Array.isArray(payload["summary"])) {
    for (const entry of payload["summary"]) {
      if (typeof entry === "string") {
        parts.push(entry);
      } else if (isPlainRecord(entry)) {
        if (typeof entry["text"] === "string") parts.push(entry["text"]);
        else if (typeof entry["summary_text"] === "string") parts.push(entry["summary_text"]);
      }
    }
  }
  if (parts.length === 0 && Array.isArray(payload["content"])) {
    for (const entry of payload["content"]) {
      if (isPlainRecord(entry) && typeof entry["text"] === "string") {
        parts.push(entry["text"]);
      }
    }
  }
  if (parts.length === 0 && typeof payload["text"] === "string") {
    parts.push(payload["text"]);
  }
  return parts.join("\n").trim();
}

function parseCodexTranscriptLines(lines: readonly string[]): HerdrChatMessage[] {
  const messages: MutableChatMessage[] = [];
  const pendingTools: MutableToolCall[] = [];
  const pendingThinking: string[] = [];
  const toolByCallId = new Map<string, MutableToolCall>();
  let seq = 0;

  const pushThinking = (raw: string): void => {
    const cleaned = raw.trim();
    if (cleaned.length === 0) return;
    if (!pendingThinking.includes(cleaned)) {
      pendingThinking.push(cleaned);
    }
  };

  const registerToolCall = (tool: MutableToolCall): MutableToolCall => {
    if (tool.id) {
      const existing = toolByCallId.get(tool.id);
      if (existing) {
        if (tool.summary && !existing.summary) existing.summary = tool.summary;
        if (tool.resultSummary !== undefined) existing.resultSummary = tool.resultSummary;
        if (tool.isError !== undefined) existing.isError = tool.isError;
        return existing;
      }
      toolByCallId.set(tool.id, tool);
    }
    pendingTools.push(tool);
    return tool;
  };

  const applyToolOutput = (
    callId: string,
    outputText: string,
    isError: boolean | undefined,
  ): void => {
    const existing = toolByCallId.get(callId);
    if (!existing) return;
    const summary = sanitizeDisplayText(outputText, MAX_TOOL_SUMMARY_CHARS);
    existing.resultSummary = summary;
    if (isError !== undefined) {
      existing.isError = isError;
    }
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed)) continue;
    const ts = parseIsoOrMs(parsed["timestamp"], Date.now());
    const topType = parsed["type"];
    const payload = isPlainRecord(parsed["payload"]) ? parsed["payload"] : undefined;
    if (!payload) continue;

    if (topType === "event_msg") {
      const evType = payload["type"];
      if (evType === "agent_reasoning" || evType === "reasoning") {
        const text = extractCodexReasoningText(payload);
        if (text.length > 0) pushThinking(text);
        continue;
      }
      if (evType === "item_completed" && isPlainRecord(payload["item"])) {
        const item = payload["item"];
        const kind = typeof item["type"] === "string" ? item["type"] : "";
        const itemId =
          (typeof item["call_id"] === "string" && item["call_id"]) ||
          (typeof item["id"] === "string" && item["id"]) ||
          undefined;
        if (kind === "command_execution") {
          const cmd =
            typeof item["command"] === "string"
              ? item["command"]
              : Array.isArray(item["command"])
                ? item["command"].map((c) => String(c)).join(" ")
                : "";
          const outText =
            typeof item["aggregated_output"] === "string"
              ? item["aggregated_output"]
              : typeof item["output"] === "string"
                ? item["output"]
                : "";
          const isError = detectCodexOutputError(item, outText);
          if (itemId && toolByCallId.has(itemId)) {
            applyToolOutput(itemId, outText, isError);
          } else {
            registerToolCall({
              ...(itemId ? { id: itemId } : {}),
              name: "shell",
              ...(cmd ? { summary: sanitizeDisplayText(cmd, MAX_TOOL_SUMMARY_CHARS) } : {}),
              ...(outText ? { resultSummary: sanitizeDisplayText(outText, MAX_TOOL_SUMMARY_CHARS) } : {}),
              ...(isError !== undefined ? { isError } : {}),
            });
          }
        } else if (kind === "mcp_tool_call") {
          const server = typeof item["server"] === "string" ? item["server"] : "";
          const tool = typeof item["tool"] === "string" ? item["tool"] : typeof item["name"] === "string" ? item["name"] : "mcp_tool";
          const name = server ? `${server}/${tool}` : tool;
          const args = item["arguments"] !== undefined ? stringifyCompactValue(item["arguments"], MAX_TOOL_SUMMARY_CHARS) : undefined;
          const resultRaw = item["error"] ?? item["result"] ?? item["output"];
          const outText = resultRaw !== undefined ? extractTextFromStructuredContent(resultRaw) : "";
          const isError = detectCodexOutputError(item, outText);
          if (itemId && toolByCallId.has(itemId)) {
            applyToolOutput(itemId, outText, isError);
          } else {
            registerToolCall({
              ...(itemId ? { id: itemId } : {}),
              name,
              ...(args ? { summary: args } : {}),
              ...(outText ? { resultSummary: sanitizeDisplayText(outText, MAX_TOOL_SUMMARY_CHARS) } : {}),
              ...(isError !== undefined ? { isError } : {}),
            });
          }
        } else if (kind === "web_search") {
          const query = typeof item["query"] === "string" ? item["query"] : "";
          registerToolCall({
            ...(itemId ? { id: itemId } : {}),
            name: "web_search",
            ...(query ? { summary: sanitizeDisplayText(query, MAX_TOOL_SUMMARY_CHARS) } : {}),
            isError: false,
          });
        }
      }
      continue;
    }

    if (topType !== "response_item") continue;
    const itemType = payload["type"];

    if (itemType === "reasoning") {
      const text = extractCodexReasoningText(payload);
      if (text.length > 0) pushThinking(text);
      continue;
    }

    if (itemType === "function_call" && typeof payload["name"] === "string") {
      const callId = typeof payload["call_id"] === "string" ? payload["call_id"] : undefined;
      const argsSummary =
        payload["arguments"] !== undefined
          ? stringifyCompactValue(payload["arguments"], MAX_TOOL_SUMMARY_CHARS)
          : undefined;
      registerToolCall({
        ...(callId !== undefined ? { id: callId } : {}),
        name: payload["name"],
        ...(argsSummary ? { summary: argsSummary } : {}),
      });
      continue;
    }

    if (itemType === "custom_tool_call" && typeof payload["name"] === "string") {
      const callId = typeof payload["call_id"] === "string" ? payload["call_id"] : undefined;
      const inputSummary =
        payload["input"] !== undefined
          ? stringifyCompactValue(payload["input"], MAX_TOOL_SUMMARY_CHARS)
          : undefined;
      registerToolCall({
        ...(callId !== undefined ? { id: callId } : {}),
        name: payload["name"],
        ...(inputSummary ? { summary: inputSummary } : {}),
      });
      continue;
    }

    if (
      (itemType === "function_call_output" ||
        itemType === "custom_tool_call_output" ||
        itemType === "local_shell_call_output") &&
      typeof payload["call_id"] === "string"
    ) {
      const outRaw = payload["output"] !== undefined ? extractTextFromStructuredContent(payload["output"]) : "";
      const isError = detectCodexOutputError(payload, outRaw);
      applyToolOutput(payload["call_id"], outRaw, isError);
      continue;
    }

    if (itemType === "web_search_call") {
      const callId =
        (typeof payload["call_id"] === "string" && payload["call_id"]) ||
        (typeof payload["id"] === "string" && payload["id"]) ||
        undefined;
      const action = isPlainRecord(payload["action"]) ? payload["action"] : undefined;
      const query =
        (action && typeof action["query"] === "string" && action["query"]) ||
        (action && typeof action["url"] === "string" && action["url"]) ||
        (action && typeof action["pattern"] === "string" && action["pattern"]) ||
        "";
      const status = typeof payload["status"] === "string" ? payload["status"].toLowerCase() : "";
      const isError =
        status === "failed" || status === "error"
          ? true
          : status === "completed"
            ? false
            : undefined;
      registerToolCall({
        ...(callId ? { id: callId } : {}),
        name: "web_search",
        ...(query ? { summary: sanitizeDisplayText(query, MAX_TOOL_SUMMARY_CHARS) } : {}),
        ...(isError !== undefined ? { isError } : {}),
      });
      continue;
    }

    if (itemType === "mcp_tool_call") {
      const callId =
        (typeof payload["call_id"] === "string" && payload["call_id"]) ||
        (typeof payload["id"] === "string" && payload["id"]) ||
        undefined;
      const server = typeof payload["server_label"] === "string" ? payload["server_label"] : typeof payload["server"] === "string" ? payload["server"] : "";
      const toolNameRaw = typeof payload["name"] === "string" ? payload["name"] : "mcp_tool";
      const toolName = server && !toolNameRaw.includes("/") ? `${server}/${toolNameRaw}` : toolNameRaw;
      const argsSummary =
        payload["arguments"] !== undefined
          ? stringifyCompactValue(payload["arguments"], MAX_TOOL_SUMMARY_CHARS)
          : undefined;
      const hasResult =
        payload["output"] !== undefined ||
        payload["result"] !== undefined ||
        payload["error"] !== undefined;
      const outRaw = hasResult
        ? extractTextFromStructuredContent(payload["error"] ?? payload["output"] ?? payload["result"])
        : "";
      const isError = hasResult ? detectCodexOutputError(payload, outRaw) : undefined;
      registerToolCall({
        ...(callId ? { id: callId } : {}),
        name: toolName,
        ...(argsSummary ? { summary: argsSummary } : {}),
        ...(hasResult ? { resultSummary: sanitizeDisplayText(outRaw, MAX_TOOL_SUMMARY_CHARS) } : {}),
        ...(isError !== undefined ? { isError } : {}),
      });
      continue;
    }

    if (itemType === "local_shell_call") {
      const callId =
        (typeof payload["call_id"] === "string" && payload["call_id"]) ||
        (typeof payload["id"] === "string" && payload["id"]) ||
        undefined;
      const action = isPlainRecord(payload["action"]) ? payload["action"] : undefined;
      const cmdRaw = action?.["command"];
      const cmdSummary = Array.isArray(cmdRaw)
        ? sanitizeDisplayText(cmdRaw.map((part) => String(part)).join(" "), MAX_TOOL_SUMMARY_CHARS)
        : typeof cmdRaw === "string"
          ? sanitizeDisplayText(cmdRaw, MAX_TOOL_SUMMARY_CHARS)
          : undefined;
      const status = typeof payload["status"] === "string" ? payload["status"].toLowerCase() : "";
      const isError = status === "failed" || status === "error" ? true : undefined;
      registerToolCall({
        ...(callId ? { id: callId } : {}),
        name: "shell",
        ...(cmdSummary ? { summary: cmdSummary } : {}),
        ...(isError !== undefined ? { isError } : {}),
      });
      continue;
    }

    if (itemType === "message") {
      const roleRaw = payload["role"];
      if (roleRaw !== "user" && roleRaw !== "assistant") continue;
      const content = payload["content"];
      const parts: string[] = [];
      const attachmentLabels: string[] = [];
      let imageCount = 0;
      let fileCount = 0;

      if (typeof content === "string") {
        parts.push(content);
      } else if (Array.isArray(content)) {
        for (const item of content) {
          if (!isPlainRecord(item)) continue;
          const blockType = typeof item["type"] === "string" ? item["type"] : "";
          if (
            (blockType === "input_text" || blockType === "output_text" || blockType === "text") &&
            typeof item["text"] === "string"
          ) {
            parts.push(item["text"]);
          } else if (roleRaw === "user" && (blockType === "input_image" || blockType === "image")) {
            const label =
              (typeof item["filename"] === "string" && item["filename"]) ||
              (typeof item["name"] === "string" && item["name"]) ||
              `图片 ${++imageCount}`;
            pushAttachmentLabel(attachmentLabels, label);
          } else if (roleRaw === "user" && (blockType === "input_file" || blockType === "file")) {
            const label =
              (typeof item["filename"] === "string" && item["filename"]) ||
              (typeof item["name"] === "string" && item["name"]) ||
              `文件 ${++fileCount}`;
            pushAttachmentLabel(attachmentLabels, label);
          }
        }
      }

      const joined = parts.join("\n");
      if (roleRaw === "user") {
        const filteredText = isCodexSystemInjectedUserText(joined) ? "" : joined;
        if (filteredText.trim().length === 0 && attachmentLabels.length === 0) {
          continue;
        }
        messages.push({
          id: `codex_${++seq}`,
          role: "user",
          textParts: filteredText.trim().length > 0 ? [filteredText] : [],
          attachmentLabels,
          thinkingParts: [],
          toolCalls: [],
          timestampMs: ts,
        });
        continue;
      }

      const attachedTools = pendingTools.length > 0 ? pendingTools.splice(0) : [];
      const attachedThinking = pendingThinking.length > 0 ? pendingThinking.splice(0) : [];
      if (joined.trim().length === 0 && attachedTools.length === 0 && attachedThinking.length === 0) {
        continue;
      }
      messages.push({
        id: `codex_${++seq}`,
        role: "assistant",
        textParts: joined.trim().length > 0 ? [joined] : [],
        attachmentLabels: [],
        thinkingParts: attachedThinking,
        toolCalls: attachedTools,
        timestampMs: ts,
      });
    }
  }

  if (pendingTools.length > 0 || pendingThinking.length > 0) {
    messages.push({
      id: `codex_tools_${++seq}`,
      role: "assistant",
      textParts: [],
      attachmentLabels: [],
      thinkingParts: pendingThinking.splice(0),
      toolCalls: pendingTools.splice(0),
      timestampMs: Date.now(),
    });
  }
  return finalizeMutableMessages(messages);
}

function extractAntigravityCallId(rec: Record<string, unknown>): string | undefined {
  for (const key of ["call_id", "tool_call_id", "id"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function detectAntigravityResultIsError(rec: Record<string, unknown>, stepType: string): boolean {
  if (stepType === "ERROR" || stepType === "STEP_ERROR" || stepType === "TOOL_ERROR") {
    return true;
  }
  if (rec["is_error"] === true || rec["ok"] === false || rec["success"] === false) {
    return true;
  }
  if (typeof rec["error"] === "string" && rec["error"].trim().length > 0) return true;
  if (isPlainRecord(rec["error"])) return true;
  const status = typeof rec["status"] === "string" ? rec["status"].toLowerCase() : "";
  if (status === "error" || status === "failed" || status === "rejected" || status === "denied") {
    return true;
  }
  if (typeof rec["exit_code"] === "number" && rec["exit_code"] !== 0) {
    return true;
  }
  return false;
}

function isAntigravityNonTerminalStatus(rec: Record<string, unknown>): boolean {
  if (
    rec["is_error"] === true ||
    rec["ok"] === false ||
    rec["success"] === false ||
    typeof rec["exit_code"] === "number" ||
    (typeof rec["error"] === "string" && rec["error"].trim().length > 0) ||
    isPlainRecord(rec["error"])
  ) {
    return false;
  }
  const status = typeof rec["status"] === "string" ? rec["status"].trim().toLowerCase() : "";
  return (
    status === "running" ||
    status === "in_progress" ||
    status === "pending" ||
    status === "started" ||
    status === "queued"
  );
}

function parseAntigravityTranscriptLines(lines: readonly string[]): HerdrChatMessage[] {
  const messages: MutableChatMessage[] = [];
  const toolByCallId = new Map<string, MutableToolCall>();
  let latestBatchUnresolved: MutableToolCall[] = [];
  let seq = 0;

  const applyResultToTool = (
    tool: MutableToolCall,
    summaryText: string,
    isError: boolean,
  ): void => {
    tool.resultSummary = sanitizeDisplayText(summaryText, MAX_TOOL_SUMMARY_CHARS);
    tool.isError = isError;
    latestBatchUnresolved = latestBatchUnresolved.filter((t) => t !== tool);
  };

  const tryMatchToolResultRecord = (rec: Record<string, unknown>, stepType: string): boolean => {
    if (isAntigravityNonTerminalStatus(rec)) {
      return false;
    }
    const callId = extractAntigravityCallId(rec);
    const isError = detectAntigravityResultIsError(rec, stepType);
    const rawOutput =
      rec["error"] ??
      rec["output"] ??
      rec["result"] ??
      rec["content"] ??
      rec["message"] ??
      "";
    const summaryText = extractTextFromStructuredContent(rawOutput);

    if (callId) {
      const target = toolByCallId.get(callId);
      if (target) {
        applyResultToTool(target, summaryText, isError);
        return true;
      }
      return false;
    }

    const toolName =
      (typeof rec["tool_name"] === "string" && rec["tool_name"]) ||
      (typeof rec["name"] === "string" && rec["name"]) ||
      undefined;
    if (latestBatchUnresolved.length === 0) return false;
    const candidates = toolName
      ? latestBatchUnresolved.filter((t) => t.name === toolName)
      : latestBatchUnresolved;
    if (candidates.length === 1 && candidates[0]) {
      applyResultToTool(candidates[0], summaryText, isError);
      return true;
    }
    return false;
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!isPlainRecord(parsed)) continue;
    const stepType = typeof parsed["type"] === "string" ? parsed["type"] : "";
    const ts = parseIsoOrMs(parsed["created_at"], Date.now());
    const id = `agy_${typeof parsed["step_index"] === "number" ? parsed["step_index"] : ++seq}`;

    if (stepType === "USER_INPUT") {
      latestBatchUnresolved = [];
      const content = typeof parsed["content"] === "string" ? parsed["content"] : "";
      const attachmentLabels = extractAntigravityAttachmentLabels(parsed, content);
      const cleaned = cleanAntigravityUserText(content);
      if (cleaned.length === 0 && attachmentLabels.length === 0) continue;
      messages.push({
        id,
        role: "user",
        textParts: cleaned.length > 0 ? [cleaned] : [],
        attachmentLabels,
        thinkingParts: [],
        toolCalls: [],
        timestampMs: ts,
      });
      continue;
    }

    if (stepType === "PLANNER_RESPONSE") {
      const content = typeof parsed["content"] === "string" ? parsed["content"] : "";
      const thinkingRaw = typeof parsed["thinking"] === "string" ? parsed["thinking"] : "";
      const rawToolCalls = Array.isArray(parsed["tool_calls"]) ? parsed["tool_calls"] : [];
      const toolCalls: MutableToolCall[] = [];
      for (const tc of rawToolCalls) {
        if (!isPlainRecord(tc)) continue;
        const name = typeof tc["name"] === "string" ? tc["name"] : undefined;
        if (!name) continue;
        const callId = extractAntigravityCallId(tc);
        const argsSummary =
          tc["arguments"] !== undefined
            ? stringifyCompactValue(tc["arguments"], MAX_TOOL_SUMMARY_CHARS)
            : undefined;
        const tool: MutableToolCall = {
          ...(callId !== undefined ? { id: callId } : {}),
          name,
          ...(argsSummary ? { summary: argsSummary } : {}),
        };
        if (callId) {
          toolByCallId.set(callId, tool);
        }
        toolCalls.push(tool);
      }
      if (toolCalls.length > 0) {
        latestBatchUnresolved = [...toolCalls];
      }
      if (content.trim().length > 0 || thinkingRaw.trim().length > 0 || toolCalls.length > 0) {
        messages.push({
          id,
          role: "assistant",
          textParts: content.trim().length > 0 ? [content] : [],
          attachmentLabels: [],
          thinkingParts: thinkingRaw.trim().length > 0 ? [thinkingRaw] : [],
          toolCalls,
          timestampMs: ts,
        });
      }
      if (Array.isArray(parsed["tool_results"])) {
        for (const entry of parsed["tool_results"]) {
          if (isPlainRecord(entry)) {
            tryMatchToolResultRecord(entry, stepType);
          }
        }
      } else if (isPlainRecord(parsed["tool_result"])) {
        tryMatchToolResultRecord(parsed["tool_result"], stepType);
      }
      continue;
    }

    if (Array.isArray(parsed["tool_results"])) {
      for (const entry of parsed["tool_results"]) {
        if (isPlainRecord(entry)) {
          tryMatchToolResultRecord(entry, stepType);
        }
      }
      continue;
    }

    if (isPlainRecord(parsed["tool_result"])) {
      tryMatchToolResultRecord(parsed["tool_result"], stepType);
      continue;
    }

    if (
      stepType === "TOOL_RESULT" ||
      stepType === "TOOL_OUTPUT" ||
      stepType === "COMMAND_STATUS" ||
      stepType === "ERROR" ||
      stepType === "STEP_ERROR" ||
      stepType === "TOOL_ERROR" ||
      typeof parsed["call_id"] === "string" ||
      typeof parsed["tool_call_id"] === "string"
    ) {
      tryMatchToolResultRecord(parsed, stepType);
    }
  }
  return finalizeMutableMessages(messages);
}

function candidateMatchesCwd(
  candidate: CandidateTranscript,
  targetCwd: string,
  machine: string,
): boolean {
  if (!targetCwd) return false;
  if (candidate.cwd && normalizePathKeyForMachine(candidate.cwd, machine) === targetCwd) {
    return true;
  }
  if (candidate.workspacePaths) {
    for (const wp of candidate.workspacePaths) {
      if (normalizePathKeyForMachine(wp, machine) === targetCwd) {
        return true;
      }
    }
  }
  return false;
}

function candidateHasTrustedAntigravityEvidence(candidate: CandidateTranscript): boolean {
  if (candidate.agent !== "antigravity") return true;
  if (candidate.isSubagent) return false;
  const hasWorkspace =
    Boolean(candidate.cwd && candidate.cwd.trim().length > 0) ||
    Boolean(candidate.workspacePaths && candidate.workspacePaths.length > 0);
  return hasWorkspace && candidate.hasNonSubagentEvidence === true;
}

function selectBestCandidate(
  pool: readonly CandidateTranscript[],
  terminalCreatedMs: number,
):
  | { readonly kind: "matched"; readonly candidate: CandidateTranscript }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "none" } {
  if (pool.length === 0) {
    return { kind: "none" };
  }
  const ranked = [...pool].sort((a, b) => {
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return Math.abs(a.startedMs - terminalCreatedMs) - Math.abs(b.startedMs - terminalCreatedMs);
  });
  if (ranked.length === 1) {
    return { kind: "matched", candidate: ranked[0]! };
  }
  const first = ranked[0]!;
  const second = ranked[1]!;
  if (Math.abs(first.mtimeMs - second.mtimeMs) <= AMBIGUITY_MARGIN_MS) {
    return { kind: "ambiguous" };
  }
  return { kind: "matched", candidate: first };
}

function selectCandidateFromPool(params: {
  readonly candidates: readonly CandidateTranscript[];
  readonly terminal: HerdrTerminalInfo;
  readonly explicitOptionSessionId: string | undefined;
  readonly labelHintSessionId: string | undefined;
  readonly anyTruncated: boolean;
}):
  | { readonly kind: "matched"; readonly candidate: CandidateTranscript }
  | { readonly kind: "ambiguous" }
  | { readonly kind: "none" } {
  const { candidates, terminal, explicitOptionSessionId, labelHintSessionId, anyTruncated } = params;
  if (candidates.length === 0) {
    return { kind: "none" };
  }

  if (explicitOptionSessionId) {
    const exact = candidates.filter((c) => c.sessionId === explicitOptionSessionId);
    if (exact.length === 1) {
      return { kind: "matched", candidate: exact[0]! };
    }
    if (exact.length > 1) {
      return { kind: "ambiguous" };
    }
    return { kind: "none" };
  }

  const targetCwd = terminal.cwd ? normalizePathKeyForMachine(terminal.cwd, terminal.machine) : "";
  const trustedPool = candidates.filter(
    (c) =>
      !c.isSubagent &&
      candidateMatchesCwd(c, targetCwd, terminal.machine) &&
      candidateHasTrustedAntigravityEvidence(c),
  );

  if (trustedPool.length === 0) {
    return { kind: "none" };
  }

  const activeAfterStart = trustedPool.filter(
    (c) =>
      c.mtimeMs >= terminal.createdMs - ACTIVE_CLOCK_SKEW_MS ||
      Math.abs(c.startedMs - terminal.createdMs) <= MATCH_TIME_WINDOW_MS,
  );
  if (activeAfterStart.length > 0) {
    if (labelHintSessionId) {
      const hinted = activeAfterStart.filter((c) => c.sessionId === labelHintSessionId);
      if (hinted.length === 1) {
        return { kind: "matched", candidate: hinted[0]! };
      }
      if (hinted.length > 1) {
        return { kind: "ambiguous" };
      }
    }
    const selected = selectBestCandidate(activeAfterStart, terminal.createdMs);
    if (anyTruncated && selected.kind === "matched" && activeAfterStart.length > 1) {
      return { kind: "ambiguous" };
    }
    return selected;
  }

  if (hasResumeOrContinueArg(terminal)) {
    if (labelHintSessionId) {
      const hinted = trustedPool.filter((c) => c.sessionId === labelHintSessionId);
      if (hinted.length === 1 && !anyTruncated) {
        return { kind: "matched", candidate: hinted[0]! };
      }
      if (hinted.length > 1 || (hinted.length === 1 && anyTruncated)) {
        return { kind: "ambiguous" };
      }
    }
    const selected = selectBestCandidate(trustedPool, terminal.createdMs);
    if (anyTruncated) {
      return { kind: "ambiguous" };
    }
    return selected;
  }

  return { kind: "none" };
}

type RemoteTranscriptBackend = Pick<
  HerdrCoreBackend,
  "scanRemoteTranscripts" | "readRemoteTranscriptChunk"
>;

export class HerdrTranscriptMapper {
  private readonly bindings = new Map<string, CachedTranscriptBinding>();

  constructor(
    private readonly config?: HerdrTranscriptRootsConfig,
    private readonly remoteBackend?: RemoteTranscriptBackend,
  ) {}

  clearCache(): void {
    this.bindings.clear();
  }

  invalidateTerminal(address: string): void {
    this.bindings.delete(address);
  }

  async readChatView(
    terminal: HerdrTerminalInfo,
    options?: {
      readonly limit?: number;
      readonly beforeIndex?: number;
      readonly expectedFileGeneration?: string;
      readonly explicitSessionId?: string;
    },
    signal?: AbortSignal,
  ): Promise<HerdrChatView> {
    const fetchedAtMs = Date.now();
    const terminalInstanceId = buildTerminalInstanceId(terminal);
    const isRemote = terminal.machine !== "local";

    const mappedAgent = mapHerdrAgentToTranscriptAgent(terminal.agent);
    if (!mappedAgent) {
      return {
        address: terminal.address,
        terminalInstanceId,
        available: false,
        reason: "unsupported_agent",
        messages: [],
        hasMore: false,
        fetchedAtMs,
      };
    }

    if (
      isRemote &&
      (!this.remoteBackend?.scanRemoteTranscripts || !this.remoteBackend?.readRemoteTranscriptChunk)
    ) {
      return {
        address: terminal.address,
        terminalInstanceId,
        available: false,
        reason: "remote_terminal",
        sourceAgent: mappedAgent,
        messages: [],
        hasMore: false,
        fetchedAtMs,
      };
    }

    const foregroundKey = buildForegroundKey(terminal);
    const explicitOptionSessionId = options?.explicitSessionId?.trim() || undefined;
    const labelHintSessionId =
      !explicitOptionSessionId
        ? terminal.labels["herdr.session_id"]?.trim() ||
          terminal.labels["amadeus.transcript_session_id"]?.trim() ||
          undefined
        : undefined;
    const desiredSessionId = explicitOptionSessionId ?? labelHintSessionId;

    const localRoots = isRemote ? [] : getDefaultRoots(mappedAgent, this.config);
    let resolvedBinding: CachedTranscriptBinding | null = null;

    const cached = this.bindings.get(terminal.address);
    if (
      cached &&
      cached.machine === terminal.machine &&
      cached.terminalInstanceId === terminalInstanceId &&
      cached.foregroundKey === foregroundKey &&
      cached.agent === mappedAgent &&
      (!desiredSessionId || cached.sessionId === desiredSessionId)
    ) {
      if (isRemote) {
        if (cached.remoteRootIndex !== undefined && cached.remoteRelPath !== undefined) {
          resolvedBinding = cached;
        } else {
          this.bindings.delete(terminal.address);
        }
      } else {
        let validRoot = false;
        for (const root of localRoots) {
          if (await isInsideRealRoot(root, cached.filePath)) {
            validRoot = true;
            break;
          }
        }
        if (validRoot) {
          resolvedBinding = cached;
        } else {
          this.bindings.delete(terminal.address);
        }
      }
    } else if (cached) {
      this.bindings.delete(terminal.address);
    }

    let generationChanged = false;
    let minNextEpoch = 0;
    let prevEpochIdentity = "";
    let readResult: BoundedTranscriptReadResult | null = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      if (!resolvedBinding) {
        const matchOutcome = isRemote
          ? await this.matchRemoteTranscriptFile(
              mappedAgent,
              terminal,
              explicitOptionSessionId,
              labelHintSessionId,
              signal,
            )
          : await this.matchLocalTranscriptFile(
              mappedAgent,
              terminal,
              localRoots,
              explicitOptionSessionId,
              labelHintSessionId,
              signal,
            );
        if (matchOutcome.kind === "remote_unavailable") {
          return {
            address: terminal.address,
            terminalInstanceId,
            available: false,
            reason: "remote_terminal",
            sourceAgent: mappedAgent,
            messages: [],
            hasMore: false,
            fetchedAtMs,
          };
        }
        if (matchOutcome.kind === "read_error") {
          return {
            address: terminal.address,
            terminalInstanceId,
            available: false,
            reason: "read_error",
            sourceAgent: mappedAgent,
            messages: [],
            hasMore: false,
            fetchedAtMs,
          };
        }
        if (matchOutcome.kind === "none") {
          return {
            address: terminal.address,
            terminalInstanceId,
            available: false,
            reason: "not_found",
            sourceAgent: mappedAgent,
            messages: [],
            hasMore: false,
            fetchedAtMs,
          };
        }
        if (matchOutcome.kind === "ambiguous") {
          return {
            address: terminal.address,
            terminalInstanceId,
            available: false,
            reason: "ambiguous",
            sourceAgent: mappedAgent,
            messages: [],
            hasMore: false,
            fetchedAtMs,
          };
        }
        const inheritedEpoch =
          prevEpochIdentity && matchOutcome.candidate.fileIdentity === prevEpochIdentity
            ? minNextEpoch
            : 0;
        resolvedBinding = {
          machine: terminal.machine,
          terminalInstanceId,
          foregroundKey,
          agent: mappedAgent,
          filePath: matchOutcome.candidate.filePath,
          fileIdentity: matchOutcome.candidate.fileIdentity,
          ...(matchOutcome.candidate.remoteRootIndex !== undefined
            ? { remoteRootIndex: matchOutcome.candidate.remoteRootIndex }
            : {}),
          ...(matchOutcome.candidate.remoteRelPath !== undefined
            ? { remoteRelPath: matchOutcome.candidate.remoteRelPath }
            : {}),
          sessionId: matchOutcome.candidate.sessionId,
          lastFileSize: 0,
          lastContentHash: "",
          truncationEpoch: inheritedEpoch,
          fileGeneration: "",
        };
        this.bindings.set(terminal.address, resolvedBinding);
      }

      let candidateRead: BoundedTranscriptReadResult;
      if (isRemote) {
        const remoteRead = await this.readRemoteTranscriptFile(resolvedBinding, signal);
        if (!remoteRead.ok) {
          this.bindings.delete(terminal.address);
          if (remoteRead.reason === "identity_mismatch" && attempt === 0) {
            resolvedBinding = null;
            generationChanged = true;
            continue;
          }
          return {
            address: terminal.address,
            terminalInstanceId,
            available: false,
            reason: remoteRead.reason === "remote_unavailable" ? "remote_terminal" : "read_error",
            sourceAgent: mappedAgent,
            messages: [],
            hasMore: false,
            fetchedAtMs,
          };
        }
        candidateRead = remoteRead.result;
      } else {
        try {
          const localRead = await readBoundedTranscriptFile(resolvedBinding.filePath, localRoots);
          if (
            resolvedBinding.fileIdentity &&
            localRead.fileIdentity !== resolvedBinding.fileIdentity
          ) {
            this.bindings.delete(terminal.address);
            if (attempt === 0) {
              resolvedBinding = null;
              generationChanged = true;
              continue;
            }
            return {
              address: terminal.address,
              terminalInstanceId,
              available: false,
              reason: "read_error",
              sourceAgent: mappedAgent,
              messages: [],
              hasMore: false,
              fetchedAtMs,
            };
          }
          candidateRead = localRead;
        } catch {
          this.bindings.delete(terminal.address);
          return {
            address: terminal.address,
            terminalInstanceId,
            available: false,
            reason: "read_error",
            sourceAgent: mappedAgent,
            messages: [],
            hasMore: false,
            fetchedAtMs,
          };
        }
      }

      const truncatedOrRewritten =
        candidateRead.size < resolvedBinding.lastFileSize ||
        (resolvedBinding.lastFileSize > 0 &&
          resolvedBinding.lastContentHash.length > 0 &&
          computeBytesSha256(candidateRead.rawBytes.subarray(0, resolvedBinding.lastFileSize)) !==
            resolvedBinding.lastContentHash);
      if (truncatedOrRewritten) {
        generationChanged = true;
        if (attempt === 0) {
          prevEpochIdentity = resolvedBinding.fileIdentity;
          minNextEpoch = resolvedBinding.truncationEpoch + 1;
          this.bindings.delete(terminal.address);
          resolvedBinding = null;
          continue;
        }
        resolvedBinding.truncationEpoch += 1;
      }
      readResult = candidateRead;
      break;
    }

    if (!resolvedBinding || !readResult) {
      return {
        address: terminal.address,
        terminalInstanceId,
        available: false,
        reason: "read_error",
        sourceAgent: mappedAgent,
        messages: [],
        hasMore: false,
        fetchedAtMs,
      };
    }

    resolvedBinding.lastFileSize = readResult.size;
    resolvedBinding.lastContentHash = computeBytesSha256(readResult.rawBytes);

    const fileGeneration = `${readResult.fileIdentity}:${resolvedBinding.truncationEpoch}:${readResult.headHash}`;
    if (resolvedBinding.fileGeneration && resolvedBinding.fileGeneration !== fileGeneration) {
      generationChanged = true;
    }
    resolvedBinding.fileGeneration = fileGeneration;

    if (
      options?.expectedFileGeneration !== undefined &&
      options.expectedFileGeneration !== fileGeneration
    ) {
      generationChanged = true;
    }

    const lines = readResult.text.split(/\r?\n/);
    const parsedAll =
      mappedAgent === "claude-code"
        ? parseClaudeTranscriptLines(lines)
        : mappedAgent === "codex"
          ? parseCodexTranscriptLines(lines)
          : parseAntigravityTranscriptLines(lines);

    if (options?.beforeIndex !== undefined && options.beforeIndex > parsedAll.length) {
      generationChanged = true;
    }

    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 40)));
    const useBeforeIndex = options?.beforeIndex !== undefined && !generationChanged;
    const endIdx = useBeforeIndex
      ? Math.max(0, Math.min(parsedAll.length, Math.floor(options.beforeIndex!)))
      : parsedAll.length;
    const startIdx = Math.max(0, endIdx - limit);
    const sliced = parsedAll.slice(startIdx, endIdx);

    return {
      address: terminal.address,
      terminalInstanceId,
      available: true,
      sourceAgent: mappedAgent,
      transcriptPath: resolvedBinding.filePath,
      sessionId: resolvedBinding.sessionId,
      fileGeneration,
      ...(generationChanged ? { generationChanged: true } : {}),
      messages: sliced,
      hasMore: startIdx > 0,
      startIndex: startIdx,
      fetchedAtMs,
    };
  }

  private async readRemoteTranscriptFile(
    binding: CachedTranscriptBinding,
    signal?: AbortSignal,
  ): Promise<
    | { readonly ok: true; readonly result: BoundedTranscriptReadResult }
    | { readonly ok: false; readonly reason: "identity_mismatch" | "remote_unavailable" | "read_error" }
  > {
    if (
      !this.remoteBackend?.readRemoteTranscriptChunk ||
      binding.remoteRootIndex === undefined ||
      binding.remoteRelPath === undefined
    ) {
      return { ok: false, reason: "remote_unavailable" };
    }

    const chunks: Buffer[] = [];
    let offset = 0;
    let totalBytes = 0;
    let reachedEof = false;

    while (totalBytes < MAX_TRANSCRIPT_READ_BYTES) {
      if (signal?.aborted) {
        return { ok: false, reason: "read_error" };
      }
      const remaining = MAX_TRANSCRIPT_READ_BYTES - totalBytes;
      const chunkRes = await this.remoteBackend.readRemoteTranscriptChunk(
        {
          machine: binding.machine,
          agent: binding.agent,
          rootIndex: binding.remoteRootIndex,
          relPath: binding.remoteRelPath,
          expectedFileIdentity: binding.fileIdentity,
          offset,
          maxBytes: Math.min(REMOTE_CHUNK_READ_BYTES, remaining),
        },
        signal,
      );
      if (!chunkRes.ok) {
        if (chunkRes.reason === "identity_mismatch") {
          return { ok: false, reason: "identity_mismatch" };
        }
        if (
          chunkRes.reason === "unsupported_platform" ||
          chunkRes.reason === "missing_home" ||
          chunkRes.reason === "unavailable"
        ) {
          return { ok: false, reason: "remote_unavailable" };
        }
        return { ok: false, reason: "read_error" };
      }
      if (chunkRes.fileIdentity !== binding.fileIdentity) {
        return { ok: false, reason: "identity_mismatch" };
      }
      if (chunkRes.totalSize > MAX_TRANSCRIPT_READ_BYTES) {
        return { ok: false, reason: "read_error" };
      }
      const buf = Buffer.from(chunkRes.dataBase64, "base64");
      if (buf.byteLength > remaining) {
        return { ok: false, reason: "read_error" };
      }
      if (buf.byteLength > 0) {
        chunks.push(buf);
        totalBytes += buf.byteLength;
        offset += buf.byteLength;
      }
      if (chunkRes.eof || buf.byteLength === 0) {
        reachedEof = true;
        break;
      }
    }

    const rawBytes = Buffer.concat(chunks, totalBytes);
    let text = rawBytes.toString("utf8");
    if (!reachedEof) {
      const lastNewline = text.lastIndexOf("\n");
      if (lastNewline >= 0) {
        text = text.slice(0, lastNewline);
      } else {
        text = "";
      }
    }

    return {
      ok: true,
      result: {
        text,
        rawBytes,
        size: totalBytes,
        fileIdentity: binding.fileIdentity,
        headHash: computeFirstLineHash(text),
      },
    };
  }

  private async matchRemoteTranscriptFile(
    agent: SupportedTranscriptAgent,
    terminal: HerdrTerminalInfo,
    explicitOptionSessionId: string | undefined,
    labelHintSessionId: string | undefined,
    signal?: AbortSignal,
  ): Promise<
    | { readonly kind: "matched"; readonly candidate: CandidateTranscript }
    | { readonly kind: "ambiguous" }
    | { readonly kind: "none" }
    | { readonly kind: "remote_unavailable" }
    | { readonly kind: "read_error" }
  > {
    if (!this.remoteBackend?.scanRemoteTranscripts) {
      return { kind: "remote_unavailable" };
    }
    const scan = await this.remoteBackend.scanRemoteTranscripts(
      { machine: terminal.machine, agent },
      signal,
    );
    if (!scan.ok) {
      if (
        scan.reason === "unsupported_platform" ||
        scan.reason === "missing_home" ||
        scan.reason === "unavailable"
      ) {
        return { kind: "remote_unavailable" };
      }
      return { kind: "read_error" };
    }

    const candidates: CandidateTranscript[] = [];
    for (const item of scan.candidates) {
      const virtualPath = `${terminal.machine}:root${item.rootIndex}/${item.relPath}`;
      const agySummary = item.agySummary
        ? {
            workspacePaths: item.agySummary.workspacePaths,
            isSubagent: item.agySummary.isSubagent,
            hasNonSubagentEvidence: item.agySummary.hasNonSubagentEvidence === true,
          }
        : undefined;
      const meta = buildCandidateFromHeadLines({
        agent,
        filePath: virtualPath,
        fileIdentity: item.fileIdentity,
        remoteRootIndex: item.rootIndex,
        remoteRelPath: item.relPath,
        mtimeMs: item.mtimeMs,
        birthtimeMs: item.birthtimeMs,
        headLines: item.headLines,
        firstLineTruncated: item.firstLineTruncated === true,
        ...(agySummary ? { agySummary } : {}),
      });
      if (meta) {
        candidates.push(meta);
      }
    }

    return selectCandidateFromPool({
      candidates,
      terminal,
      explicitOptionSessionId,
      labelHintSessionId,
      anyTruncated: scan.truncated,
    });
  }

  private async matchLocalTranscriptFile(
    agent: SupportedTranscriptAgent,
    terminal: HerdrTerminalInfo,
    roots: readonly string[],
    explicitOptionSessionId: string | undefined,
    labelHintSessionId: string | undefined,
    signal?: AbortSignal,
  ): Promise<
    | { readonly kind: "matched"; readonly candidate: CandidateTranscript }
    | { readonly kind: "ambiguous" }
    | { readonly kind: "none" }
  > {
    const candidates: CandidateTranscript[] = [];
    const skipDirs = new Set<string>(agent === "claude-code" ? ["subagents"] : []);
    const targetCwd = terminal.cwd ? normalizePathKey(terminal.cwd) : "";
    let anyTruncated = false;

    for (const root of roots) {
      if (signal?.aborted) break;
      const agySummaries =
        agent === "antigravity" ? await loadAntigravitySummariesForBrainRoot(root) : null;
      const scanned =
        agent === "antigravity"
          ? await walkAntigravityTranscripts(root, signal)
          : await walkJsonlFiles(
              root,
              (fileName) => fileName.endsWith(".jsonl"),
              skipDirs,
              signal,
            );
      if (scanned.truncated) {
        anyTruncated = true;
      }
      for (const file of scanned.files) {
        if (signal?.aborted) break;
        const convId =
          agent === "antigravity"
            ? path.basename(path.dirname(path.dirname(path.dirname(file.path))))
            : "";
        if (explicitOptionSessionId && agent === "antigravity" && convId !== explicitOptionSessionId) {
          continue;
        }
        const summary = agySummaries && convId ? agySummaries.get(convId) : undefined;
        if (agent === "antigravity" && !explicitOptionSessionId) {
          if (summary) {
            if (summary.isSubagent) continue;
            if (
              targetCwd &&
              summary.workspacePaths.length > 0 &&
              !summary.workspacePaths.some((wp) => normalizePathKey(wp) === targetCwd)
            ) {
              continue;
            }
          }
        }
        const meta = await inspectCandidateMeta(agent, file, [root], summary);
        if (!meta) continue;
        candidates.push(meta);
      }
    }

    return selectCandidateFromPool({
      candidates,
      terminal,
      explicitOptionSessionId,
      labelHintSessionId,
      anyTruncated,
    });
  }
}
