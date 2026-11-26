import { lstat, open, readdir, realpath } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
  HerdrChatMessage,
  HerdrChatToolCall,
  HerdrChatView,
  HerdrTerminalInfo,
  HerdrTranscriptRootsConfig,
} from "./types.ts";

export type SupportedTranscriptAgent = "claude-code" | "codex" | "antigravity";

const MAX_TRANSCRIPT_READ_BYTES = 16 * 1024 * 1024;
const MAX_MESSAGE_TEXT_CHARS = 12_000;
const MAX_THINKING_CHARS = 8_000;
const MAX_TOOL_SUMMARY_CHARS = 800;
const MATCH_TIME_WINDOW_MS = 10 * 60 * 1_000;
const AMBIGUITY_MARGIN_MS = 15_000;
const MAX_SCAN_FILES_PER_ROOT = 400;

interface CandidateTranscript {
  readonly agent: SupportedTranscriptAgent;
  readonly filePath: string;
  readonly sessionId: string;
  readonly cwd?: string;
  readonly startedMs: number;
  readonly mtimeMs: number;
}

interface CachedTranscriptBinding {
  readonly terminalInstanceId: string;
  readonly foregroundKey: string;
  readonly agent: SupportedTranscriptAgent;
  readonly filePath: string;
  readonly sessionId: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizePathKey(raw: string): string {
  const normalized = path.resolve(raw).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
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
      code === 0x7f
    ) {
      continue;
    }
    out += raw[i];
  }
  const trimmed = out.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 16)}\n...[truncated]`;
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

async function walkJsonlFiles(
  rootDir: string,
  predicate: (fileName: string, fullPath: string) => boolean,
  skipDirs: ReadonlySet<string>,
  signal?: AbortSignal,
): Promise<Array<{ readonly path: string; readonly mtimeMs: number; readonly birthtimeMs: number }>> {
  const results: Array<{ readonly path: string; readonly mtimeMs: number; readonly birthtimeMs: number }> = [];
  let rootStat;
  try {
    rootStat = await lstat(rootDir);
  } catch {
    return results;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return results;
  }

  const stack: string[] = [path.resolve(rootDir)];
  while (stack.length > 0 && results.length < MAX_SCAN_FILES_PER_ROOT) {
    if (signal?.aborted) break;
    const dir = stack.pop()!;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (results.length >= MAX_SCAN_FILES_PER_ROOT) break;
      const fullPath = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!skipDirs.has(entry.name)) {
          stack.push(fullPath);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (!predicate(entry.name, fullPath)) continue;
      try {
        const st = await lstat(fullPath);
        if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_TRANSCRIPT_READ_BYTES) {
          continue;
        }
        results.push({
          path: fullPath,
          mtimeMs: Math.floor(st.mtimeMs),
          birthtimeMs: Math.floor(st.birthtimeMs || st.ctimeMs || st.mtimeMs),
        });
      } catch {
      }
    }
  }
  return results;
}

const MAX_HEAD_SCAN_BYTES = 64 * 1024;

async function readHeadLines(filePath: string, maxLines = 12): Promise<string[]> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filePath, "r");
    const st = await handle.stat();
    if (!st.isFile()) return [];
    const readSize = Math.min(st.size, MAX_HEAD_SCAN_BYTES);
    if (readSize <= 0) return [];
    const buf = Buffer.alloc(readSize);
    const { bytesRead } = await handle.read(buf, 0, readSize, 0);
    return buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/).slice(0, maxLines);
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function readBoundedTranscriptFile(
  filePath: string,
  allowedRoots: readonly string[],
): Promise<string> {
  const stLink = await lstat(filePath);
  if (stLink.isSymbolicLink() || !stLink.isFile()) {
    throw new Error("Transcript path is not a regular file.");
  }
  let insideAllowedRoot = false;
  for (const root of allowedRoots) {
    if (await isInsideRealRoot(root, filePath)) {
      insideAllowedRoot = true;
      break;
    }
  }
  if (!insideAllowedRoot) {
    throw new Error("Transcript file escaped configured transcript roots.");
  }
  const handle = await open(filePath, "r");
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > MAX_TRANSCRIPT_READ_BYTES) {
      throw new Error("Transcript file exceeds size limit.");
    }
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
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    await handle.close();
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

async function inspectCandidateMeta(
  agent: SupportedTranscriptAgent,
  filePath: string,
  mtimeMs: number,
  birthtimeMs: number,
): Promise<CandidateTranscript> {
  const lines = await readHeadLines(filePath, 10);
  let sessionId = path.basename(filePath, ".jsonl");
  if (agent === "antigravity") {
    const parent = path.basename(path.dirname(path.dirname(path.dirname(filePath))));
    if (parent && parent.length > 0 && parent !== ".system_generated") {
      sessionId = parent;
    }
  }
  let cwd: string | undefined;
  let startedMs = birthtimeMs;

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

    if (agent === "claude-code") {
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
        if (typeof payload["id"] === "string" && payload["id"].length > 0) {
          sessionId = payload["id"];
        }
        if (typeof payload["cwd"] === "string" && payload["cwd"].length > 0) {
          cwd = payload["cwd"];
        }
        startedMs = parseIsoOrMs(payload["timestamp"] ?? parsed["timestamp"], startedMs);
        break;
      }
      if (typeof parsed["cwd"] === "string") {
        cwd = parsed["cwd"];
      }
    } else if (agent === "antigravity") {
      if (typeof parsed["cwd"] === "string" && parsed["cwd"].length > 0) {
        cwd = parsed["cwd"];
      }
      if (typeof parsed["workspace"] === "string" && parsed["workspace"].length > 0 && !cwd) {
        cwd = parsed["workspace"];
      }
      if (parsed["created_at"] !== undefined) {
        startedMs = parseIsoOrMs(parsed["created_at"], startedMs);
      }
      if (cwd) break;
    }
  }

  return {
    agent,
    filePath,
    sessionId,
    ...(cwd !== undefined ? { cwd } : {}),
    startedMs,
    mtimeMs,
  };
}

function parseClaudeTranscriptLines(lines: readonly string[]): HerdrChatMessage[] {
  const messages: HerdrChatMessage[] = [];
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
      if (block["type"] === "tool_result" && typeof block["tool_use_id"] === "string") {
        const rawOut =
          typeof block["content"] === "string"
            ? block["content"]
            : JSON.stringify(block["content"] ?? "");
        toolResultByCallId.set(block["tool_use_id"], {
          summary: sanitizeDisplayText(rawOut, MAX_TOOL_SUMMARY_CHARS),
          isError: block["is_error"] === true,
        });
      }
    }
  }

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
    const msgType = parsed["type"];
    if (msgType !== "user" && msgType !== "assistant") continue;
    const msg = isPlainRecord(parsed["message"]) ? parsed["message"] : undefined;
    if (!msg) continue;
    const ts = parseIsoOrMs(parsed["timestamp"], Date.now());
    const id = typeof parsed["uuid"] === "string" ? parsed["uuid"] : `claude_${++seq}`;

    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    const toolCalls: HerdrChatToolCall[] = [];
    const content = msg["content"];

    if (typeof content === "string") {
      textParts.push(content);
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (!isPlainRecord(block)) continue;
        if (block["type"] === "text" && typeof block["text"] === "string") {
          textParts.push(block["text"]);
        } else if (block["type"] === "thinking" && typeof block["thinking"] === "string") {
          thinkingParts.push(block["thinking"]);
        } else if (block["type"] === "tool_use" && typeof block["name"] === "string") {
          const callId = typeof block["id"] === "string" ? block["id"] : undefined;
          const inputSummary =
            block["input"] !== undefined
              ? sanitizeDisplayText(JSON.stringify(block["input"]), MAX_TOOL_SUMMARY_CHARS)
              : undefined;
          const resultInfo = callId ? toolResultByCallId.get(callId) : undefined;
          toolCalls.push({
            ...(callId !== undefined ? { id: callId } : {}),
            name: block["name"],
            ...(inputSummary ? { summary: inputSummary } : {}),
            ...(resultInfo ? { resultSummary: resultInfo.summary, isError: resultInfo.isError } : {}),
          });
        }
      }
    }

    const text = sanitizeDisplayText(textParts.join("\n"), MAX_MESSAGE_TEXT_CHARS);
    const thinking = sanitizeDisplayText(thinkingParts.join("\n"), MAX_THINKING_CHARS);
    if (text.length === 0 && thinking.length === 0 && toolCalls.length === 0) continue;

    messages.push({
      id,
      role: msgType,
      text,
      ...(thinking.length > 0 ? { thinking } : {}),
      ...(toolCalls.length > 0 ? { toolCalls } : {}),
      timestampMs: ts,
    });
  }
  return messages;
}

function parseCodexTranscriptLines(lines: readonly string[]): HerdrChatMessage[] {
  const messages: HerdrChatMessage[] = [];
  const pendingTools: HerdrChatToolCall[] = [];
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
    const ts = parseIsoOrMs(parsed["timestamp"], Date.now());
    const payload = isPlainRecord(parsed["payload"]) ? parsed["payload"] : undefined;
    if (parsed["type"] !== "response_item" || !payload) continue;

    const itemType = payload["type"];
    if (itemType === "function_call" && typeof payload["name"] === "string") {
      const callId = typeof payload["call_id"] === "string" ? payload["call_id"] : undefined;
      const argsSummary =
        typeof payload["arguments"] === "string"
          ? sanitizeDisplayText(payload["arguments"], MAX_TOOL_SUMMARY_CHARS)
          : undefined;
      pendingTools.push({
        ...(callId !== undefined ? { id: callId } : {}),
        name: payload["name"],
        ...(argsSummary ? { summary: argsSummary } : {}),
      });
      continue;
    }

    if (itemType === "function_call_output" && typeof payload["call_id"] === "string") {
      const out =
        typeof payload["output"] === "string"
          ? sanitizeDisplayText(payload["output"], MAX_TOOL_SUMMARY_CHARS)
          : "";
      const idx = pendingTools.findIndex((t) => t.id === payload["call_id"]);
      if (idx !== -1) {
        const prev = pendingTools[idx]!;
        pendingTools[idx] = { ...prev, resultSummary: out };
      }
      continue;
    }

    if (itemType === "message") {
      const roleRaw = payload["role"];
      if (roleRaw !== "user" && roleRaw !== "assistant") continue;
      const content = payload["content"];
      const parts: string[] = [];
      if (typeof content === "string") {
        parts.push(content);
      } else if (Array.isArray(content)) {
        for (const item of content) {
          if (!isPlainRecord(item)) continue;
          if (
            (item["type"] === "input_text" ||
              item["type"] === "output_text" ||
              item["type"] === "text") &&
            typeof item["text"] === "string"
          ) {
            parts.push(item["text"]);
          }
        }
      }
      const text = sanitizeDisplayText(parts.join("\n"), MAX_MESSAGE_TEXT_CHARS);
      const attachedTools = roleRaw === "assistant" && pendingTools.length > 0 ? pendingTools.splice(0) : [];
      if (text.length === 0 && attachedTools.length === 0) continue;
      messages.push({
        id: `codex_${++seq}`,
        role: roleRaw,
        text,
        ...(attachedTools.length > 0 ? { toolCalls: attachedTools } : {}),
        timestampMs: ts,
      });
    }
  }

  if (pendingTools.length > 0) {
    messages.push({
      id: `codex_tools_${++seq}`,
      role: "assistant",
      text: "",
      toolCalls: pendingTools.splice(0),
      timestampMs: Date.now(),
    });
  }
  return messages;
}

function parseAntigravityTranscriptLines(lines: readonly string[]): HerdrChatMessage[] {
  const messages: HerdrChatMessage[] = [];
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
    const stepType = parsed["type"];
    const ts = parseIsoOrMs(parsed["created_at"], Date.now());
    const id = `agy_${typeof parsed["step_index"] === "number" ? parsed["step_index"] : ++seq}`;

    if (stepType === "USER_INPUT") {
      const content = typeof parsed["content"] === "string" ? parsed["content"] : "";
      const text = sanitizeDisplayText(content, MAX_MESSAGE_TEXT_CHARS);
      if (text.length === 0) continue;
      messages.push({
        id,
        role: "user",
        text,
        timestampMs: ts,
      });
      continue;
    }

    if (stepType === "PLANNER_RESPONSE") {
      const content = typeof parsed["content"] === "string" ? parsed["content"] : "";
      const thinkingRaw = typeof parsed["thinking"] === "string" ? parsed["thinking"] : "";
      const text = sanitizeDisplayText(content, MAX_MESSAGE_TEXT_CHARS);
      const thinking = sanitizeDisplayText(thinkingRaw, MAX_THINKING_CHARS);
      const rawToolCalls = Array.isArray(parsed["tool_calls"]) ? parsed["tool_calls"] : [];
      const toolCalls: HerdrChatToolCall[] = [];
      for (const tc of rawToolCalls) {
        if (!isPlainRecord(tc)) continue;
        const name = typeof tc["name"] === "string" ? tc["name"] : undefined;
        if (!name) continue;
        const argsSummary =
          tc["arguments"] !== undefined
            ? sanitizeDisplayText(
                typeof tc["arguments"] === "string" ? tc["arguments"] : JSON.stringify(tc["arguments"]),
                MAX_TOOL_SUMMARY_CHARS,
              )
            : undefined;
        toolCalls.push({
          ...(typeof tc["id"] === "string" ? { id: tc["id"] } : {}),
          name,
          ...(argsSummary ? { summary: argsSummary } : {}),
        });
      }
      if (text.length === 0 && thinking.length === 0 && toolCalls.length === 0) continue;
      messages.push({
        id,
        role: "assistant",
        text,
        ...(thinking.length > 0 ? { thinking } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        timestampMs: ts,
      });
    }
  }
  return messages;
}

export class HerdrTranscriptMapper {
  private readonly bindings = new Map<string, CachedTranscriptBinding>();

  constructor(private readonly config?: HerdrTranscriptRootsConfig) {}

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
      readonly explicitSessionId?: string;
    },
    signal?: AbortSignal,
  ): Promise<HerdrChatView> {
    const fetchedAtMs = Date.now();
    const terminalInstanceId = buildTerminalInstanceId(terminal);

    if (terminal.machine !== "local") {
      return {
        address: terminal.address,
        terminalInstanceId,
        available: false,
        reason: "remote_terminal",
        messages: [],
        hasMore: false,
        fetchedAtMs,
      };
    }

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

    const foregroundKey = buildForegroundKey(terminal);
    const explicitSessionId =
      options?.explicitSessionId?.trim() ||
      terminal.labels["herdr.session_id"]?.trim() ||
      terminal.labels["amadeus.transcript_session_id"]?.trim();

    const roots = getDefaultRoots(mappedAgent, this.config);
    let resolvedBinding: CachedTranscriptBinding | null = null;

    const cached = this.bindings.get(terminal.address);
    if (
      cached &&
      cached.terminalInstanceId === terminalInstanceId &&
      cached.foregroundKey === foregroundKey &&
      cached.agent === mappedAgent &&
      (!explicitSessionId || cached.sessionId === explicitSessionId)
    ) {
      let validRoot = false;
      for (const root of roots) {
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
    } else if (cached) {
      this.bindings.delete(terminal.address);
    }

    if (!resolvedBinding) {
      const matchOutcome = await this.matchTranscriptFile(
        mappedAgent,
        terminal,
        roots,
        explicitSessionId,
        signal,
      );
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
      resolvedBinding = {
        terminalInstanceId,
        foregroundKey,
        agent: mappedAgent,
        filePath: matchOutcome.candidate.filePath,
        sessionId: matchOutcome.candidate.sessionId,
      };
      this.bindings.set(terminal.address, resolvedBinding);
    }

    let rawText: string;
    try {
      const allowedRoots = getDefaultRoots(mappedAgent, this.config);
      rawText = await readBoundedTranscriptFile(resolvedBinding.filePath, allowedRoots);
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

    const lines = rawText.split(/\r?\n/);
    const parsedAll =
      mappedAgent === "claude-code"
        ? parseClaudeTranscriptLines(lines)
        : mappedAgent === "codex"
          ? parseCodexTranscriptLines(lines)
          : parseAntigravityTranscriptLines(lines);

    const limit = Math.max(1, Math.min(200, Math.floor(options?.limit ?? 40)));
    const endIdx =
      options?.beforeIndex !== undefined
        ? Math.max(0, Math.min(parsedAll.length, Math.floor(options.beforeIndex)))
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
      messages: sliced,
      hasMore: startIdx > 0,
      fetchedAtMs,
    };
  }

  private async matchTranscriptFile(
    agent: SupportedTranscriptAgent,
    terminal: HerdrTerminalInfo,
    roots: readonly string[],
    explicitSessionId: string | undefined,
    signal?: AbortSignal,
  ): Promise<
    | { readonly kind: "matched"; readonly candidate: CandidateTranscript }
    | { readonly kind: "ambiguous" }
    | { readonly kind: "none" }
  > {
    const candidates: CandidateTranscript[] = [];
    const skipDirs = new Set<string>(agent === "claude-code" ? ["subagents"] : []);

    for (const root of roots) {
      if (signal?.aborted) break;
      const files = await walkJsonlFiles(
        root,
        (fileName, fullPath) => {
          if (agent === "antigravity") {
            return (
              fileName === "transcript.jsonl" &&
              fullPath.replaceAll("\\", "/").includes("/.system_generated/logs/")
            );
          }
          return fileName.endsWith(".jsonl");
        },
        skipDirs,
        signal,
      );
      for (const file of files) {
        if (signal?.aborted) break;
        const meta = await inspectCandidateMeta(agent, file.path, file.mtimeMs, file.birthtimeMs);
        candidates.push(meta);
      }
    }

    if (candidates.length === 0) {
      return { kind: "none" };
    }

    if (explicitSessionId) {
      const exact = candidates.filter((c) => c.sessionId === explicitSessionId);
      if (exact.length === 1) {
        return { kind: "matched", candidate: exact[0]! };
      }
      if (exact.length > 1) {
        return { kind: "ambiguous" };
      }
      return { kind: "none" };
    }

    const targetCwd = terminal.cwd ? normalizePathKey(terminal.cwd) : "";
    const cwdMatched = candidates.filter((c) => {
      if (!targetCwd || !c.cwd) return false;
      return normalizePathKey(c.cwd) === targetCwd;
    });

    const pool = cwdMatched.length > 0 ? cwdMatched : [];
    if (pool.length === 0) {
      return { kind: "none" };
    }

    const scored = pool
      .map((candidate) => ({
        candidate,
        deltaMs: Math.abs(candidate.startedMs - terminal.createdMs),
      }))
      .filter((item) => item.deltaMs <= MATCH_TIME_WINDOW_MS)
      .sort((a, b) => a.deltaMs - b.deltaMs);

    if (scored.length === 0) {
      return { kind: "none" };
    }
    if (scored.length > 1 && scored[1]!.deltaMs - scored[0]!.deltaMs <= AMBIGUITY_MARGIN_MS) {
      return { kind: "ambiguous" };
    }
    return { kind: "matched", candidate: scored[0]!.candidate };
  }
}
