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

export function extractHostFromDisplayText(displayText: string): string | null {
  const trimmed = displayText.trim();
  if (trimmed.length === 0) return null;
  const directUrlMatch = /^https?:\/\/([^/\s:?#]+)/i.exec(trimmed);
  if (directUrlMatch?.[1]) {
    return directUrlMatch[1].toLowerCase();
  }
  const bareDomainMatch = /^(?:www\.)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?:[/:?#]|$)/i.exec(trimmed);
  if (bareDomainMatch?.[1]) {
    return bareDomainMatch[1].toLowerCase();
  }
  return null;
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
  const displayHost = extractHostFromDisplayText(displayText);
  if (!displayHost) {
    return { mismatch: false };
  }
  const normDisplay = displayHost.replace(/^www\./, "");
  const normTarget = validated.host.replace(/^www\./, "");
  if (normDisplay !== normTarget) {
    return { mismatch: true, displayHost: normDisplay, targetHost: normTarget };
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
  if (before.startsWith("/") && !before.includes("\n") && !before.includes(" ")) {
    return {
      mode: "slash",
      query: before.slice(1),
      tokenStart: 0,
      tokenEnd: clamped,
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
