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

const CLAUDE_STRIP_TAGS = [
  "system-reminder",
  "local-command-caveat",
  "command-name",
  "command-message",
  "command-args",
  "local-command-stdout",
  "task-notification",
  "ide_opened_file",
  "ide_selection",
] as const;

const CLAUDE_SKIP_DIRS = new Set<string>(["subagents"]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function getDefaultClaudeCodeRoots(homeDir = os.homedir()): readonly string[] {
  return [path.join(homeDir, ".claude", "projects")];
}

export async function discoverClaudeCodeCandidates(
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
      skipDirNames: CLAUDE_SKIP_DIRS,
      acceptFile: (_fullPath, fileName) => fileName.endsWith(".jsonl"),
      ...(signal ? { signal } : {}),
    });
    if (!walked.complete) {
      complete = false;
    } else if (walked.rootExists) {
      completeExistingRoots.push(resolvedRoot);
    }
    for (const file of walked.files) {
      const baseName = path.basename(file.path, ".jsonl");
      candidates.push({
        agent: "claude-code",
        rootDir: resolvedRoot,
        rootPriority: i,
        filePath: file.path,
        mtimeMs: Math.floor(file.stat.mtimeMs),
        size: file.stat.size,
        ...(baseName.length > 0 ? { hintedSessionId: baseName } : {}),
      });
    }
  }

  return { complete, completeExistingRoots, candidates };
}

function extractClaudeTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const item of content) {
    if (!isPlainRecord(item)) continue;
    if (item["type"] === "text" && typeof item["text"] === "string") {
      parts.push(item["text"]);
    }
  }
  return parts.join("\n");
}

function cleanClaudeMessageText(raw: string, role: "user" | "assistant"): string {
  const redacted = redactSecrets(raw);
  const stripped = role === "user" ? stripXmlTagBlocks(redacted, CLAUDE_STRIP_TAGS) : redacted;
  return stripped.trim();
}

function fallbackProjectNameFromClaudeDir(rootDir: string, filePath: string): string | undefined {
  const rel = path.relative(path.resolve(rootDir), path.resolve(filePath));
  const firstSegment = rel.split(path.sep)[0];
  if (!firstSegment || firstSegment === "." || firstSegment.endsWith(".jsonl")) {
    return undefined;
  }
  const parts = firstSegment.split("-").filter((part) => part.length > 0);
  const tail = parts[parts.length - 1];
  return tail ? redactSecrets(tail).slice(0, 80) : undefined;
}

export async function parseClaudeCodeCandidate(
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
  let sessionId = candidate.hintedSessionId ?? path.basename(candidate.filePath, ".jsonl");
  let projectName: string | undefined;
  let updatedAtMs = 0;
  let firstUserText = "";
  let hadMalformedLine = false;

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

    if (typeof parsed["sessionId"] === "string" && parsed["sessionId"].trim().length > 0) {
      sessionId = parsed["sessionId"].trim();
    }
    if (!projectName && typeof parsed["cwd"] === "string" && parsed["cwd"].trim().length > 0) {
      projectName = deriveProjectNameFromPath(parsed["cwd"]);
    }

    if (parsed["isMeta"] === true || parsed["isSidechain"] === true) {
      continue;
    }

    const type = parsed["type"];
    if (type !== "user" && type !== "assistant") {
      continue;
    }

    const messageObj = parsed["message"];
    if (!isPlainRecord(messageObj)) {
      continue;
    }

    const rawText = extractClaudeTextContent(messageObj["content"]);
    const cleaned = cleanClaudeMessageText(rawText, type);
    if (cleaned.length === 0) {
      continue;
    }

    const tsRaw =
      typeof parsed["timestamp"] === "string" ? Date.parse(parsed["timestamp"]) : Number.NaN;
    const timestampMs = Number.isFinite(tsRaw) ? tsRaw : candidate.mtimeMs;
    if (timestampMs > updatedAtMs) {
      updatedAtMs = timestampMs;
    }

    if (type === "user" && firstUserText.length === 0) {
      firstUserText = cleaned;
    }

    const clipped = truncateHeadTail(cleaned, maxSingle);
    messages.push({
      role: type,
      text: clipped,
      timestampMs,
    });
    retainedChars += clipped.length;
    while (retainedChars > maxRetainedChars && messages.length > 2) {
      const removed = messages.splice(1, 1)[0];
      if (!removed) break;
      retainedChars -= removed.text.length;
    }
  }

  if (firstUserText.length === 0 || messages.length === 0) {
    return { session: null, skippedAsSubagent: false, hadMalformedLine };
  }

  const resolvedProject =
    projectName ?? fallbackProjectNameFromClaudeDir(candidate.rootDir, candidate.filePath);

  return {
    skippedAsSubagent: false,
    hadMalformedLine,
    session: {
      agent: "claude-code",
      sessionId,
      ...(resolvedProject ? { projectName: resolvedProject } : {}),
      title: normalizeInlineTitle(firstUserText, `claude-code ${sessionId.slice(0, 8)}`),
      updatedAtMs: updatedAtMs > 0 ? updatedAtMs : candidate.mtimeMs,
      messages,
      sourcePath: candidate.filePath,
      metaSignature: "",
    },
  };
}
