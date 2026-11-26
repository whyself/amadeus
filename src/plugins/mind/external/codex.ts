import os from "node:os";
import path from "node:path";
import {
  deriveProjectNameFromPath,
  normalizeInlineTitle,
  readLinesFromVerifiedFile,
  redactSecrets,
  stripXmlTagBlocks,
  truncateHeadTail,
  walkSafeRegularFiles,
} from "./sanitize.ts";
import {
  DEFAULT_EXTERNAL_MAX_SESSION_BODY_CHARS,
  DEFAULT_EXTERNAL_MAX_SINGLE_MESSAGE_CHARS,
} from "./types.ts";
import type {
  ExternalCandidateFile,
  ExternalDiscoverResult,
  ExternalSessionMessage,
  NormalizedExternalSession,
} from "./types.ts";

const CODEX_STRIP_TAGS = [
  "INSTRUCTIONS",
  "codex_internal_context",
  "environment_context",
  "permission_profile",
  "workspace_roots",
  "subagents",
  "turn_aborted",
] as const;

const AGENTS_MD_HEADER_RE = /^#\s*AGENTS\.md\b[^\n]*(?:\n|$)/i;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getDefaultCodexRoots(homeDir = os.homedir()): readonly string[] {
  return [
    path.join(homeDir, ".codex", "sessions"),
    path.join(homeDir, ".codex", "archived_sessions"),
  ];
}

function inferCodexSessionIdFromFilename(fileName: string): string {
  const stem = path.basename(fileName, ".jsonl");
  const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(stem);
  return uuidMatch?.[1] ?? stem;
}

export async function discoverCodexCandidates(
  roots: readonly string[],
  signal?: AbortSignal,
): Promise<ExternalDiscoverResult> {
  const candidates: ExternalCandidateFile[] = [];
  const completeExistingRoots: string[] = [];
  let complete = true;

  for (let i = 0; i < roots.length; i++) {
    const rootDir = roots[i];
    if (!rootDir) continue;
    const resolvedRoot = path.resolve(rootDir);
    const walked = await walkSafeRegularFiles(resolvedRoot, {
      acceptFile: (_fullPath, fileName) => fileName.endsWith(".jsonl"),
      ...(signal ? { signal } : {}),
    });
    if (!walked.complete) {
      complete = false;
    } else if (walked.rootExists) {
      completeExistingRoots.push(resolvedRoot);
    }
    for (const file of walked.files) {
      candidates.push({
        agent: "codex",
        rootDir: resolvedRoot,
        rootPriority: i,
        filePath: file.path,
        mtimeMs: Math.floor(file.stat.mtimeMs),
        size: file.stat.size,
        hintedSessionId: inferCodexSessionIdFromFilename(file.path),
      });
    }
  }

  return { complete, completeExistingRoots, candidates };
}

function isCodexSubagentSource(source: unknown): boolean {
  if (typeof source === "string") {
    return source.toLowerCase().includes("subagent");
  }
  if (isPlainRecord(source)) {
    return source["subagent"] !== undefined;
  }
  return false;
}

function extractCodexMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const item of content) {
    if (!isPlainRecord(item)) continue;
    const kind = item["type"];
    if (
      (kind === "input_text" || kind === "output_text" || kind === "text") &&
      typeof item["text"] === "string"
    ) {
      parts.push(item["text"]);
    }
  }
  return parts.join("\n");
}

function cleanCodexUserText(raw: string): string {
  const redacted = redactSecrets(raw);
  let cleaned = stripXmlTagBlocks(redacted, CODEX_STRIP_TAGS).trim();
  if (AGENTS_MD_HEADER_RE.test(cleaned)) {
    cleaned = cleaned.replace(AGENTS_MD_HEADER_RE, "").trim();
  }
  return cleaned;
}

export async function parseCodexCandidate(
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
  const maxBody = options?.maxSessionBodyChars ?? DEFAULT_EXTERNAL_MAX_SESSION_BODY_CHARS;
  const maxSingle = Math.min(
    options?.maxSingleMessageChars ?? DEFAULT_EXTERNAL_MAX_SINGLE_MESSAGE_CHARS,
    maxBody,
  );
  const maxRetainedChars = Math.max(maxSingle, maxBody * 2);
  const messages: ExternalSessionMessage[] = [];
  let retainedChars = 0;
  let sessionId = candidate.hintedSessionId ?? inferCodexSessionIdFromFilename(candidate.filePath);
  let projectName: string | undefined;
  let updatedAtMs = 0;
  let firstUserText = "";
  let hadMalformedLine = false;

  let turnHasFinalAnswer = false;
  let pendingCommentary: ExternalSessionMessage | null = null;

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

  const flushTurnFallback = (): void => {
    if (!turnHasFinalAnswer && pendingCommentary) {
      pushBoundedMessage(pendingCommentary);
    }
    turnHasFinalAnswer = false;
    pendingCommentary = null;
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

    const recordType = parsed["type"];
    const payload = parsed["payload"];
    if (!isPlainRecord(payload)) continue;

    if (recordType === "session_meta") {
      const metaId =
        typeof payload["session_id"] === "string" && payload["session_id"].trim().length > 0
          ? payload["session_id"].trim()
          : typeof payload["id"] === "string" && payload["id"].trim().length > 0
            ? payload["id"].trim()
            : undefined;
      if (metaId) {
        sessionId = metaId;
      }
      if (isCodexSubagentSource(payload["source"])) {
        return {
          session: null,
          skippedAsSubagent: true,
          subagentSessionId: sessionId,
          hadMalformedLine,
        };
      }
      if (!projectName && typeof payload["cwd"] === "string") {
        projectName = deriveProjectNameFromPath(payload["cwd"]);
      }
      continue;
    }

    if (recordType !== "response_item") {
      continue;
    }
    if (payload["type"] !== "message") {
      continue;
    }

    const role = payload["role"];
    if (role !== "user" && role !== "assistant") {
      continue;
    }

    const rawText = extractCodexMessageText(payload["content"]);
    const cleaned =
      role === "user" ? cleanCodexUserText(rawText) : redactSecrets(rawText).trim();
    if (cleaned.length === 0) {
      continue;
    }

    const tsRaw =
      typeof parsed["timestamp"] === "string" ? Date.parse(parsed["timestamp"]) : Number.NaN;
    const timestampMs = Number.isFinite(tsRaw) ? tsRaw : candidate.mtimeMs;
    if (timestampMs > updatedAtMs) {
      updatedAtMs = timestampMs;
    }

    if (role === "user") {
      flushTurnFallback();
      if (firstUserText.length === 0) {
        firstUserText = cleaned;
      }
      pushBoundedMessage({ role: "user", text: cleaned, timestampMs });
      continue;
    }

    const phase = typeof payload["phase"] === "string" ? payload["phase"] : undefined;
    if (phase === "commentary") {
      pendingCommentary = { role: "assistant", text: cleaned, timestampMs };
      continue;
    }

    turnHasFinalAnswer = true;
    pendingCommentary = null;
    pushBoundedMessage({ role: "assistant", text: cleaned, timestampMs });
  }

  flushTurnFallback();

  if (firstUserText.length === 0 || messages.length === 0) {
    return { session: null, skippedAsSubagent: false, hadMalformedLine };
  }

  return {
    skippedAsSubagent: false,
    hadMalformedLine,
    session: {
      agent: "codex",
      sessionId,
      ...(projectName ? { projectName } : {}),
      title: normalizeInlineTitle(firstUserText, `codex ${sessionId.slice(0, 8)}`),
      updatedAtMs: updatedAtMs > 0 ? updatedAtMs : candidate.mtimeMs,
      messages,
      sourcePath: candidate.filePath,
      metaSignature: "",
    },
  };
}
