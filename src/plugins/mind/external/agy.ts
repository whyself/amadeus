import { Database } from "bun:sqlite";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  deriveProjectNameFromPath,
  hashSignature,
  lstatOptional,
  normalizeInlineTitle,
  readBytesFromVerifiedFile,
  readLinesFromVerifiedFile,
  redactSecrets,
  stripXmlTagBlocks,
  truncateHeadTail,
  verifySafePathWithinRoot,
  verifySafeRootAncestors,
} from "./sanitize.ts";
import {
  DEFAULT_EXTERNAL_MAX_SESSION_BODY_CHARS,
  DEFAULT_EXTERNAL_MAX_SINGLE_MESSAGE_CHARS,
  DEFAULT_EXTERNAL_MAX_SUMMARIES_DB_BYTES,
} from "./types.ts";
import type {
  ExternalCandidateFile,
  ExternalDiscoverResult,
  ExternalSessionMessage,
  NormalizedExternalSession,
} from "./types.ts";

const AGY_STRIP_TAGS = [
  "t3_code_instructions",
  "runtime_info",
  "ADDITIONAL_METADATA",
  "USER_SETTINGS_CHANGE",
  "CONTEXT_SUMMARY",
  "assistant_citations",
] as const;

const USER_REQUEST_LOWER_RE = /<user_request>([\s\S]*?)<\/user_request>/gi;
const USER_REQUEST_UPPER_RE = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/g;

export interface AgyBrainRootEntry {
  readonly brainDir: string;
  readonly appDataDir: string;
  readonly priority: number;
}

interface AgySummaryMeta {
  readonly title: string;
  readonly projectName?: string;
  readonly isSubagent: boolean;
  readonly signature: string;
}

interface AgySummariesLoadResult {
  readonly ok: boolean;
  readonly map: ReadonlyMap<string, AgySummaryMeta>;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getDefaultAgyWatchTargets(homeDir = os.homedir()): readonly string[] {
  return [
    path.join(homeDir, ".gemini", "antigravity"),
    path.join(homeDir, ".gemini", "antigravity-cli"),
    path.join(homeDir, ".gemini", "antigravity-ide"),
    path.join(homeDir, ".t3", "userdata", "providers", "antigravity"),
  ];
}

export async function resolveAgyBrainRoots(
  customRoots?: readonly string[],
  homeDir = os.homedir(),
): Promise<{ readonly complete: boolean; readonly roots: readonly AgyBrainRootEntry[] }> {
  if (customRoots && customRoots.length > 0) {
    return {
      complete: true,
      roots: customRoots.map((root, idx) => {
        const resolved = path.resolve(root);
        return {
          brainDir: resolved,
          appDataDir: path.dirname(resolved),
          priority: idx,
        };
      }),
    };
  }

  const roots: AgyBrainRootEntry[] = [
    {
      brainDir: path.join(homeDir, ".gemini", "antigravity", "brain"),
      appDataDir: path.join(homeDir, ".gemini", "antigravity"),
      priority: 0,
    },
    {
      brainDir: path.join(homeDir, ".gemini", "antigravity-cli", "brain"),
      appDataDir: path.join(homeDir, ".gemini", "antigravity-cli"),
      priority: 1,
    },
    {
      brainDir: path.join(homeDir, ".gemini", "antigravity-ide", "brain"),
      appDataDir: path.join(homeDir, ".gemini", "antigravity-ide"),
      priority: 2,
    },
  ];

  const t3Base = path.join(homeDir, ".t3", "userdata", "providers", "antigravity");
  if (!(await verifySafeRootAncestors(t3Base))) {
    return { complete: false, roots };
  }
  const t3Stat = await lstatOptional(t3Base);
  if (!t3Stat) {
    return { complete: true, roots };
  }
  if (t3Stat.isSymbolicLink() || !t3Stat.isDirectory()) {
    return { complete: false, roots };
  }

  let complete = true;
  try {
    const entries = await readdir(t3Base, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    let priority = 3;
    for (const ent of entries) {
      if (ent.isSymbolicLink() || !ent.isDirectory()) continue;
      const appDataDir = path.join(t3Base, ent.name, "antigravity-acp");
      const brainDir = path.join(appDataDir, "brain");
      const brainStat = await verifySafePathWithinRoot(t3Base, brainDir);
      if (brainStat && brainStat.isDirectory()) {
        roots.push({ brainDir, appDataDir, priority: priority++ });
      }
    }
  } catch {
    complete = false;
  }

  return { complete, roots };
}

function extractProjectFromWorkspaceUris(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        if (typeof item === "string") {
          const derived = deriveProjectNameFromPath(item);
          if (derived) return derived;
        }
      }
      return undefined;
    }
  } catch {
    void 0;
  }
  const first = trimmed.split(/[\r\n,]+/).find((item) => item.trim().length > 0);
  return deriveProjectNameFromPath(first);
}

function querySummariesFromDatabase(db: Database): Map<string, AgySummaryMeta> | null {
  db.exec("PRAGMA query_only = ON;");
  db.exec("PRAGMA trusted_schema = OFF;");

  const tableRow = db
    .query<{ readonly name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'conversation_summaries'",
    )
    .get();
  if (!tableRow) {
    return null;
  }

  const colRows = db
    .query<{ readonly name: string }, []>("PRAGMA table_info(conversation_summaries)")
    .all();
  const colNames = new Set(colRows.map((c) => c.name));
  if (!colNames.has("conversation_id") || !colNames.has("title")) {
    return null;
  }

  const hasWorkspace = colNames.has("workspace_uris");
  const hasParent = colNames.has("parent_conversation_id");
  const hasDepth = colNames.has("nesting_depth");

  const sql = `
    SELECT
      conversation_id,
      title,
      ${hasWorkspace ? "workspace_uris" : "'' AS workspace_uris"},
      ${hasParent ? "parent_conversation_id" : "'' AS parent_conversation_id"},
      ${hasDepth ? "nesting_depth" : "0 AS nesting_depth"}
    FROM conversation_summaries
  `;
  const rows = db
    .query<
      {
        readonly conversation_id: string;
        readonly title: string;
        readonly workspace_uris: string;
        readonly parent_conversation_id: string;
        readonly nesting_depth: number;
      },
      []
    >(sql)
    .all();

  const map = new Map<string, AgySummaryMeta>();
  for (const row of rows) {
    if (typeof row.conversation_id !== "string" || row.conversation_id.trim().length === 0) {
      continue;
    }
    const convId = row.conversation_id.trim();
    const safeTitle =
      typeof row.title === "string" ? normalizeInlineTitle(row.title, "") : "";
    const safeProject =
      typeof row.workspace_uris === "string"
        ? extractProjectFromWorkspaceUris(row.workspace_uris)
        : undefined;
    const parentId =
      typeof row.parent_conversation_id === "string" ? row.parent_conversation_id.trim() : "";
    const depth = typeof row.nesting_depth === "number" ? row.nesting_depth : 0;
    const isSubagent = depth > 0 || parentId.length > 0;
    const signature = hashSignature(
      `${safeTitle}|${safeProject ?? ""}|${isSubagent ? "1" : "0"}`,
    );
    map.set(convId, {
      title: safeTitle,
      ...(safeProject ? { projectName: safeProject } : {}),
      isSubagent,
      signature,
    });
  }
  return map;
}

function walChecksum(
  bytes: Uint8Array,
  start: number,
  end: number,
  bigEndian: boolean,
  init0 = 0,
  init1 = 0,
): readonly [number, number] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let s0 = init0 >>> 0;
  let s1 = init1 >>> 0;
  for (let off = start; off < end; off += 8) {
    const x0 = view.getUint32(off, !bigEndian);
    const x1 = view.getUint32(off + 4, !bigEndian);
    s0 = (s0 + x0 + s1) >>> 0;
    s1 = (s1 + x1 + s0) >>> 0;
  }
  return [s0, s1];
}

function isValidSqliteWal(walBytes: Uint8Array): boolean {
  if (walBytes.byteLength < 32) {
    return false;
  }
  const view = new DataView(walBytes.buffer, walBytes.byteOffset, walBytes.byteLength);
  const magic = view.getUint32(0, false);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) {
    return false;
  }
  const bigEndian = magic === 0x377f0683;
  const pageSize = view.getUint32(8, false);
  if (pageSize < 512 || pageSize > 65536 || (pageSize & (pageSize - 1)) !== 0) {
    return false;
  }

  const [hdr0, hdr1] = walChecksum(walBytes, 0, 24, bigEndian, 0, 0);
  if (hdr0 !== view.getUint32(24, false) || hdr1 !== view.getUint32(28, false)) {
    return false;
  }

  if (walBytes.byteLength === 32) {
    return true;
  }
  const frameSize = 24 + pageSize;
  const payloadBytes = walBytes.byteLength - 32;
  if (payloadBytes < frameSize || payloadBytes % frameSize !== 0) {
    return false;
  }

  const salt1 = view.getUint32(16, false);
  const salt2 = view.getUint32(20, false);
  let prev0 = hdr0;
  let prev1 = hdr1;
  let seenCurrentGenFrame = false;

  for (let offset = 32; offset + frameSize <= walBytes.byteLength; offset += frameSize) {
    const fSalt1 = view.getUint32(offset + 8, false);
    const fSalt2 = view.getUint32(offset + 12, false);
    if (fSalt1 !== salt1 || fSalt2 !== salt2) {
      if (!seenCurrentGenFrame) {
        return false;
      }
      break;
    }
    const [mid0, mid1] = walChecksum(walBytes, offset, offset + 8, bigEndian, prev0, prev1);
    const [end0, end1] = walChecksum(
      walBytes,
      offset + 24,
      offset + frameSize,
      bigEndian,
      mid0,
      mid1,
    );
    if (
      end0 !== view.getUint32(offset + 16, false) ||
      end1 !== view.getUint32(offset + 20, false)
    ) {
      return false;
    }
    prev0 = end0;
    prev1 = end1;
    seenCurrentGenFrame = true;
  }
  return seenCurrentGenFrame;
}

async function loadAgySummariesMap(
  appDataDir: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<AgySummariesLoadResult> {
  const dbPath = path.join(appDataDir, "conversation_summaries.db");
  const dbStatBefore = await lstatOptional(dbPath);
  if (!dbStatBefore) {
    return { ok: true, map: new Map() };
  }

  const walPath = `${dbPath}-wal`;
  const walStatBefore = await lstatOptional(walPath);

  const dbBytes = await readBytesFromVerifiedFile(appDataDir, dbPath, maxBytes, signal);
  if (!dbBytes || dbBytes.byteLength < 100) {
    return { ok: false, map: new Map() };
  }

  const walBytes =
    walStatBefore && walStatBefore.size > 0
      ? await readBytesFromVerifiedFile(appDataDir, walPath, maxBytes, signal)
      : null;

  const dbStatAfter = await lstatOptional(dbPath);
  const walStatAfter = await lstatOptional(walPath);
  if (
    !dbStatAfter ||
    dbStatAfter.mtimeMs !== dbStatBefore.mtimeMs ||
    dbStatAfter.size !== dbStatBefore.size ||
    (walStatBefore?.size ?? -1) !== (walStatAfter?.size ?? -1) ||
    (walStatBefore?.mtimeMs ?? -1) !== (walStatAfter?.mtimeMs ?? -1)
  ) {
    return { ok: false, map: new Map() };
  }

  if (walStatBefore && walStatBefore.size > 0 && (walBytes === null || !isValidSqliteWal(walBytes))) {
    return { ok: false, map: new Map() };
  }

  if (walBytes && walBytes.byteLength > 0) {
    let snapDir: string | null = null;
    let db: Database | null = null;
    try {
      snapDir = await mkdtemp(path.join(os.tmpdir(), "amadeus-agy-meta-"));
      const snapDb = path.join(snapDir, "summaries.db");
      await writeFile(snapDb, dbBytes);
      await writeFile(`${snapDb}-wal`, walBytes);
      db = new Database(snapDb, { readonly: true });
      const checkRow = db
        .query<{ readonly quick_check: string }, []>("PRAGMA quick_check(1)")
        .get();
      if (checkRow?.quick_check !== "ok") {
        return { ok: false, map: new Map() };
      }
      const parsed = querySummariesFromDatabase(db);
      if (!parsed) {
        return { ok: false, map: new Map() };
      }
      return { ok: true, map: parsed };
    } catch {
      return { ok: false, map: new Map() };
    } finally {
      db?.close(false);
      if (snapDir) {
        await rm(snapDir, { recursive: true, force: true }).catch(() => undefined);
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
    const parsed = querySummariesFromDatabase(db);
    if (!parsed) {
      return { ok: false, map: new Map() };
    }
    return { ok: true, map: parsed };
  } catch {
    return { ok: false, map: new Map() };
  } finally {
    db?.close(false);
  }
}

export async function discoverAgyCandidates(options: {
  readonly customRoots?: readonly string[];
  readonly homeDir?: string;
  readonly maxSummariesDbBytes?: number;
  readonly signal?: AbortSignal;
}): Promise<ExternalDiscoverResult> {
  const maxDbBytes = options.maxSummariesDbBytes ?? DEFAULT_EXTERNAL_MAX_SUMMARIES_DB_BYTES;
  const { complete: rootsComplete, roots } = await resolveAgyBrainRoots(
    options.customRoots,
    options.homeDir,
  );
  const candidates: ExternalCandidateFile[] = [];
  const completeExistingRoots: string[] = [];
  let complete = rootsComplete;

  for (const root of roots) {
    if (options.signal?.aborted) {
      return { complete: false, completeExistingRoots, candidates };
    }
    const resolvedBrain = path.resolve(root.brainDir);
    if (!(await verifySafeRootAncestors(resolvedBrain))) {
      complete = false;
      continue;
    }
    const brainStat = await lstatOptional(resolvedBrain);
    if (!brainStat) {
      continue;
    }
    if (brainStat.isSymbolicLink() || !brainStat.isDirectory()) {
      complete = false;
      continue;
    }

    const summaries = await loadAgySummariesMap(root.appDataDir, maxDbBytes, options.signal);

    let convEntries;
    try {
      convEntries = await readdir(resolvedBrain, { withFileTypes: true });
    } catch {
      complete = false;
      continue;
    }

    completeExistingRoots.push(resolvedBrain);

    for (const ent of convEntries) {
      if (options.signal?.aborted) {
        return { complete: false, completeExistingRoots, candidates };
      }
      if (ent.isSymbolicLink() || !ent.isDirectory()) {
        continue;
      }
      const convId = ent.name.trim();
      if (convId.length === 0) continue;

      const transcriptPath = path.join(
        resolvedBrain,
        convId,
        ".system_generated",
        "logs",
        "transcript.jsonl",
      );
      const st = await verifySafePathWithinRoot(resolvedBrain, transcriptPath);
      if (!st || !st.isFile()) {
        continue;
      }

      const meta = summaries.ok ? summaries.map.get(convId) : undefined;
      candidates.push({
        agent: "agy",
        rootDir: resolvedBrain,
        rootPriority: root.priority,
        filePath: transcriptPath,
        mtimeMs: Math.floor(st.mtimeMs),
        size: st.size,
        hintedSessionId: convId,
        summaryAvailable: summaries.ok,
        metaSignature: meta?.signature ?? "",
        ...(meta ? { isSubagent: meta.isSubagent } : {}),
        ...(meta?.title ? { summaryTitle: meta.title } : {}),
        ...(meta?.projectName ? { summaryProjectName: meta.projectName } : {}),
      });
    }
  }

  return { complete, completeExistingRoots, candidates };
}

function unwrapLastTagMatch(text: string, re: RegExp): string | null {
  let match: RegExpExecArray | null = null;
  let lastInner: string | null = null;
  re.lastIndex = 0;
  while ((match = re.exec(text)) !== null) {
    if (match[1] !== undefined) {
      lastInner = match[1];
    }
  }
  return lastInner;
}

function cleanAgyUserText(raw: string): string {
  const redacted = redactSecrets(raw);
  let body = redacted;
  const upperInner = unwrapLastTagMatch(body, USER_REQUEST_UPPER_RE);
  if (upperInner !== null) {
    body = upperInner;
  }
  body = stripXmlTagBlocks(body, AGY_STRIP_TAGS);
  const lowerInner = unwrapLastTagMatch(body, USER_REQUEST_LOWER_RE);
  if (lowerInner !== null) {
    body = lowerInner;
  }
  body = stripXmlTagBlocks(body, AGY_STRIP_TAGS).trim();

  if (body.startsWith("Context handoff (")) {
    const marker = "\nUser message:\n";
    const idx = body.lastIndexOf(marker);
    if (idx >= 0) {
      body = body.slice(idx + marker.length).trim();
    } else {
      return "";
    }
  }

  return body.trim();
}

export async function parseAgyCandidate(
  candidate: ExternalCandidateFile,
  options?: {
    readonly maxFileBytes?: number;
    readonly maxLineChars?: number;
    readonly maxSingleMessageChars?: number;
    readonly maxSessionBodyChars?: number;
    readonly signal?: AbortSignal;
  },
): Promise<{
  readonly session: NormalizedExternalSession | null;
  readonly skippedAsSubagent: boolean;
  readonly subagentSessionId?: string;
  readonly hadMalformedLine: boolean;
}> {
  const sessionId =
    candidate.hintedSessionId ??
    path.basename(path.dirname(path.dirname(path.dirname(candidate.filePath))));
  if (candidate.isSubagent) {
    return {
      session: null,
      skippedAsSubagent: true,
      subagentSessionId: sessionId,
      hadMalformedLine: false,
    };
  }

  const maxBody = options?.maxSessionBodyChars ?? DEFAULT_EXTERNAL_MAX_SESSION_BODY_CHARS;
  const maxSingle = Math.min(
    options?.maxSingleMessageChars ?? DEFAULT_EXTERNAL_MAX_SINGLE_MESSAGE_CHARS,
    maxBody,
  );
  const maxRetainedChars = Math.max(maxSingle, maxBody * 2);
  const messages: ExternalSessionMessage[] = [];
  let retainedChars = 0;
  let updatedAtMs = 0;
  let firstUserText = "";
  let hadMalformedLine = false;

  const pushBoundedMessage = (msg: ExternalSessionMessage): void => {
    const clippedText = truncateHeadTail(msg.text, maxSingle);
    const bounded: ExternalSessionMessage = { ...msg, text: clippedText };
    messages.push(bounded);
    retainedChars += bounded.text.length;
    while (retainedChars > maxRetainedChars && messages.length > 2) {
      const removed = messages.splice(1, 1)[0];
      if (!removed) break;
      retainedChars -= removed.text.length;
    }
  };

  for await (const line of readLinesFromVerifiedFile(candidate.rootDir, candidate.filePath, {
    ...(options?.maxFileBytes !== undefined ? { maxBytes: options.maxFileBytes } : {}),
    ...(options?.maxLineChars !== undefined ? { maxLineChars: options.maxLineChars } : {}),
    ...(options?.signal ? { signal: options.signal } : {}),
  })) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      hadMalformedLine = true;
      continue;
    }
    if (!isPlainRecord(parsed)) continue;

    const type = parsed["type"];
    const source = parsed["source"];
    const content = parsed["content"];
    if (typeof content !== "string" || content.trim().length === 0) {
      continue;
    }

    const tsRaw =
      typeof parsed["created_at"] === "string" ? Date.parse(parsed["created_at"]) : Number.NaN;
    const timestampMs = Number.isFinite(tsRaw) ? tsRaw : candidate.mtimeMs;

    if (type === "USER_INPUT" && source === "USER_EXPLICIT") {
      const cleaned = cleanAgyUserText(content);
      if (cleaned.length === 0) continue;
      if (timestampMs > updatedAtMs) updatedAtMs = timestampMs;
      if (firstUserText.length === 0) firstUserText = cleaned;
      pushBoundedMessage({ role: "user", text: cleaned, timestampMs });
      continue;
    }

    if (type === "PLANNER_RESPONSE") {
      const cleaned = redactSecrets(content).trim();
      if (cleaned.length === 0) continue;
      if (timestampMs > updatedAtMs) updatedAtMs = timestampMs;
      pushBoundedMessage({ role: "assistant", text: cleaned, timestampMs });
    }
  }

  if (firstUserText.length === 0 || messages.length === 0) {
    return { session: null, skippedAsSubagent: false, hadMalformedLine };
  }

  const chosenTitle =
    candidate.summaryTitle && candidate.summaryTitle.trim().length > 0
      ? candidate.summaryTitle
      : firstUserText;

  return {
    skippedAsSubagent: false,
    hadMalformedLine,
    session: {
      agent: "agy",
      sessionId,
      ...(candidate.summaryProjectName ? { projectName: candidate.summaryProjectName } : {}),
      title: normalizeInlineTitle(chosenTitle, `agy ${sessionId.slice(0, 8)}`),
      updatedAtMs: updatedAtMs > 0 ? updatedAtMs : candidate.mtimeMs,
      messages,
      sourcePath: candidate.filePath,
      metaSignature: candidate.metaSignature ?? "",
    },
  };
}
