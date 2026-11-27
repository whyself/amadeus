import path from "node:path";
import { TUI_LAYOUT } from "../design/tokens.ts";

export function sanitizeUntrustedText(raw: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const code = raw.charCodeAt(i);
    if (code === 0x1b) {
      const next = raw.charCodeAt(i + 1);
      if (next === 0x5b) {
        i += 2;
        while (i < raw.length) {
          const c = raw.charCodeAt(i);
          i += 1;
          if (c >= 0x40 && c <= 0x7e) break;
        }
        continue;
      }
      if (next === 0x5d) {
        i += 2;
        while (i < raw.length) {
          const c = raw.charCodeAt(i);
          if (c === 0x07) {
            i += 1;
            break;
          }
          if (c === 0x1b && raw.charCodeAt(i + 1) === 0x5c) {
            i += 2;
            break;
          }
          i += 1;
        }
        continue;
      }
      i += next >= 0x40 && next <= 0x5f ? 2 : 1;
      continue;
    }
    if (code === 9 || code === 10) {
      out += raw[i];
      i += 1;
      continue;
    }
    if (code === 13 || code < 32 || code === 127 || (code >= 0x80 && code <= 0x9f)) {
      i += 1;
      continue;
    }
    out += raw[i];
    i += 1;
  }
  return out;
}

export function sanitizeSingleLine(raw: string, maxChars = 120): string {
  const clean = sanitizeUntrustedText(raw).replace(/\s+/g, " ").trim();
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(1, maxChars - 1))}…`;
}

export function sanitizeThinkingSummary(raw: string, maxChars = 64): string {
  const clean = sanitizeSingleLine(raw, maxChars);
  if (clean.length === 0) return "";
  const meaningful = clean.match(/[\p{L}\p{N}]/gu);
  if (!meaningful || meaningful.length < 2) {
    return "";
  }
  return clean;
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  if (lower === "localhost" || lower === "::1" || lower === "[::1]") return true;
  if (
    /^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/.test(
      lower,
    )
  ) {
    return true;
  }
  return false;
}

export function validateOpenableUrl(rawUrl: string): {
  readonly ok: boolean;
  readonly normalizedUrl?: string;
  readonly host?: string;
  readonly reason?: string;
} {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "空链接" };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "非法网址格式" };
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return { ok: false, reason: "拒绝含内嵌凭据的链接" };
  }
  if (parsed.protocol === "https:") {
    return { ok: true, normalizedUrl: parsed.toString(), host: parsed.hostname.toLowerCase() };
  }
  if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) {
    return { ok: true, normalizedUrl: parsed.toString(), host: parsed.hostname.toLowerCase() };
  }
  return { ok: false, reason: `仅允许 HTTPS 或本机回环 HTTP（拒绝 ${parsed.protocol}）` };
}

const DISPLAY_HOST_COMMON_TLDS = new Set<string>([
  "com",
  "org",
  "net",
  "io",
  "dev",
  "ai",
  "cn",
  "tw",
  "hk",
  "jp",
  "uk",
  "gov",
  "edu",
  "mil",
  "co",
  "me",
  "app",
  "xyz",
  "gg",
  "tv",
  "news",
  "site",
  "tech",
  "info",
  "wiki",
  "cloud",
  "blog",
  "page",
  "eu",
  "de",
  "fr",
  "kr",
  "au",
  "ca",
  "example",
  "local",
]);

function extractAllHostsFromDisplayText(displayText: string): readonly string[] {
  const trimmed = displayText.trim();
  if (trimmed.length === 0) return [];
  const hosts: string[] = [];
  const pushHost = (raw: string): void => {
    const normalized = raw.toLowerCase().replace(/^www\./, "");
    if (normalized.length > 0 && !hosts.includes(normalized)) {
      hosts.push(normalized);
    }
  };

  const directUrlMatch = /^https?:\/\/([^/\s:?#]+)/i.exec(trimmed);
  if (directUrlMatch?.[1]) {
    pushHost(directUrlMatch[1]);
  }
  const directBareMatch = /^(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:[/:?#]|$)/i.exec(trimmed);
  if (directBareMatch?.[1]) {
    pushHost(directBareMatch[1]);
  }

  const embeddedUrlRe = /https?:\/\/([^/\s:?#<>"'`]+)/gi;
  let match: RegExpExecArray | null;
  while ((match = embeddedUrlRe.exec(trimmed)) !== null) {
    if (match[1]) pushHost(match[1]);
  }

  const embeddedDomainRe =
    /(?:^|[^a-z0-9_.\-/@:\\])(?:www\.)?([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+)(?=$|[^a-z0-9_-])/gi;
  while ((match = embeddedDomainRe.exec(trimmed)) !== null) {
    const candidate = match[1];
    if (!candidate) continue;
    const labels = candidate.toLowerCase().split(".");
    const tld = labels[labels.length - 1] ?? "";
    if (labels.length >= 2 && DISPLAY_HOST_COMMON_TLDS.has(tld)) {
      pushHost(candidate);
    }
  }
  return hosts;
}

export function extractHostFromDisplayText(displayText: string): string | null {
  return extractAllHostsFromDisplayText(displayText)[0] ?? null;
}

export function hasLinkHostMismatch(displayText: string, targetUrl: string): {
  readonly mismatch: boolean;
  readonly displayHost?: string;
  readonly targetHost?: string;
} {
  const validated = validateOpenableUrl(targetUrl);
  if (!validated.ok || !validated.host) {
    return { mismatch: false };
  }
  const displayHosts = extractAllHostsFromDisplayText(displayText);
  if (displayHosts.length === 0) {
    return { mismatch: false };
  }
  const normTarget = validated.host.replace(/^www\./, "");
  for (const normDisplay of displayHosts) {
    if (normDisplay !== normTarget) {
      return { mismatch: true, displayHost: normDisplay, targetHost: normTarget };
    }
  }
  return { mismatch: false };
}

export function shouldFoldPaste(rawText: string): {
  readonly shouldFold: boolean;
  readonly lineCount: number;
} {
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lineCount = normalized.length === 0 ? 0 : normalized.split("\n").length;
  return {
    shouldFold:
      lineCount > TUI_LAYOUT.longPasteLineThreshold ||
      normalized.length > TUI_LAYOUT.longPasteCharThreshold,
    lineCount,
  };
}

export function extractApprovalMemoryDirectory(
  args: Readonly<Record<string, unknown>>,
): string | null {
  const candidates = [args["path"], args["filePath"], args["destination"], args["source"]];
  for (const val of candidates) {
    if (typeof val === "string" && val.trim().length > 0) {
      return path.dirname(path.resolve(val.trim())).toLowerCase();
    }
  }
  return null;
}

export function buildApprovalMemoryKey(
  toolName: string,
  targetToolName: string | undefined,
  targetDigest: string | undefined,
): string {
  const base = targetToolName ?? toolName;
  return targetDigest ? `${base}:${targetDigest}` : base;
}

export function isImageExtension(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ext === ".png" || ext === ".jpg" || ext === ".jpeg" || ext === ".webp" || ext === ".gif";
}

export function extractTriggerAtQuery(text: string, cursorCharIndex: number): {
  readonly mode: "at" | "slash" | null;
  readonly query: string;
  readonly tokenStart: number;
  readonly tokenEnd: number;
} {
  const clamped = Math.max(0, Math.min(text.length, cursorCharIndex));
  const before = text.slice(0, clamped);
  if (before.startsWith("/") && !before.includes("\n")) {
    let tokenEnd = clamped;
    while (tokenEnd < text.length && !/\s/.test(text[tokenEnd] ?? "")) {
      tokenEnd += 1;
    }
    return {
      mode: "slash",
      query: before.slice(1),
      tokenStart: 0,
      tokenEnd,
    };
  }
  let idx = clamped - 1;
  while (idx >= 0) {
    const ch = before[idx] ?? "";
    if (ch === "@") {
      const prev = idx > 0 ? (before[idx - 1] ?? "") : "";
      if (idx === 0 || /\s/.test(prev)) {
        return {
          mode: "at",
          query: before.slice(idx + 1),
          tokenStart: idx,
          tokenEnd: clamped,
        };
      }
      return { mode: null, query: "", tokenStart: clamped, tokenEnd: clamped };
    }
    if (/\s/.test(ch)) {
      break;
    }
    idx -= 1;
  }
  return { mode: null, query: "", tokenStart: clamped, tokenEnd: clamped };
}

export function expandFoldedPastesLiteral(
  text: string,
  foldedPastes: readonly { readonly token: string; readonly fullText: string }[],
): string {
  if (foldedPastes.length === 0 || text.length === 0) return text;
  const remaining = foldedPastes.filter((paste) => paste.token.length > 0);
  if (remaining.length === 0) return text;
  const used = new Array<boolean>(remaining.length).fill(false);
  let cursor = 0;
  let out = "";
  while (cursor < text.length) {
    let bestIdx = -1;
    let bestPos = -1;
    for (let i = 0; i < remaining.length; i += 1) {
      if (used[i]) continue;
      const paste = remaining[i];
      if (!paste) continue;
      const pos = text.indexOf(paste.token, cursor);
      if (pos === -1) continue;
      if (
        bestPos === -1 ||
        pos < bestPos ||
        (pos === bestPos && paste.token.length > (remaining[bestIdx]?.token.length ?? 0))
      ) {
        bestPos = pos;
        bestIdx = i;
      }
    }
    if (bestIdx === -1 || bestPos === -1) {
      out += text.slice(cursor);
      break;
    }
    const matched = remaining[bestIdx];
    if (!matched) break;
    used[bestIdx] = true;
    out += text.slice(cursor, bestPos);
    out += matched.fullText;
    cursor = bestPos + matched.token.length;
  }
  return out;
}

export function looksLikeDroppedFilePathList(rawText: string): boolean {
  const trimmed = rawText.trim();
  if (trimmed.length === 0 || trimmed.includes("\n") || trimmed.includes("\r")) {
    return false;
  }
  const regex = /"([^"]+)"|'([^']+)'|(\S+)/g;
  let match: RegExpExecArray | null;
  let count = 0;
  while ((match = regex.exec(trimmed)) !== null) {
    const token = match[1] ?? match[2] ?? match[3] ?? "";
    if (token.length === 0) continue;
    count += 1;
    if (!path.isAbsolute(token) && !/^[a-zA-Z]:[/\\]/.test(token)) {
      return false;
    }
  }
  return count > 0;
}

export function findFoldedPasteAtBackspace(
  text: string,
  cursorCharIndex: number,
  foldedPastes: readonly { readonly id: string; readonly token: string }[],
): {
  readonly id: string;
  readonly start: number;
  readonly end: number;
} | null {
  if (foldedPastes.length === 0 || cursorCharIndex <= 0) return null;
  const clamped = Math.max(0, Math.min(text.length, cursorCharIndex));
  for (let i = foldedPastes.length - 1; i >= 0; i--) {
    const paste = foldedPastes[i];
    if (!paste || paste.token.length === 0) continue;
    let searchFrom = 0;
    while (searchFrom < text.length) {
      const idx = text.indexOf(paste.token, searchFrom);
      if (idx === -1) break;
      const end = idx + paste.token.length;
      if (clamped > idx && clamped <= end) {
        return { id: paste.id, start: idx, end };
      }
      searchFrom = idx + 1;
    }
  }
  return null;
}

export function estimateDisplayWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    width += code > 0xff ? 2 : 1;
  }
  return width;
}

export function truncateToDisplayColumns(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  if (estimateDisplayWidth(text) <= maxCols) return text;
  if (maxCols === 1) return "…";
  let out = "";
  let width = 0;
  for (const ch of text) {
    const w = (ch.codePointAt(0) ?? 0) > 0xff ? 2 : 1;
    if (width + w > maxCols - 1) break;
    out += ch;
    width += w;
  }
  return `${out}…`;
}

const TOOL_ARG_PRIORITY_KEYS: readonly string[] = [
  "filePath",
  "path",
  "target",
  "pattern",
  "query",
  "command",
  "url",
  "name",
  "id",
  "ruleId",
  "serverId",
];

export function summarizeToolArgs(argumentsJson: string, maxChars = 72): string {
  const trimmed = argumentsJson.trim();
  if (trimmed.length === 0 || trimmed === "{}") return "";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const rec = parsed as Record<string, unknown>;
      const entries = Object.entries(rec).filter(([, value]) => value !== undefined && value !== null);
      if (entries.length === 0) return "";
      const sorted = [...entries].sort(([keyA], [keyB]) => {
        const rankA = TOOL_ARG_PRIORITY_KEYS.indexOf(keyA);
        const rankB = TOOL_ARG_PRIORITY_KEYS.indexOf(keyB);
        if (rankA !== -1 && rankB !== -1) return rankA - rankB;
        if (rankA !== -1) return -1;
        if (rankB !== -1) return 1;
        return 0;
      });
      const parts: string[] = [];
      for (const [key, value] of sorted.slice(0, 3)) {
        let rendered: string;
        if (typeof value === "string") {
          rendered = value;
        } else if (typeof value === "number" || typeof value === "boolean") {
          rendered = String(value);
        } else {
          rendered = JSON.stringify(value);
        }
        parts.push(`${key}=${rendered}`);
      }
      return sanitizeSingleLine(parts.join(", "), maxChars);
    }
  } catch {
    void 0;
  }
  return sanitizeSingleLine(trimmed, maxChars);
}

export function summarizeToolOutput(rawOutput: string, maxChars = 96): string {
  const clean = sanitizeUntrustedText(rawOutput);
  const firstNonEmpty =
    clean
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  return sanitizeSingleLine(firstNonEmpty, maxChars);
}
