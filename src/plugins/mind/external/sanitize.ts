import { lstat, open, readdir } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { formatIsoDate } from "../../../context/prefix.ts";
import { unicodeLength } from "../storage.ts";
import type { HistoryDocumentInput } from "../types.ts";
import {
  DEFAULT_EXTERNAL_MAX_FILE_BYTES,
  DEFAULT_EXTERNAL_MAX_LINE_CHARS,
  DEFAULT_EXTERNAL_MAX_SESSION_BODY_CHARS,
  DEFAULT_EXTERNAL_MAX_SINGLE_MESSAGE_CHARS,
  encodeExternalBuiltinDocId,
  externalSourcePluginName,
} from "./types.ts";
import type { NormalizedExternalSession } from "./types.ts";

const READ_CHUNK_BYTES = 64 * 1024;

const COMPLETE_PEM_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const UNCLOSED_PEM_RE =
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\r\n]+(?:[A-Za-z0-9+/=_-]{16,}[\r\n]*)+/g;
const API_KEY_RE =
  /\b(?:sk-ant-[A-Za-z0-9_-]{16,}|sk-proj-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9]{20,}|gh[pous]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g;
const AUTH_HEADER_RE =
  /\b(Authorization|Cookie|Set-Cookie)\s*:\s*(?:Bearer\s+|Basic\s+)?[^\r\n]{8,}/gi;
const ENV_SECRET_RE =
  /\b([A-Z0-9_]*(?:API_KEY|ACCESS_TOKEN|AUTH_TOKEN|SECRET_KEY|CLIENT_SECRET|PRIVATE_KEY|PASSWORD|PASSWD|DB_PASS)[A-Z0-9_]*)\s*=\s*(?:"[^"\r\n]{4,}"|'[^'\r\n]{4,}'|[^\s"'`]{4,})/g;
const URL_CRED_RE = /(\b[a-zA-Z][a-zA-Z0-9+.-]{1,15}:\/\/[^/\s:@]+:)([^/\s@]+)(@)/g;
const URL_QUERY_SECRET_RE =
  /([?&](?:api_key|apikey|token|access_token|secret|password|key|auth)=)([^&\s#]+)/gi;

function isErrnoCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export async function lstatOptional(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath);
  } catch (error) {
    if (isErrnoCode(error, "ENOENT") || isErrnoCode(error, "ENOTDIR")) {
      return null;
    }
    throw error;
  }
}

export function isPathWithinRoot(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export async function verifySafeRootAncestors(rootDir: string): Promise<boolean> {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTmpDir = path.resolve(os.tmpdir());
  const insideTmpDir = isPathWithinRoot(resolvedTmpDir, resolvedRoot);
  const ancestors: string[] = [];
  let walk = resolvedRoot;
  while (true) {
    ancestors.push(walk);
    const parent = path.dirname(walk);
    if (parent === walk) break;
    walk = parent;
  }
  ancestors.reverse();

  for (const anc of ancestors) {
    const st = await lstatOptional(anc);
    if (!st) {
      continue;
    }
    if (st.isSymbolicLink()) {
      if (!(insideTmpDir && isPathWithinRoot(anc, resolvedTmpDir))) {
        return false;
      }
    }
  }
  return true;
}

export async function verifySafePathWithinRoot(
  rootDir: string,
  targetPath: string,
): Promise<Stats | null> {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isPathWithinRoot(resolvedRoot, resolvedTarget)) {
    return null;
  }
  if (!(await verifySafeRootAncestors(resolvedRoot))) {
    return null;
  }
  const rootStat = await lstatOptional(resolvedRoot);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return null;
  }
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (rel.length === 0) {
    return rootStat;
  }
  const segments = rel.split(path.sep).filter((part) => part.length > 0);
  let cursor = resolvedRoot;
  let lastStat: Stats | null = rootStat;
  for (const segment of segments) {
    cursor = path.join(cursor, segment);
    const st = await lstatOptional(cursor);
    if (!st || st.isSymbolicLink()) {
      return null;
    }
    lastStat = st;
  }
  return lastStat;
}

export interface VerifiedFileHandle {
  readonly handle: FileHandle;
  readonly stat: Stats;
}

export async function openVerifiedRegularFile(
  rootDir: string,
  targetPath: string,
  maxBytes = DEFAULT_EXTERNAL_MAX_FILE_BYTES,
): Promise<VerifiedFileHandle | null> {
  const preStat = await verifySafePathWithinRoot(rootDir, targetPath);
  if (!preStat || !preStat.isFile() || preStat.size > maxBytes) {
    return null;
  }
  let handle: FileHandle | null = null;
  try {
    handle = await open(path.resolve(targetPath), "r");
    const fdStat = await handle.stat();
    if (
      !fdStat.isFile() ||
      fdStat.size > maxBytes ||
      fdStat.dev !== preStat.dev ||
      fdStat.ino !== preStat.ino
    ) {
      await handle.close().catch(() => undefined);
      return null;
    }
    return { handle, stat: fdStat };
  } catch {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    return null;
  }
}

export async function readBytesFromVerifiedFile(
  rootDir: string,
  targetPath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array | null> {
  const opened = await openVerifiedRegularFile(rootDir, targetPath, maxBytes);
  if (!opened) {
    return null;
  }
  try {
    if (signal?.aborted) {
      throw new DOMException("Aborted", "AbortError");
    }
    const total = opened.stat.size;
    if (total === 0) {
      return new Uint8Array(0);
    }
    const result = new Uint8Array(total);
    let offset = 0;
    while (offset < total) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const toRead = Math.min(READ_CHUNK_BYTES, total - offset);
      const { bytesRead } = await opened.handle.read(result, offset, toRead, offset);
      if (bytesRead === 0) {
        return result.subarray(0, offset);
      }
      offset += bytesRead;
    }
    return result;
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

export async function* readLinesFromVerifiedFile(
  rootDir: string,
  targetPath: string,
  options?: {
    readonly maxBytes?: number;
    readonly maxLineChars?: number;
    readonly signal?: AbortSignal;
  },
): AsyncGenerator<string> {
  const maxBytes = options?.maxBytes ?? DEFAULT_EXTERNAL_MAX_FILE_BYTES;
  const maxLineChars = options?.maxLineChars ?? DEFAULT_EXTERNAL_MAX_LINE_CHARS;
  const signal = options?.signal;
  const opened = await openVerifiedRegularFile(rootDir, targetPath, maxBytes);
  if (!opened) {
    return;
  }

  const decoder = new TextDecoder("utf-8", { fatal: false });
  const buf = new Uint8Array(READ_CHUNK_BYTES);
  let carry = "";
  let droppingOversizedLine = false;
  let position = 0;

  try {
    while (position < maxBytes) {
      if (signal?.aborted) {
        throw new DOMException("Aborted", "AbortError");
      }
      const { bytesRead } = await opened.handle.read(buf, 0, READ_CHUNK_BYTES, position);
      if (bytesRead === 0) {
        break;
      }
      position += bytesRead;
      const chunk = decoder.decode(buf.subarray(0, bytesRead), { stream: true });
      let start = 0;
      while (start < chunk.length) {
        const nl = chunk.indexOf("\n", start);
        if (nl === -1) {
          const piece = chunk.slice(start);
          if (!droppingOversizedLine) {
            if (carry.length + piece.length > maxLineChars) {
              carry = "";
              droppingOversizedLine = true;
            } else {
              carry += piece;
            }
          }
          break;
        }
        const piece = chunk.slice(start, nl);
        start = nl + 1;
        if (droppingOversizedLine) {
          droppingOversizedLine = false;
          carry = "";
          continue;
        }
        if (carry.length + piece.length <= maxLineChars) {
          const line = (carry + piece).replace(/\r$/, "");
          if (line.length > 0) {
            yield line;
          }
        }
        carry = "";
      }
    }

    const tail = decoder.decode();
    if (!droppingOversizedLine) {
      const last = (carry + tail).replace(/\r$/, "");
      if (last.length > 0 && last.length <= maxLineChars) {
        yield last;
      }
    }
  } finally {
    await opened.handle.close().catch(() => undefined);
  }
}

export async function walkSafeRegularFiles(
  rootDir: string,
  options: {
    readonly skipDirNames?: ReadonlySet<string>;
    readonly acceptFile: (fullPath: string, fileName: string) => boolean;
    readonly signal?: AbortSignal;
  },
): Promise<{
  readonly complete: boolean;
  readonly rootExists: boolean;
  readonly files: readonly { readonly path: string; readonly stat: Stats }[];
}> {
  const resolvedRoot = path.resolve(rootDir);
  if (!(await verifySafeRootAncestors(resolvedRoot))) {
    return { complete: false, rootExists: false, files: [] };
  }
  const rootStat = await lstatOptional(resolvedRoot);
  if (!rootStat) {
    return { complete: true, rootExists: false, files: [] };
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { complete: false, rootExists: false, files: [] };
  }

  const files: { readonly path: string; readonly stat: Stats }[] = [];
  const stack: string[] = [resolvedRoot];
  let complete = true;

  while (stack.length > 0) {
    if (options.signal?.aborted) {
      return { complete: false, rootExists: true, files };
    }
    const dir = stack.pop();
    if (!dir) break;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      complete = false;
      continue;
    }
    for (const ent of entries) {
      if (options.signal?.aborted) {
        return { complete: false, rootExists: true, files };
      }
      if (ent.isSymbolicLink()) {
        continue;
      }
      const fullPath = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (options.skipDirNames?.has(ent.name)) {
          continue;
        }
        const st = await lstatOptional(fullPath);
        if (st && !st.isSymbolicLink() && st.isDirectory()) {
          stack.push(fullPath);
        }
        continue;
      }
      if (!ent.isFile() || !options.acceptFile(fullPath, ent.name)) {
        continue;
      }
      const st = await lstatOptional(fullPath);
      if (!st || st.isSymbolicLink() || !st.isFile()) {
        continue;
      }
      files.push({ path: fullPath, stat: st });
    }
  }

  return { complete, rootExists: true, files };
}

export function hashSignature(input: string): string {
  return new Bun.CryptoHasher("sha256").update(input).digest("hex").slice(0, 32);
}

export function redactSecrets(text: string): string {
  if (text.length === 0) return text;
  let out = text.replace(COMPLETE_PEM_RE, "[REDACTED:PEM_KEY]");
  out = out.replace(UNCLOSED_PEM_RE, "[REDACTED:PEM_KEY]");
  out = out.replace(API_KEY_RE, "[REDACTED:API_KEY]");
  out = out.replace(AUTH_HEADER_RE, "$1: [REDACTED:AUTH_HEADER]");
  out = out.replace(ENV_SECRET_RE, "$1=[REDACTED:ENV_SECRET]");
  out = out.replace(URL_CRED_RE, "$1[REDACTED:URL_CRED]$3");
  out = out.replace(URL_QUERY_SECRET_RE, "$1[REDACTED:URL_CRED]");
  return out;
}

export function stripXmlTagBlocks(text: string, tagNames: readonly string[]): string {
  if (text.length === 0 || tagNames.length === 0) {
    return text;
  }
  let out = text;
  for (const tag of tagNames) {
    const escaped = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pairedRe = new RegExp(`<${escaped}(?:\\s[^>]*)?>[\\s\\S]*?<\\/${escaped}>`, "gi");
    const selfClosingRe = new RegExp(`<${escaped}(?:\\s[^>]*)?\\/>`, "gi");
    out = out.replace(pairedRe, "").replace(selfClosingRe, "");
  }
  return out;
}

export function truncateHeadTail(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) {
    return text;
  }
  const marker = "\n... [已截断超长文本] ...\n";
  const markerLen = unicodeLength(marker);
  if (maxChars <= markerLen + 20) {
    return chars.slice(0, Math.max(1, maxChars)).join("");
  }
  const budget = maxChars - markerLen;
  const headLen = Math.ceil(budget * 0.65);
  const tailLen = budget - headLen;
  return `${chars.slice(0, headLen).join("")}${marker}${chars.slice(chars.length - tailLen).join("")}`;
}

export function deriveProjectNameFromPath(rawPath: string | undefined): string | undefined {
  if (!rawPath) return undefined;
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) return undefined;
  let normalized = trimmed;
  if (normalized.startsWith("file://")) {
    try {
      normalized = decodeURIComponent(new URL(normalized).pathname);
      if (/^\/[a-zA-Z]:/.test(normalized)) {
        normalized = normalized.slice(1);
      }
    } catch {
      void 0;
    }
  }
  normalized = normalized.replace(/[\\/]+$/, "");
  const segments = normalized.split(/[\\/]/).filter((part) => part.length > 0);
  const last = segments[segments.length - 1];
  if (!last || /^[a-zA-Z]:$/.test(last)) {
    return undefined;
  }
  return redactSecrets(last).slice(0, 80);
}

export function formatLocalDisplayMs(timestampMs: number): string {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) {
    return "1970-01-01 00:00";
  }
  const isoDate = formatIsoDate(date);
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  return `${isoDate} ${hh}:${mm}`;
}

export function normalizeInlineTitle(raw: string, fallback: string): string {
  const cleaned = redactSecrets(raw)
    .replace(/\r?\n/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length === 0) {
    return fallback;
  }
  const chars = Array.from(cleaned);
  return chars.length <= 120 ? cleaned : `${chars.slice(0, 120).join("")}...`;
}

export function toSafeExternalSessionKey(rawSessionId: string): string {
  const trimmed = rawSessionId.trim();
  const redacted = redactSecrets(trimmed);
  if (
    redacted === trimmed &&
    !trimmed.startsWith("h_") &&
    !/\s/.test(trimmed) &&
    trimmed.length <= 128
  ) {
    return trimmed;
  }
  return `h_${hashSignature(trimmed).slice(0, 24)}`;
}

export function formatSafeSessionRef(agent: string, safeSessionKey: string): string {
  return `${agent}:${safeSessionKey}`;
}

export function formatExternalSessionDocument(
  session: NormalizedExternalSession,
  options?: {
    readonly maxSingleMessageChars?: number;
    readonly maxSessionBodyChars?: number;
  },
): HistoryDocumentInput | null {
  const maxSingle = options?.maxSingleMessageChars ?? DEFAULT_EXTERNAL_MAX_SINGLE_MESSAGE_CHARS;
  const maxBody = options?.maxSessionBodyChars ?? DEFAULT_EXTERNAL_MAX_SESSION_BODY_CHARS;

  const hasUserMessage = session.messages.some(
    (msg) => msg.role === "user" && msg.text.trim().length > 0,
  );
  if (!hasUserMessage) {
    return null;
  }

  const lines: string[] = [];
  let latestMs = session.updatedAtMs;
  for (const msg of session.messages) {
    const redacted = redactSecrets(msg.text).trim();
    if (redacted.length === 0) continue;
    const clipped = truncateHeadTail(redacted, maxSingle);
    if (msg.timestampMs > latestMs) {
      latestMs = msg.timestampMs;
    }
    const roleLabel = msg.role === "user" ? "User" : "Assistant";
    lines.push(`[${formatLocalDisplayMs(msg.timestampMs)}] ${roleLabel}: ${clipped}`);
  }

  if (lines.length === 0) {
    return null;
  }

  const body = truncateHeadTail(lines.join("\n"), maxBody);
  const safeProject = session.projectName ? normalizeInlineTitle(session.projectName, "") : "";
  const safeTitle = normalizeInlineTitle(session.title, `${session.agent} session`);
  const prefix = safeProject.length > 0 ? `[${session.agent} | ${safeProject}]` : `[${session.agent}]`;
  const title = `${prefix} ${safeTitle}`.slice(0, 500);
  const safeSessionKey = toSafeExternalSessionKey(session.sessionId);
  const docId = encodeExternalBuiltinDocId(session.agent, safeSessionKey);

  return {
    docId,
    sourceType: "external_harness",
    sourcePlugin: externalSourcePluginName(session.agent),
    validFromMs: latestMs > 0 ? latestMs : Date.now(),
    sourceRef: formatSafeSessionRef(session.agent, safeSessionKey),
    title,
    body,
    agent: session.agent,
    ...(safeProject.length > 0 ? { project: safeProject } : {}),
  };
}
